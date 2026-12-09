/**
 * Integration tests: deleting the rows displayed from one position to another
 * (a selection larger than the rows the grid holds, see
 * test/media/delete-large-selection.test.js): all of them, as shown under a
 * sort, a filter and a search; undo puts them all back.
 *
 * Real CsvPreviewPanel (fake webview) + real DuckDB worker.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const extUri = vscode.Uri.file('/fake-extension');
const ROWS = 6000;

describe('Deleting the rows displayed between two positions', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let p: FakeWebviewPanel;
  let table: string;

  beforeEach(async () => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-deleterange-'));
    const path = join(tmp, 'people.csv');
    writeFileSync(path, ['id,kind', ...Array.from({ length: ROWS }, (_, i) => `${i},${i % 2 === 0 ? 'even' : 'odd'}`)].join('\n') + '\n');
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
    p = created[created.length - 1];
    await p.send({ type: 'ready' });
    expect(p.last('error')).toBeUndefined();
    table = p.last('dataPage').data.tableName;
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  const ids = async () => (await engine.query(`SELECT id FROM "${table}" ORDER BY id`)).rows.map(r => Number(r[0]));

  it('under a sort and a filter: exactly the rows shown at those positions; undo puts them back', async () => {
    await p.send({ type: 'sort', columnIndex: 0, direction: 'desc' });
    await p.send({ type: 'setFilters', filters: { 1: ['odd'] } });
    const odd = Array.from({ length: ROWS }, (_, i) => i).filter(i => i % 2 === 1);
    const shown = [...odd].reverse();
    await p.send({ type: 'deleteRows', startRow: 100, endRow: 2599 });
    expect(p.last('error')).toBeUndefined();
    const gone = new Set(shown.slice(100, 2600));
    expect(await ids()).toEqual(Array.from({ length: ROWS }, (_, i) => i).filter(i => !gone.has(i)));
    expect(p.last('rowMutation').data.filteredRows).toBe(odd.length - 2500);

    await p.send({ type: 'undo' });
    expect((await ids()).length).toBe(ROWS);
  });

  it('as stored: the rows at those positions', async () => {
    await p.send({ type: 'deleteRows', startRow: 0, endRow: 4499 });
    expect(await ids()).toEqual(Array.from({ length: 1500 }, (_, k) => 4500 + k));
  });

  it('while a query result is shown: refused, nothing deleted', async () => {
    await p.send({ type: 'executeQuery', sql: `SELECT * FROM "${table}" WHERE kind = 'odd'`, mode: 'inline' });
    p.clearMessages();
    await p.send({ type: 'deleteRows', startRow: 0, endRow: 2999 });
    expect(p.last('error')?.message).toMatch(/query result/);
    expect((await ids()).length).toBe(ROWS);
  });
});
