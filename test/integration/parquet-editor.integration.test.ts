/**
 * Integration tests: DuckCSV is the editor of Parquet files. Opened from the
 * Explorer, a Parquet file showed VS Code's "binary file" placeholder, and the
 * preview had to be opened from a button; now its grid opens, in the
 * editor's tab (restored with the window too).
 *
 * Real CsvPreviewPanel (fake webview) + real DuckDB worker.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { sqlPath } from '../helpers/sqlPath';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { Services } from '../../src/services/Services';
import { PARQUET_EDITOR, ParquetEditorProvider } from '../../src/panels/ParquetEditorProvider';
import { registerPreviewCommands } from '../../src/commands/previewCommand';
import { activate } from '../../src/extension';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const extUri = vscode.Uri.file('/fake-extension');
const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => {} }) } as any;

describe('DuckCSV as the editor of Parquet files', () => {
  let engine: DuckDbEngine;
  let services: Services;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let path: string;
  const editors: FakeWebviewPanel[] = [];

  beforeEach(async () => {
    engine = createRealEngine();
    services = { engine, queryHistory: new QueryHistoryService(fakeMemento()) };
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-parquet-editor-'));
    path = join(tmp, 'orders.parquet');
    await engine.query(`COPY (SELECT * FROM (VALUES (1, 'Ann'), (2, 'Bob'), (3, 'Cy')) v(id, name)) TO '${sqlPath(path)}' (FORMAT PARQUET)`);
  });

  afterEach(async () => {
    for (const p of [...created, ...editors.splice(0)]) { p.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  /** What VS Code does when a Parquet file is opened: a document, then the editor's panel. */
  async function openInEditor(file = path): Promise<FakeWebviewPanel> {
    const provider = new ParquetEditorProvider(extUri, services);
    const panel = new FakeWebviewPanel(PARQUET_EDITOR, 'orders.parquet');
    editors.push(panel);
    const document = await provider.openCustomDocument(vscode.Uri.file(file) as any, { backupId: undefined }, token);
    await provider.resolveCustomEditor(document, panel as any, token);
    return panel;
  }

  it('the manifest makes DuckCSV the editor of *.parquet files', () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf8'));
    expect(pkg.contributes.customEditors).toContainEqual({
      viewType: PARQUET_EDITOR,
      displayName: 'DuckCSV',
      selector: [{ filenamePattern: '*.parquet' }],
      priority: 'default',
    });
  });

  it('activation registers the editor; a hidden tab keeps its grid', () => {
    const register = vi.spyOn(vscode.window as any, 'registerCustomEditorProvider');
    const storage = mkdtempSync(join(tmpdir(), 'duckcsv-storage-'));
    const context = {
      subscriptions: [] as { dispose(): void }[],
      extensionUri: extUri, globalStorageUri: vscode.Uri.file(storage), globalState: fakeMemento(),
    };
    try {
      activate(context as any);
      expect(register).toHaveBeenCalledWith(PARQUET_EDITOR, expect.any(ParquetEditorProvider), {
        webviewOptions: { retainContextWhenHidden: true },
        supportsMultipleEditorsPerDocument: false,
      });
    } finally {
      for (const s of context.subscriptions) { s.dispose(); }
      rmSync(storage, { recursive: true, force: true });
    }
  });

  it('opened: the grid of the file, in the panel VS Code made for it', async () => {
    const editor = await openInEditor();
    expect((editor.webview as any).options).toMatchObject({ enableScripts: true });
    expect(editor.webview.html).toContain('<script');
    await editor.send({ type: 'ready' });
    expect(editor.last('error')).toBeUndefined();
    const page = editor.last('dataPage').data;
    expect(page.headers).toEqual(['id', 'name']);
    expect(page.totalRows).toBe(3);
    expect(created).toHaveLength(0); // no other panel
  });

  it('edits and Save write the file, as in the preview', async () => {
    const editor = await openInEditor();
    await editor.send({ type: 'ready' });
    await editor.send({ type: 'editCell', rowid: editor.last('dataPage').data.rowids[0], columnIndex: 1, value: 'Ada' });
    await editor.send({ type: 'save' });
    expect(editor.last('saved')).toBeDefined();
    const saved = await engine.query(`SELECT name FROM read_parquet('${sqlPath(path)}') ORDER BY id`);
    expect(saved.rows.map(r => r[0])).toEqual(['Ada', 'Bob', 'Cy']);
  });

  it('"Open Preview" on a Parquet file opens it in its editor (one tab per file)', async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    vi.spyOn(vscode.commands as any, 'registerCommand').mockImplementation((...args: unknown[]) => {
      handlers.set(args[0] as string, args[1] as (...a: unknown[]) => unknown);
      return { dispose: () => {} };
    });
    const executed = vi.spyOn(vscode.commands as any, 'executeCommand');
    registerPreviewCommands({ subscriptions: [], extensionUri: extUri } as any, services);
    const uri = vscode.Uri.file(path);
    await handlers.get('duckcsv.preview')!(uri);
    expect(executed).toHaveBeenCalledWith('vscode.openWith', uri, PARQUET_EDITOR, vscode.ViewColumn.Active);
    expect(created).toHaveLength(0);
  });

  it.each([['csv', 'copy.csv'], ['parquet', 'copy.parquet']])(
    'Save As %s: a copy is written; the tab stays on its file, its changes still to save', async (format, name) => {
      const editor = await openInEditor();
      await editor.send({ type: 'ready' });
      await editor.send({ type: 'editCell', rowid: editor.last('dataPage').data.rowids[0], columnIndex: 1, value: 'Ada' });
      const target = join(tmp, name);
      vi.spyOn(vscode.window as any, 'showQuickPick').mockImplementation(async (items: any) => (items.some((i: any) => i.codec) ? items[0] : { label: format, detail: format }));
      vi.spyOn(vscode.window as any, 'showSaveDialog').mockResolvedValue(vscode.Uri.file(target));
      const executed = vi.spyOn(vscode.commands as any, 'executeCommand');

      await editor.send({ type: 'saveAs' });

      // The copy holds the edit, and says so next to Save
      const copy = await engine.query(format === 'csv'
        ? `SELECT name FROM read_csv('${sqlPath(target)}') ORDER BY id`
        : `SELECT name FROM read_parquet('${sqlPath(target)}') ORDER BY id`);
      expect(copy.rows.map(r => r[0])).toEqual(['Ada', 'Bob', 'Cy']);
      expect(editor.last('savedCopy')).toEqual({ type: 'savedCopy', fileName: name });
      expect(editor.last('saved')).toBeUndefined();
      // Nothing else opens: the tab is still the file's, with its change not saved to it
      expect(editor.disposed).toBe(false);
      expect(executed).not.toHaveBeenCalledWith('vscode.openWith', expect.anything(), expect.anything(), expect.anything());
      expect(created).toHaveLength(0);
      const original = await engine.query(`SELECT name FROM read_parquet('${sqlPath(path)}') ORDER BY id`);
      expect(original.rows.map(r => r[0])).toEqual(['Ann', 'Bob', 'Cy']);
      await editor.send({ type: 'save' });
      expect(editor.last('saved')).toEqual({ type: 'saved', fileName: 'orders.parquet' });
      const saved = await engine.query(`SELECT name FROM read_parquet('${sqlPath(path)}') ORDER BY id`);
      expect(saved.rows.map(r => r[0])).toEqual(['Ada', 'Bob', 'Cy']);
    });
});
