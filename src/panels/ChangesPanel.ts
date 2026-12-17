/**
 * A large text file's changes not saved, in a view of their own: VS Code's
 * diff editor can't open a file this large (or a line this long). The two
 * files' lines are compared by their hashes (see changes/lineDiff), and
 * the view reads the texts of the lines in sight only (changes-main.js).
 * One view per file: asked again, it shows the file's changes as they are.
 */

import * as vscode from 'vscode';
import { basename, join } from 'path';
import { constants } from 'fs';
import { copyFile, mkdir, rm } from 'fs/promises';
import { getNonce } from '../utils/nonce';
import { indexLines } from '../changes/lineIndex';
import { diffLines, LineChange } from '../changes/lineDiff';
import { LineTexts, LineText, Side } from '../changes/lineTexts';
import { TextEncoding } from '../shared/textEncoding';

/** What a view compares: the file, and a copy of what Save would write to it. */
export interface ChangesSource {
  filePath: string;
  /** What Save would write, in a folder of its own (removed with the view, or when compared again). */
  copyPath: string;
  copyDir: string;
  savedEncoding?: TextEncoding;
  nowEncoding?: TextEncoding;
  /** Its first line names the columns (a CSV file's): kept in sight. */
  header: boolean;
  /** Compare again (its preview makes a new copy). */
  refresh: () => void;
}

/** Why what a view shows is out of date. */
export type StaleReason = 'changed' | 'saved';

export type ChangesViewMessage =
  | { type: 'diff'; fileName: string; time: number; lines: { a: number; b: number }; changes: LineChange[]; header?: { a: LineText; b: LineText } }
  | { type: 'lines'; requestId: number; got: [Side, number, LineText[]][] }
  | { type: 'stale'; reason: StaleReason }
  /** Its preview closed: not compared again; `unsaved`: with the changes shown */
  | { type: 'previewClosed'; unsaved: boolean }
  | { type: 'failed'; message: string };

export type ChangesViewRequest =
  | { type: 'ready' }
  | { type: 'lines'; requestId: number; want: [Side, number, number][] }
  | { type: 'refresh' };

export class ChangesPanel {
  private static readonly panels = new Map<string, ChangesPanel>();

  private source: ChangesSource | undefined;
  private texts: LineTexts | undefined;
  private shown: ChangesViewMessage | undefined;
  private ready = false;
  private disposed = false;
  /** The preview it compares for is open (to compare again). */
  private previewOpen = true;
  private readonly disposables: vscode.Disposable[] = [];

