/**
 * Integration tests: cells with very large values (e.g. Parquet files whose
 * maps hold whole API requests / responses as text).
 *
 * A page carried every cell whole (and, for nested cells, their JSON too):
 * 2,000 rows of such a file needed GBs and failed with "Out of Memory". Pages
 * now carry at most CELL_TEXT_LIMIT characters per cell (the grid shows far
 * fewer), and the JSON of nested cells only when it is small. The whole value
 * is read on demand — for the inspector, for editing and for copying — so a
 * shortened value can never be saved or copied.
 *
 * Real CsvPreviewPanel (fake webview) + real DuckDB worker.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { sqlPath } from '../helpers/sqlPath';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';
import { BLOCK_SIZE, CELL_TEXT_LIMIT, NESTED_JSON_LIMIT } from '../../src/shared/constants';
import { TableManager, pageSizeFor } from '../../src/services/TableManager';

const extUri = vscode.Uri.file('/fake-extension');
const ROWS = 2500;
const BIG = 60_000; // characters of each request / note

describe('Cells with very large values', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let path: string;
  let clipboard: string[];

  beforeEach(async () => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-large-'));
    path = join(tmp, 'calls.parquet');
    // Like the file that failed: few rows, maps of huge strings (~300 MB uncompressed in all)
    await engine.query(
      `COPY (SELECT i AS id, 'name ' || i AS name, repeat('n', ${BIG}) || i AS note, ` +
      `MAP {'call1': {'request': repeat('q', ${BIG}) || i, 'status': 200}} AS calls, [i, i + 1] AS small ` +
      `FROM range(${ROWS}) r(i)) TO '${sqlPath(path)}' (FORMAT PARQUET)`
    );
    clipboard = [];
    vi.spyOn(vscode.env.clipboard as any, 'writeText').mockImplementation(async (t: string) => { clipboard.push(t); });
  }, 60_000);

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  async function open(): Promise<FakeWebviewPanel> {
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
    const p = created[created.length - 1];
    await p.send({ type: 'ready' });
    expect(p.last('error')?.message).toBeUndefined();
    return p;
  }

  it('the first page arrives: long cells are shortened, small nested cells keep their JSON', async () => {
    const p = await open();
    const data = p.last('dataPage').data;
    // (rows this slow may come in smaller pages, see the page size test)
    expect(data.rows.length).toBe(data.pageSize ?? BLOCK_SIZE);
    const longest = Math.max(...data.rows.flat().map((c: string) => c.length));
    expect(longest).toBe(CELL_TEXT_LIMIT + 1); // one more character: "there is more"
    expect(data.rows[0][2].startsWith('nnnn')).toBe(true);
    expect(data.nested[4][0]).toBe('[0,1]'); // small: sent
    expect(data.nested[3][0]).toBe(''); // too large: not sent (the inspector asks for it)
    expect(JSON.stringify(data).length).toBeLessThan(20_000_000);
  }, 60_000);

  it('a page that does not fit in memory at once is read in pieces: same rows, same order', async () => {
    const p = await open();
    const expected = (await p.fetchPage(0, 2000))!;
    const used = Number((await engine.query('SELECT sum(memory_usage_bytes) FROM duckdb_memory()')).rows[0][0]);
    // Little room left: a whole page of these rows no longer fits (as with the user's file)
    await engine.query(`SET memory_limit = '${Math.round(used / 1e6) + 60}MB'`);
    const queries: string[] = [];
    const query = engine.query.bind(engine);
    vi.spyOn(engine, 'query').mockImplementation(async (sql: string, ...rest: any[]) => { queries.push(sql); return query(sql, ...rest); });
    for (const sort of ['none', 'desc'] as const) {
      await p.send({ type: 'sort', columnIndex: 0, direction: sort });
      const page = (await p.fetchPage(0, 2000))!;
      expect(p.last('error')?.message).toBeUndefined();
      expect(page.rows.length).toBe(2000);
      const ids = sort === 'none' ? expected.rows.map(r => r[0]) : Array.from({ length: 2000 }, (_, i) => String(ROWS - 1 - i));
      expect(page.rows.map(r => r[0])).toEqual(ids);
      expect(page.nested![4][0]).toBe(sort === 'none' ? '[0,1]' : `[${ROWS - 1},${ROWS}]`);
    }
    // ...in pieces
    expect(queries.filter(q => q.includes('left(CAST(')).length).toBeGreaterThan(2);
    await engine.query(`RESET memory_limit`);
  }, 120_000);

  it('a table whose rows are slow to read gets smaller pages, in every view of it', async () => {
    // (the measured size, without depending on this machine's speed)
    vi.spyOn(TableManager.prototype, 'getPageSize').mockResolvedValue(100);
    const p = await open();
    const data = p.last('dataPage').data;
    expect(data.pageSize).toBe(100);
    expect(data.rows.length).toBe(100);
    expect(data.rows[99][0]).toBe('99');
    await p.send({ type: 'sort', columnIndex: 0, direction: 'desc' });
    expect(p.last('dataPage').data.rows.length).toBe(100);
    expect(p.last('dataPage').data.rows[0][0]).toBe(String(ROWS - 1));
    // the next block, as the grid asks for it
    expect((await p.fetchPage(100, 100))!.rows[0][0]).toBe(String(ROWS - 101));
  }, 60_000);

  it('opening reads the first rows once: the sample that sets the page size begins the first page', async () => {
    const read: string[][] = [];
    const query = engine.query.bind(engine);
    vi.spyOn(engine, 'query').mockImplementation(async (sql: string, ...rest: any[]) => {
      const result = await query(sql, ...rest);
      if (sql.includes('left(CAST(')) { read.push(...result.rows); }
      return result;
    });
    const p = await open();
    const data = p.last('dataPage').data;
    expect(data.rows.map((r: string[]) => r[0])).toEqual(Array.from({ length: data.rows.length }, (_, i) => String(i)));
    expect(read.length).toBe(data.rows.length); // not 50 more
  }, 60_000);

  it('a few rows (a query result) are read at once, without measuring a sample first', async () => {
    const p = await open();
    const table = p.last('dataPage').data.tableName;
    const queries: string[] = [];
    const query = engine.query.bind(engine);
    vi.spyOn(engine, 'query').mockImplementation(async (sql: string, ...rest: any[]) => { queries.push(sql); return query(sql, ...rest); });
    await p.send({ type: 'executeQuery', sql: `SELECT * FROM ${table} WHERE id < 59`, mode: 'inline' });
    expect(p.last('queryError')).toBeUndefined();
    expect(p.last('dataPage').data.rows.length).toBe(59);
    // one page query: no sample of 50 rows read first
    expect(queries.filter(q => q.includes('left(CAST(')).length).toBe(1);
  }, 60_000);

  it('the page size follows how long a sample of rows took: pages of about 150 ms', () => {
    expect(pageSizeFor(5, 50)).toBe(BLOCK_SIZE); // fast rows (or just query overhead)
    expect(pageSizeFor(12, 50)).toBe(BLOCK_SIZE);
    expect(pageSizeFor(20, 50)).toBe(500); // 0.2 ms a row
    // Just under 1 ms a row used to mean "fast": pages of 2,000 rows, ~2 s each
    expect(pageSizeFor(49, 50)).toBe(100);
    expect(pageSizeFor(50, 50)).toBe(100);
    expect(pageSizeFor(92, 50)).toBe(50); // the user's file: 50 rows, ~0.1 s
    expect(pageSizeFor(400, 50)).toBe(50); // never less than a screen
    expect(pageSizeFor(400, 10)).toBe(BLOCK_SIZE); // a table smaller than the sample
  });

  it('saving after deleting rows writes the table as stored: no sort of every column', async () => {
    // Sorting copied every column: with a Parquet file of large values
    // (1 GB in memory) Save failed with "Out of Memory" (and the engine restart lost the edits)
    const p = await open();
    const page = (await p.fetchPage(0, 10))!;
    await p.send({ type: 'deleteRows', rowids: page.rowids.slice(1, 3) });
    const exports: string[] = [];
    const writeParquet = engine.writeParquet.bind(engine);
    vi.spyOn(engine, 'writeParquet').mockImplementation(async (q: string, path: string, o: any) => { exports.push(q); return writeParquet(q, path, o); });
    await p.send({ type: 'save' });
    expect(p.last('error')).toBeUndefined();
    expect(exports).toHaveLength(1);
    expect(exports[0]).not.toMatch(/ORDER BY/);
    // ...in the displayed order: 0, then 3 (1 and 2 deleted)
    const saved = await engine.query(`SELECT count(*) FROM read_parquet('${sqlPath(path)}')`);
    expect(saved.rows[0][0]).toBe(String(ROWS - 2));
    const firstIds = await engine.query(`SELECT id FROM read_parquet('${sqlPath(path)}') LIMIT 3`);
    expect(firstIds.rows.map(r => r[0])).toEqual(['0', '3', '4']);
  }, 180_000);

  it('rows inserted in the middle are saved in their displayed order (sorted, without compacting)', async () => {
    const p = await open();
    const page = (await p.fetchPage(0, 10))!;
    await p.send({ type: 'addRowAt', rowid: page.rowids[0], position: 'below' });
    const queries: string[] = [];
    const exports: string[] = [];
    const query = engine.query.bind(engine);
    vi.spyOn(engine, 'query').mockImplementation(async (sql: string, ...rest: any[]) => { queries.push(sql); return query(sql, ...rest); });
    const writeParquet = engine.writeParquet.bind(engine);
    vi.spyOn(engine, 'writeParquet').mockImplementation(async (q: string, path: string, o: any) => { exports.push(q); return writeParquet(q, path, o); });
    await p.send({ type: 'save' });
    expect(p.last('error')).toBeUndefined();
    // never compacted to save (it could renumber rowids)
    expect(queries).not.toContain('CHECKPOINT');
    expect(exports[0]).toMatch(/ORDER BY/);
    const firstIds = await engine.query(`SELECT id FROM read_parquet('${sqlPath(path)}') LIMIT 3`);
    expect(firstIds.rows.map(r => r[0])).toEqual(['0', '', '1']) // (the new row's id is NULL);
  }, 180_000);

  it('pages read while scrolling, sorted or searched are shortened too', async () => {
    const p = await open();
    await p.send({ type: 'sort', columnIndex: 0, direction: 'desc' });
    const page = (await p.fetchPage(0, 2000)) as any;
    expect(page.rows[0][0]).toBe(String(ROWS - 1));
    expect(Math.max(...page.rows.flat().map((c: string) => c.length))).toBe(CELL_TEXT_LIMIT + 1);
    await p.send({ type: 'search', term: 'name 7' });
    expect(p.last('error')).toBeUndefined();
  }, 60_000);

  it('the whole value of a cell is read on demand (text and JSON)', async () => {
    const p = await open();
    const page = (await p.fetchPage(0, 10))!;
    p.clearMessages();
    await p.send({ type: 'cellValue', rowid: page.rowids[3], columnIndex: 2 });
    let value = p.last('cellValue').data;
    expect(value.text).toBe('n'.repeat(BIG) + '3');
    await p.send({ type: 'cellValue', rowid: page.rowids[3], columnIndex: 3 });
    value = p.last('cellValue').data;
    expect(JSON.parse(value.json)).toEqual({ call1: { request: 'q'.repeat(BIG) + '3', status: 200 } });
    expect(value.json.length).toBeGreaterThan(NESTED_JSON_LIMIT);
  }, 60_000);

  it('copying shortened cells copies their whole values', async () => {
    const p = await open();
    const page = (await p.fetchPage(0, 10))!;
    await p.send({ type: 'copyCells', rowids: [page.rowids[1]], columns: [2], header: false, delimiter: ',' });
    expect(clipboard.at(-1)).toBe('n'.repeat(BIG) + '1');
    await p.send({ type: 'copyCells', rowids: page.rowids.slice(0, 2), columns: [0, 1, 2], header: true, delimiter: ',' });
    expect(clipboard.at(-1)).toBe(`id,name,note\n0,name 0,${'n'.repeat(BIG)}0\n1,name 1,${'n'.repeat(BIG)}1`);
  }, 60_000);

  it('copied whole, a value with a line break of any kind (\\r alone too) is quoted like a CSV field', async () => {
    const p = await open();
    const page = (await p.fetchPage(0, 10))!;
    await p.send({ type: 'editCell', rowid: page.rowids[0], columnIndex: 1, value: 'a\rb' });
    await p.send({ type: 'copyCells', rowids: page.rowids.slice(0, 2), columns: [0, 1], header: false, delimiter: '\t' });
    expect(clipboard.at(-1)).toBe('0\t"a\rb"\n1\tname 1');
  }, 60_000);

  it('an edit of a long cell keeps the whole new value, and Save writes it', async () => {
    const p = await open();
    const page = (await p.fetchPage(0, 10))!;
    const value = 'x'.repeat(10_000);
    await p.send({ type: 'editCell', rowid: page.rowids[0], columnIndex: 2, value });
    expect(p.last('error')).toBeUndefined();
    await p.send({ type: 'save' });
    const saved = await engine.query(`SELECT note, length(note) FROM read_parquet('${sqlPath(path)}') ORDER BY id LIMIT 2`);
    expect(saved.rows[0]).toEqual([value, '10000']);
    expect(saved.rows[1][1]).toBe(String(BIG + 1)); // the others untouched, whole
  }, 60_000);
});
