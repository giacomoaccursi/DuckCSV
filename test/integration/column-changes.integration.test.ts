/**
 * Integration tests: columns inserted, renamed, moved and deleted in the
 * preview — saved so, each one undo step; edits made before them still
 * undone in their own column; sort, filters and the file's own text of
 * cells follow their columns.
 *
 * Real CsvPreviewPanel (fake webview) + real DuckDB.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { sqlPath } from '../helpers/sqlPath';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
const extUri = vscode.Uri.file('/fake-extension');
const CSV = 'id,name,price\n1,Ann,1.50\n2,Bob,10.00\n';

describe('Column changes', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-columns-'));
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  async function open(name: string, text?: string): Promise<{ panel: FakeWebviewPanel; path: string }> {
    const path = join(tmp, name);
    if (text !== undefined) { writeFileSync(path, text); }
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
    const panel = created[created.length - 1];
    await panel.send({ type: 'ready' });
    expect(panel.last('error')).toBeUndefined();
    return { panel, path };
  }
  const named = (name: string | undefined) => vi.spyOn(vscode.window as any, 'showInputBox').mockResolvedValueOnce(name);
  const column = (panel: FakeWebviewPanel, action: string, columnIndex: number) => panel.send({ type: 'columnAction', action, columnIndex });
  const grid = async (panel: FakeWebviewPanel) => (await panel.fetchPage(0, 100))!;
  const save = async (panel: FakeWebviewPanel, path: string) => { await panel.send({ type: 'save' }); return readFileSync(path, 'utf8'); };

  it('inserted, renamed, moved, deleted: saved so', async () => {
    const { panel, path } = await open('c.csv', CSV);
    named('note');
    await column(panel, 'insertRight', 0);
    expect(panel.last('dataPage').data.headers).toEqual(['id', 'note', 'name', 'price']);
    await panel.send({ type: 'editCell', rowid: 0, columnIndex: 1, value: 'vip' });
    named('nome');
    await column(panel, 'rename', 2);
    await column(panel, 'moveLeft', 3);
    await column(panel, 'delete', 0);
    expect(panel.last('dataPage').data.headers).toEqual(['note', 'price', 'nome']);
    expect(created[created.length - 1].title).toBe('● c.csv');
    expect(await save(panel, path)).toBe('note,price,nome\nvip,1.50,Ann\n,10.00,Bob\n');
  });

  it('each one undo step; edits made before still undone in their column', async () => {
    const { panel, path } = await open('c.csv', CSV);
    await panel.send({ type: 'editCell', rowid: 1, columnIndex: 2, value: '12.00' });
    named('x');
    await column(panel, 'insertLeft', 0);
    await column(panel, 'moveRight', 2);
    await column(panel, 'delete', 3);
    expect(panel.last('dataPage').data.headers).toEqual(['x', 'id', 'price']);
    await panel.send({ type: 'undo' });
    expect((await grid(panel)).rows).toEqual([['', '1', '1.50', 'Ann'], ['', '2', '12.00', 'Bob']]);
    await panel.send({ type: 'undo' });
    await panel.send({ type: 'undo' });
    await panel.send({ type: 'undo' });
    expect((await grid(panel)).rows).toEqual([['1', 'Ann', '1.50'], ['2', 'Bob', '10.00']]);
    await panel.send({ type: 'redo' });
    expect(await save(panel, path)).toBe(CSV.replace('10.00', '12.00'));
  });

  it('the sort and filters follow their columns', async () => {
    const { panel } = await open('c.csv', CSV);
    await panel.send({ type: 'setFilters', filters: { 1: ['Bob'] } });
    await panel.send({ type: 'sort', columnIndex: 2, direction: 'desc' });
    named('x');
    await column(panel, 'insertLeft', 0);
    const data = panel.last('dataPage').data;
    expect(data.filters).toEqual({ 2: ['Bob'] });
    expect(data.sort).toEqual({ columnIndex: 3, direction: 'desc' });
    await column(panel, 'delete', 2);
    expect(panel.last('dataPage').data.filters).toEqual({});
  });

  it('names: not taken, not empty; cancelled: nothing changes', async () => {
    const { panel } = await open('c.csv', CSV);
    const ask = named(undefined);
    await column(panel, 'insertRight', 0);
    const validate = (ask.mock.calls[0][0] as any).validateInput;
    expect(validate('NAME')).toBe('There is a column "name" already.');
    expect(validate(' ')).toBe('Write a name.');
    expect(validate('__duckcsv_x')).toMatch(/reserved/);
    expect(validate('new')).toBeUndefined();
    expect(created[created.length - 1].title).toBe('c.csv');
  });

  it('a Parquet file gets the column', async () => {
    const parquet = join(tmp, 'p.parquet');
    await engine.query(`COPY (SELECT 1 AS id, 'Ann' AS name) TO '${sqlPath(parquet)}' (FORMAT PARQUET)`);
    const { panel } = await open('p.parquet');
    named('city');
    await column(panel, 'insertRight', 1);
    await panel.send({ type: 'editCell', rowid: 0, columnIndex: 2, value: 'Rome' });
    await panel.send({ type: 'save' });
    const r = await engine.query(`SELECT * FROM read_parquet('${sqlPath(parquet)}')`);
    expect(r.rows).toEqual([['1', 'Ann', 'Rome']]);
  });

  it("not in a JSON file's table, nor a query's result", async () => {
    const { panel } = await open('j.json', '[{"a": 1}]');
    await column(panel, 'delete', 0);
    expect(panel.last('error').message).toMatch(/columns of a JSON file's table are its keys/);
    const csv = await open('c.csv', CSV);
    await csv.panel.send({ type: 'executeQuery', sql: 'SELECT * FROM c', mode: 'inline' });
    await column(csv.panel, 'delete', 0);
    expect(csv.panel.last('error').message).toMatch(/query's result has no columns to change/);
  });
});
