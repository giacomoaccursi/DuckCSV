/**
 * A file's changes not saved, in a view of their own: a text file (CSV,
 * JSON…) compared line by line (see changes/lineDiff), of any size and with
 * lines of any length, and a Parquet file row by row and cell by cell (see
 * changes/tableDiff). The view reads only the lines (or rows) in sight
 * (changes-main.js); each change can be put back alone (see
 * changes/revertPlans), or all of them discarded. One view per file: asked
 * again, it shows the file's changes as they are now.
 */

import * as vscode from 'vscode';
import { basename, extname, join } from 'path';
import { constants } from 'fs';
import { copyFile, mkdir, rm } from 'fs/promises';
import { getNonce } from '../utils/nonce';
import { indexLines } from '../changes/lineIndex';
import { diffLines, LineChange } from '../changes/lineDiff';
import { LineTexts, LineText, Side } from '../changes/lineTexts';
import { TableColumn, compareTables, describeParquet, tableRows } from '../changes/tableDiff';
import { CannotRevert, CsvDialectOf, CsvReverts, RevertPlan, tablePlan, textPlan } from '../changes/revertPlans';
import { TextEncoding } from '../shared/textEncoding';
import { IQueryEngine } from '../services/IQueryEngine';

/** What a view compares: the file, and a copy of what Save would write to it. */
export type ChangesSource = {
  filePath: string;
  /** What Save would write, in a folder of its own (removed with the view, or when compared again). */
  copyPath: string;
  copyDir: string;
  /** Compare again (its preview makes a new copy). */
  refresh: () => void;
  /** Discard every change (its preview asks first). */
  discard: () => void;
  /** Compared: nothing differs from the file (its preview has nothing left to save, if it hasn't changed since). */
  identical?: () => void;
  /**
   * Put one change back (its preview applies it, one step to undo), if the
   * comparison is still `current` then; none: changes can't be put back one by one.
   */
  revert?: (plan: RevertPlan, current: () => boolean) => Promise<void>;
} & (
  | {
    kind: 'text';
    savedEncoding?: TextEncoding;
    nowEncoding?: TextEncoding;
    /** Its first line names the columns (a CSV file's): kept in sight. */
    header: boolean;
    /** A CSV file's dialect: its changes can be put back one by one (by its records). */
    csv?: CsvDialectOf;
    /** A JSON file: its changes are put back one by one by its text. */
    json?: boolean;
  }
  /** A Parquet file, read by DuckDB */
  | { kind: 'table'; engine: IQueryEngine }
);

/** Why what a view shows is out of date. */
export type StaleReason = 'changed' | 'saved';

/** A table's rows: each cell's text (see tableDiff.tableRows). */
export type TableRow = string[];

export type ChangesViewMessage =
  | {
    type: 'diff'; fileName: string; time: number; lines: { a: number; b: number }; changes: LineChange[];
    header?: { a: LineText; b: LineText };
    /**
     * A table's: its columns on each side, those whose cells changed
     * (undefined: too many changes to tell), each change's (by its index;
     * undefined: too many changes)
     */
    table?: { columns: { a: TableColumn[]; b: TableColumn[] }; changedColumns?: string[]; changedIn?: Record<number, string[]> };
    /** Its changes can be put back one by one */
    revertable?: boolean;
  }
  | { type: 'lines'; requestId: number; got: Got[] }
  | { type: 'stale'; reason: StaleReason }
  /** Its preview closed: not compared again; `unsaved`: with the changes shown */
  | { type: 'previewClosed'; unsaved: boolean }
  | { type: 'failed'; message: string }
  /** A change could not be put back, and why */
  | { type: 'revertFailed'; message: string };

/** Lines (or rows) [from, to) of a side; a table's: only the cells of these columns (indexes in its file's). */
export type Want = [side: Side, from: number, to: number, columns?: number[]];
/** Lines (or rows) from `from` of a side; a table's: the cells of these columns. */
export type Got = [side: Side, from: number, lines: LineText[] | TableRow[], columns?: number[]];

