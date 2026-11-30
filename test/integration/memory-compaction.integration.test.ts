/**
 * Integration tests: compacting the tables in memory after a file is loaded.
 *
 * DuckDB keeps a table loaded from a file uncompressed until a CHECKPOINT:
 * the user's 117 MB Parquet file took 971 MB (510 MB compacted), so two such
 * panels left so little of DuckDB-WASM's ~3 GB that every page ran out of
 * memory first. But a CHECKPOINT renumbers the rowids of a table with deleted
 * rows, and views (sorted / filtered grids) point at rows by rowid: it must
 * never run then — in any panel.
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
import { COMPACT_FROM_BYTES, MAX_REGROUP_BYTES } from '../../src/services/TableManager';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';

const extUri = vscode.Uri.file('/fake-extension');

describe('Compacting tables in memory', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-compact-'));
    vi.spyOn(vscode.window as any, 'showWarningMessage').mockImplementation(async () => undefined);
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  async function open(name: string, rows: number): Promise<{ p: FakeWebviewPanel; path: string }> {
    const path = join(tmp, name);
    writeFileSync(path, 'id,name\n' + Array.from({ length: rows }, (_, i) => `${i},name ${i}`).join('\n') + '\n');
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, created.length + 1 as any);
    const p = created[created.length - 1];
    await p.send({ type: 'ready' });
    expect(p.last('error')).toBeUndefined();
    return { p, path };
  }
  const rowids = async (table: string) => (await engine.query(`SELECT string_agg(CAST(rowid AS VARCHAR), ',' ORDER BY rowid) FROM "${table}"`)).rows[0][0];

  it('opening a file asks to compact (only above the size where it pays off)', async () => {
    const compact = vi.spyOn(engine, 'compact');
    await open('a.csv', 10);
    await flush(engine);
    expect(compact).toHaveBeenCalledWith(COMPACT_FROM_BYTES, expect.objectContaining({ maxRegroupBytes: MAX_REGROUP_BYTES }));
    expect(COMPACT_FROM_BYTES).toBe(512 * 1024 * 1024);
  });

  it('small: nothing is done', async () => {
    await open('a.csv', 10);
    expect((await engine.compact(COMPACT_FROM_BYTES)).after).toBeUndefined();
  });

  it('without deleted rows it compacts, and rowids, pages, edits and saving are unchanged', async () => {
    const { p, path } = await open('a.csv', 5000);
    const table = p.last('dataPage').data.tableName;
    await p.send({ type: 'sort', columnIndex: 0, direction: 'desc' }); // a view that points at rows by rowid
    const before = await rowids(table);
    const result = await engine.compact(0);
    expect(result.after).toBeDefined();
    expect(await rowids(table)).toEqual(before);
    const page = (await p.fetchPage(0, 3))!;
    expect(page.rows.map(r => r[0])).toEqual(['4999', '4998', '4997']);
    await p.send({ type: 'editCell', rowid: page.rowids[1], columnIndex: 1, value: 'edited' });
    expect((await p.fetchPage(0, 3))!.rows[1]).toEqual(['4998', 'edited']);
    await p.send({ type: 'save' });
    expect(readFileSync(path, 'utf8').split('\n')[4999]).toBe('4998,edited');
  });

  it('with deleted rows in any panel nothing is done: the other panel\'s sorted grid stays right', async () => {
    const a = await open('a.csv', 5000);
    const tableA = a.p.last('dataPage').data.tableName;
    await a.p.send({ type: 'sort', columnIndex: 0, direction: 'desc' });
    const first = (await a.p.fetchPage(0, 3))!;
    await a.p.send({ type: 'deleteRows', rowids: [first.rowids[1]] }); // 4998 deleted: a gap in the rowids
    const before = await rowids(tableA);
    // another file opened in another panel: it asks to compact
    await open('b.csv', 10);
    expect((await engine.compact(0)).after).toBeUndefined();
    expect(await rowids(tableA)).toEqual(before);
    const page = (await a.p.fetchPage(0, 3))!;
    expect(page.rows.map(r => r[0])).toEqual(['4999', '4997', '4996']);
    await a.p.send({ type: 'editCell', rowid: page.rowids[1], columnIndex: 1, value: 'still right' });
    expect((await a.p.fetchPage(0, 2))!.rows[1]).toEqual(['4997', 'still right']);
  });

  it('the last row deleted leaves no gap: compacting then renumbers nothing', async () => {
    const { p } = await open('a.csv', 5000);
    const table = p.last('dataPage').data.tableName;
    await p.send({ type: 'sort', columnIndex: 0, direction: 'desc' });
    const first = (await p.fetchPage(0, 1))!;
    await p.send({ type: 'deleteRows', rowids: [first.rowids[0]] }); // 4999, the last
    const before = await rowids(table);
    expect((await engine.compact(0)).after).toBeDefined();
    expect(await rowids(table)).toEqual(before);
    expect((await p.fetchPage(0, 2))!.rows.map(r => r[0])).toEqual(['4998', '4997']);
  });

  it('opening a file records what its table takes in memory; compacting is asked with it', async () => {
    const compact = vi.spyOn(engine, 'compact');
    const { p } = await open('a.csv', 5000);
    await flush(engine);
    const table = p.last('dataPage').data.tableName;
    const [, options] = compact.mock.calls[0] as any;
    expect(options.maxRegroupBytes).toBe(MAX_REGROUP_BYTES);
    expect(options.tableBytes[table]).toBeGreaterThan(0);
  });

  it('not when an insert would then decompress a large row group (few, very large rows: the whole table)', async () => {
    // The user's Parquet file: 2,399 rows in one row group; after compacting,
    // inserting one row took 1.4 GB and every next query ran out of memory
    const { p } = await open('a.csv', 5000);
    const table = p.last('dataPage').data.tableName;
    const heavy = await engine.compact(0, { tableBytes: { [table]: 1e9 }, maxRegroupBytes: MAX_REGROUP_BYTES });
    expect(heavy.after).toBeUndefined();
    expect(heavy.reason).toBe(`${table}: large last row group`);
    // the same rows taking little: compacted (an insert decompresses ~a few KB)
    expect((await engine.compact(0, { tableBytes: { [table]: 1e6 }, maxRegroupBytes: MAX_REGROUP_BYTES })).after).toBeDefined();
  });

  it('saving never compacts (compacting there could renumber the rowids of a table with deleted rows)', async () => {
    const { p } = await open('a.csv', 5000);
    const all = (await p.fetchPage(0, 5000))!;
    await p.send({ type: 'deleteRows', rowids: all.rowids.filter((_, i) => i % 3 === 0) });
    await p.send({ type: 'addRowAt', rowid: all.rowids[1], position: 'below' });
    const compact = vi.spyOn(engine, 'compact');
    const queries: string[] = [];
    const query = engine.query.bind(engine);
    vi.spyOn(engine, 'query').mockImplementation(async (sql: string, ...rest: any[]) => { queries.push(sql); return query(sql, ...rest); });
    await p.send({ type: 'save' });
    expect(compact).not.toHaveBeenCalled();
    expect(queries.filter(q => /CHECKPOINT/i.test(q))).toEqual([]);
  });

  it('a list updated in place (a row moved) counts as deleted rows too', async () => {
    const { p } = await open('a.csv', 100);
    const table = p.last('dataPage').data.tableName;
    await engine.query(`CREATE TABLE lists AS SELECT i AS id, [i] AS l FROM range(10) r(i)`);
    await engine.query(`UPDATE lists SET l = [99] WHERE id = 3`);
    const before = await rowids(table);
    expect((await engine.compact(0)).after).toBeUndefined();
    expect(await rowids(table)).toEqual(before);
    await engine.query('DROP TABLE lists');
  });
});