  /** Compare `source` in its file's view (made, or shown again). */
  static async show(extensionUri: vscode.Uri, source: ChangesSource): Promise<void> {
    let view = ChangesPanel.panels.get(source.filePath);
    if (!view) {
      const panel = vscode.window.createWebviewPanel(
        'duckcsvChanges', `${basename(source.filePath)}: on disk ↔ not saved`, vscode.ViewColumn.Active,
        { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'media')] }
      );
      view = new ChangesPanel(panel, extensionUri, source.filePath);
      ChangesPanel.panels.set(source.filePath, view);
    } else {
      view.panel.reveal();
    }
    await view.compare(source);
  }

  /** What the view of `filePath` shows is out of date (if one is open). */
  static outOfDate(filePath: string, reason: StaleReason): void {
    ChangesPanel.panels.get(filePath)?.post({ type: 'stale', reason });
  }

  /** The preview of `filePath` closed (`unsaved`: with changes not saved): its view can't compare again. */
  static previewClosed(filePath: string, unsaved: boolean): void {
    const view = ChangesPanel.panels.get(filePath);
    if (!view) { return; }
    view.previewOpen = false;
    view.post({ type: 'previewClosed', unsaved });
  }

  private constructor(private readonly panel: vscode.WebviewPanel, extensionUri: vscode.Uri, private readonly filePath: string) {
    panel.webview.html = changesHtml(panel.webview, extensionUri);
    panel.onDidDispose(() => this.dispose(), null, this.disposables);
    panel.webview.onDidReceiveMessage((message: ChangesViewRequest) => this.handle(message), null, this.disposables);
  }

  private async compare(source: ChangesSource): Promise<void> {
    const previous = { source: this.source, texts: this.texts };
    this.source = source;
    this.previewOpen = true;
    this.texts = undefined;
    this.shown = undefined;
    await previous.texts?.close();
    if (previous.source && previous.source.copyDir !== source.copyDir) { removeDir(previous.source.copyDir); }
    if (this.disposed) { removeDir(source.copyDir); return; }
    try {
      // The file as it is now, read from a copy of its own: saved meanwhile, the view still shows what it compared
      // (and Windows can replace the file, not kept open)
      const saved = join(source.copyDir, 'on disk', basename(source.filePath));
      await mkdir(join(source.copyDir, 'on disk'));
      await copyFile(source.filePath, saved, constants.COPYFILE_FICLONE);
      const [a, b] = await Promise.all([indexLines(saved, source.savedEncoding), indexLines(source.copyPath, source.nowEncoding)]);
      const changes = diffLines(a, b);
      const texts = new LineTexts({ a: saved, b: source.copyPath }, { a, b }, changes);
      const header = source.header && a.count > 0 && b.count > 0
        ? { a: (await texts.lines('a', 0, 1))[0], b: (await texts.lines('b', 0, 1))[0] }
        : undefined;
      // Compared again meanwhile, or closed: this one is not shown
      if (this.source !== source || this.disposed) { await texts.close(); return; }
      this.texts = texts;
      this.shown = { type: 'diff', fileName: basename(source.filePath), time: Date.now(), lines: { a: a.count, b: b.count }, changes, header };
      if (this.ready) { this.post(this.shown); }
    } catch (error: unknown) {
      // Compared again meanwhile, or closed (its copy removed)
      if (this.source !== source || this.disposed) { return; }
      // Shown once the view is ready, if it is not yet
      this.shown = { type: 'failed', message: error instanceof Error ? error.message : String(error) };
      if (this.ready) { this.post(this.shown); }
      throw error;
    }
  }

  private async handle(message: ChangesViewRequest): Promise<void> {
    switch (message.type) {
      case 'ready':
        this.ready = true;
        if (this.shown) { this.post(this.shown); }
        return;
      case 'refresh':
        if (this.previewOpen) { this.source?.refresh(); }
        return;
      case 'lines': {
        const texts = this.texts;
        if (!texts) { return; }
        try {
          const got: [Side, number, LineText[]][] = [];
          for (const [side, from, to] of message.want) {
            got.push([side, from, await texts.lines(side, from, to)]);
          }
          // Not of a comparison made since
          if (texts === this.texts) { this.post({ type: 'lines', requestId: message.requestId, got }); }
        } catch (error: unknown) {
          if (texts === this.texts) { this.post({ type: 'failed', message: error instanceof Error ? error.message : String(error) }); }
        }
        return;
      }
    }
  }

  private post(message: ChangesViewMessage): void {
    if (this.disposed) { return; }
    try { void this.panel.webview.postMessage(message); } catch { /* closed */ }
  }

  private dispose(): void {
    if (this.disposed) { return; }
    this.disposed = true;
    if (ChangesPanel.panels.get(this.filePath) === this) { ChangesPanel.panels.delete(this.filePath); }
    // Its copies' files closed first (Windows removes no open file)
    const dir = this.source?.copyDir;
    void (this.texts?.close() ?? Promise.resolve()).finally(() => { if (dir) { removeDir(dir); } });
    for (const disposable of this.disposables) { disposable.dispose(); }
  }
}

function removeDir(dir: string): void {
  rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => { /* best effort */ });
}

export function changesHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const media = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', file));
  const nonce = getNonce();
  return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; img-src ${webview.cspSource}; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <link href="${media('styles.css')}" rel="stylesheet">
  <title>Changes</title>
</head>
<body>
  <div id="app" class="cv-app">
    <div class="toolbar cv-toolbar">
      <div class="toolbar-left">
        <span class="cv-title"><span id="cvFile"></span>: on disk ↔ not saved</span>
        <span id="cvStats" class="cv-stats"></span>
      </div>
      <div class="toolbar-right">
        <button id="cvPrev" class="btn" data-tooltip="Previous change (Shift+F7)" aria-label="Previous change">▲</button>
        <span id="cvAt" class="cv-at" aria-live="polite"></span>
        <button id="cvNext" class="btn" data-tooltip="Next change (F7)" aria-label="Next change">▼</button>
        <div class="cv-mode" role="group" aria-label="View">
          <button id="cvSplit" class="btn" aria-pressed="true">Side by side</button>
          <button id="cvUnified" class="btn" aria-pressed="false">Unified</button>
        </div>
        <button id="cvRefresh" class="btn" data-tooltip="Compare again" aria-label="Compare again">↻</button>
      </div>
    </div>
    <div id="cvNotice" class="cv-notice hidden" role="status"></div>
    <div id="cvLoading" class="cv-loading">Comparing…</div>
    <div id="cvBody" class="cv-body hidden" tabindex="0" aria-label="Changes">
      <div class="cv-sizer"><div class="cv-view"></div></div>
    </div>
  </div>
  <script nonce="${nonce}" src="${media('changes.js')}"></script>
</body>
</html>`;
}