export type ChangesViewRequest =
  | { type: 'ready' }
  | { type: 'lines'; requestId: number; want: Want[] }
  | { type: 'refresh' }
  | { type: 'discard' }
  /** Put change `change` (its index in the diff) back */
  | { type: 'revert'; change: number };

/** Two files compared: what the view is told, and their lines (or rows) read on demand. */
interface Comparison {
  readonly shown: Extract<ChangesViewMessage, { type: 'diff' }>;
  read(want: Want[]): Promise<Got[]>;
  /** What putting change `k` back takes (none: changes can't be put back one by one). */
  plan?(k: number): Promise<RevertPlan>;
  close(): Promise<void>;
}

export class ChangesPanel {
  private static readonly panels = new Map<string, ChangesPanel>();

  private source: ChangesSource | undefined;
  private comparison: Comparison | undefined;
  private shown: ChangesViewMessage | undefined;
  private ready = false;
  private disposed = false;
  /** The preview it compares for is open (to compare again). */
  private previewOpen = true;
  /** Changed since it compared: no change put back until compared again (its rows may have moved). */
  private stale = false;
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
    const view = ChangesPanel.panels.get(filePath);
    if (!view) { return; }
    view.stale = true;
    view.post({ type: 'stale', reason });
  }

  /** The view of `filePath` closed (if one is open): its changes were discarded. */
  static close(filePath: string): void {
    ChangesPanel.panels.get(filePath)?.panel.dispose();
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
    const previous = { source: this.source, comparison: this.comparison };
    this.source = source;
    this.previewOpen = true;
    this.stale = false;
    this.comparison = undefined;
    this.shown = undefined;
    await previous.comparison?.close();
    if (previous.source && previous.source.copyDir !== source.copyDir) { removeDir(previous.source.copyDir); }
    if (this.disposed) { removeDir(source.copyDir); return; }
    try {
      // The file as it is now, read from a copy of its own: saved meanwhile, the view still shows what it compared
      // (and Windows can replace the file, not kept open)
      const saved = join(source.copyDir, 'on disk', source.kind === 'table' ? `on-disk${extname(source.filePath)}` : basename(source.filePath));
      await mkdir(join(source.copyDir, 'on disk'));
      await copyFile(source.filePath, saved, constants.COPYFILE_FICLONE);
      const comparison = source.kind === 'table'
        ? await compareTableFiles(source.engine, saved, source.copyPath, basename(source.filePath), !!source.revert)
        : await compareTextFiles(source, saved);
      // Compared again meanwhile, or closed: this one is not shown
      if (this.source !== source || this.disposed) { await comparison.close(); return; }
      this.comparison = comparison;
      this.shown = comparison.shown;
      if (this.ready) { this.post(this.shown); }
      if (comparison.shown.type === 'diff' && comparison.shown.changes.length === 0) { source.identical?.(); }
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
      case 'discard':
        if (this.previewOpen) { this.source?.discard(); }
        return;
      case 'revert': {
        const { comparison, source } = this;
        if (!this.previewOpen || !comparison?.plan || !source?.revert) { return; }
        try {
          if (this.stale) { throw new CannotRevert('Changed since: compare again first.'); }
          const plan = await comparison.plan(message.change);
          // Checked again in turn with the preview's edits: one made meanwhile moved the rows
          await source.revert(plan, () => !this.stale && this.comparison === comparison);
          // Shown as it is now
          source.refresh();
        } catch (error: unknown) {
          this.post({ type: 'revertFailed', message: error instanceof Error ? error.message : String(error) });
        }
        return;
      }
      case 'lines': {
        const comparison = this.comparison;
        if (!comparison) { return; }
        try {
          const got = await comparison.read(message.want);
          // Not of a comparison made since
          if (comparison === this.comparison) { this.post({ type: 'lines', requestId: message.requestId, got }); }
        } catch (error: unknown) {
          if (comparison === this.comparison) { this.post({ type: 'failed', message: error instanceof Error ? error.message : String(error) }); }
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
    // Its copies let go first (Windows removes no open file)
    const dir = this.source?.copyDir;
    void (this.comparison?.close() ?? Promise.resolve()).finally(() => { if (dir) { removeDir(dir); } });
    for (const disposable of this.disposables) { disposable.dispose(); }
  }
}

/** Two text files, line by line. */
async function compareTextFiles(source: Extract<ChangesSource, { kind: 'text' }>, saved: string): Promise<Comparison> {
  const [a, b] = await Promise.all([indexLines(saved, source.savedEncoding), indexLines(source.copyPath, source.nowEncoding)]);
  const changes = diffLines(a, b);
  const texts = new LineTexts({ a: saved, b: source.copyPath }, { a, b }, changes);
  try {
    const header = source.header && a.count > 0 && b.count > 0
      ? { a: (await texts.lines('a', 0, 1))[0], b: (await texts.lines('b', 0, 1))[0] }
      : undefined;
    // A CSV file's changes put back by its records, a JSON file's by its text
    const reverts = source.csv && source.revert ? new CsvReverts(texts, { a: saved, b: source.copyPath }, { a, b }, changes, source.csv) : undefined;
    const plan: ((k: number) => Promise<RevertPlan>) | undefined = reverts ? k => reverts.plan(k)
      : source.json && source.revert ? k => textPlan(texts, { a, b }, changes[k]) : undefined;
    return {
      shown: {
        type: 'diff', fileName: basename(source.filePath), time: Date.now(), lines: { a: a.count, b: b.count }, changes, header,
        revertable: plan ? true : undefined,
      },
      read: async (want) => {
        const got: Got[] = [];
        for (const [side, from, to] of want) { got.push([side, from, await texts.lines(side, from, to)]); }
        return got;
      },
      plan,
      close: () => texts.close(),
    };
  } catch (error: unknown) {
    await texts.close();
    throw error;
  }
}

/** Two Parquet files, row by row (read by DuckDB). */
async function compareTableFiles(engine: IQueryEngine, saved: string, copy: string, fileName: string, revertable: boolean): Promise<Comparison> {
  const close = async () => {
    // DuckDB forgets them (DuckDB-WASM keeps what it read of a file)
    for (const path of [saved, copy]) { await engine.dropFile?.(path).catch(() => { /* best effort */ }); }
  };
  try {
    const a = await describeParquet(engine, saved);
    const b = await describeParquet(engine, copy);
    const { changes, changedColumns, changedIn } = await compareTables(engine, a, b);
    return {
      shown: {
        type: 'diff', fileName, time: Date.now(), lines: { a: a.rows, b: b.rows }, changes,
        table: { columns: { a: a.columns, b: b.columns }, changedColumns, changedIn },
        revertable: revertable || undefined,
      },
      plan: revertable ? (k: number) => tablePlan(engine, a, changes[k]) : undefined,
      // Rows of a side with the same columns: read at once
      read: async (want) => {
        const groups = new Map<string, Want[]>();
        for (const item of want) {
          const key = `${item[0]}:${item[3]?.join(',') ?? '*'}`;
          groups.set(key, [...(groups.get(key) ?? []), item]);
        }
        const got: Got[] = [];
        for (const items of groups.values()) {
          const [side, , , columns] = items[0];
          const rows = await tableRows(engine, side === 'a' ? a : b, items.map(([, from, to]) => [from, to]), columns);
          items.forEach(([, from], k) => got.push([side, from, rows[k], columns]));
        }
        return got;
      },
      close,
    };
  } catch (error: unknown) {
    await close();
    throw error;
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
        <button id="cvOnly" class="btn hidden" aria-pressed="false">Only changed columns</button>
        <div class="cv-mode" role="group" aria-label="View">
          <button id="cvSplit" class="btn" aria-pressed="true">Side by side</button>
          <button id="cvUnified" class="btn" aria-pressed="false">Unified</button>
        </div>
        <button id="cvRefresh" class="btn" data-tooltip="Compare again" aria-label="Compare again">↻</button>
        <button id="cvDiscard" class="btn" data-tooltip="Discard all changes: read the file again from disk">Discard all</button>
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
