/**
 * Integration tests: the user is told whether a save happened.
 *
 * A save showed "Saving..." and then nothing: no sign it had finished. When
 * the engine stopped while writing, the only message was "unsaved changes were
 * lost" — not that the file had not been saved.
 *
 * Real CsvPreviewPanel (fake webview) + real DuckDB worker.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { TableExporter } from '../../src/services/TableExporter';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';

const extUri = vscode.Uri.file('/fake-extension');

describe('Feedback on saving', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let path: string;
  let warnings: string[];
  let errors: string[];
  let statusBar: string[];

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-savefb-'));
    path = join(tmp, 'people.csv');
    writeFileSync(path, 'id,name\n1,Ann\n2,Bob\n');
    warnings = []; errors = []; statusBar = [];
    vi.spyOn(vscode.window as any, 'showWarningMessage').mockImplementation(async (m: string) => { warnings.push(m); return undefined; });
    vi.spyOn(vscode.window as any, 'showErrorMessage').mockImplementation(async (m: string) => { errors.push(m); return undefined; });
    vi.spyOn(vscode.window as any, 'setStatusBarMessage').mockImplementation((m: string) => { statusBar.push(m); return { dispose() {} }; });
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  async function openAndEdit(): Promise<FakeWebviewPanel> {
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
    const p = created[created.length - 1];
    await p.send({ type: 'ready' });
    const page = (await p.fetchPage(0, 10))!;
    await p.send({ type: 'deleteRows', rowids: [page.rowids[0]] });
    return p;
  }

  it('a save that worked says so: in the panel (with the file) and in the status bar', async () => {
    const p = await openAndEdit();
    await p.send({ type: 'save' });
    expect(readFileSync(path, 'utf8')).toBe('id,name\n2,Bob\n');
    expect(p.messages.filter(m => m.type === 'saving').map(m => m.saving)).toEqual([true, false]);
    expect(p.last('saved')).toEqual({ type: 'saved', fileName: 'people.csv' });
    expect(p.last('saveFailed')).toBeUndefined();
    expect(statusBar).toEqual(['$(check) Saved people.csv']);
  });

  it('a save that failed says it was not saved, and why; the edits are kept', async () => {
    const p = await openAndEdit();
    vi.spyOn(TableExporter.prototype, 'exportAuto').mockRejectedValue(new Error('Out of Memory Error: failed to allocate 64 MiB\nmore details'));
    await p.send({ type: 'save' });
    expect(p.last('saved')).toBeUndefined();
    expect(p.last('saveFailed')).toEqual({ type: 'saveFailed', message: 'Out of Memory Error: failed to allocate 64 MiB\nmore details' });
    expect(errors).toEqual(['DuckCSV: people.csv was not saved: Out of Memory Error: failed to allocate 64 MiB']);
    expect(statusBar).toEqual([]);
    expect(readFileSync(path, 'utf8')).toBe('id,name\n1,Ann\n2,Bob\n');
    // still unsaved: saving again works
    vi.mocked(TableExporter.prototype.exportAuto).mockRestore();
    await p.send({ type: 'save' });
    expect(readFileSync(path, 'utf8')).toBe('id,name\n2,Bob\n');
  });

  it('the engine stopping while saving: the file was NOT saved, and the message says so', async () => {
    const p = await openAndEdit();
    vi.spyOn(TableExporter.prototype, 'exportAuto').mockImplementation(async () => {
      // DuckDB stops while the export query runs
      const writing = engine.query('SELECT count(*) FROM range(100000000)');
      engine.cancel();
      await writing;
    });
    await p.send({ type: 'save' });
    await flush(engine);
    expect(warnings.join('\n')).toMatch(/people\.csv was NOT saved \(the file on disk is unchanged\), and its unsaved changes were lost because a running query was stopped while saving/);
    expect(p.last('saveFailed')?.message).toBe('DuckDB stopped while writing it');
    expect(p.last('saved')).toBeUndefined();
    expect(readFileSync(path, 'utf8')).toBe('id,name\n1,Ann\n2,Bob\n');
  });
});
