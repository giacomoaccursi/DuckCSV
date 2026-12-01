/**
 * Integration tests: DuckDB starts when a panel opens, while its webview
 * loads — not after the webview says it is ready. Starting takes ~0.7 s:
 * the first file of a session was shown that much later.
 *
 * Real CsvPreviewPanel (fake webview) + real DuckDB worker.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush, TEST_ENGINE } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';

describe('DuckDB starts with the panel', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-startup-'));
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  it('opening a file starts DuckDB before the webview is ready; the file then opens as usual', async () => {
    const path = join(tmp, 'a.csv');
    writeFileSync(path, 'id\n1\n2\n');
    expect((engine as any).initPromise).toBeNull();
    CsvPreviewPanel.createOrShow(vscode.Uri.file('/fake-extension'), { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
    // no 'ready' from the webview yet: DuckDB is already starting
    expect((engine as any).initPromise).not.toBeNull();
    await (engine as any).initPromise;
    const p = created[created.length - 1];
    await p.send({ type: 'ready' });
    expect((await p.fetchPage(0, 10))!.rows).toEqual([['1'], ['2']]);
  });

  it('start() twice starts it once; a failed start is reported by the first query, not thrown', async () => {
    engine.start();
    const first = (engine as any).initPromise;
    engine.start();
    expect((engine as any).initPromise).toBe(first);
    const broken = createRealEngine(TEST_ENGINE === 'native' ? { nativePath: join(tmp, 'missing.js') } : { wasmDir: join(tmp, 'missing') });
    expect(() => broken.start()).not.toThrow();
    await expect(broken.query('SELECT 1')).rejects.toThrow();
    broken.dispose();
  });
});
