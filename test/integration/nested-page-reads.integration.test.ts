/**
 * Integration tests: pages of a table with nested columns, read by row id
 * (under a sort, a filter, a search).
 *
 * Rows picked out of the table by id stay tied to the block of 2048 rows
 * they were read with: converting their nested values to text and JSON
 * went through the whole block's values. On the user's Parquet file a page
 * of 50 rows under a sort took 0.3–0.9 s (to_json of a column whose values
 * are all too large to need it: 175 ms alone). The page's rows are copied
 * first and converted from the copy: ~0.1 s, the same text and JSON. So is
 * the row of a cell opened in the inspector (its JSON took 0.4–1 s: 50 ms).
 *
 * Real CsvPreviewPanel (fake webview) + real DuckDB worker.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';

const extUri = vscode.Uri.file('/fake-extension');
const ROWS = 3000; // more than one block of 2048

// id; shuffled (a sort by it spreads a page over the table); a list too large for its JSON; a small struct
const DATA = `SELECT i AS id, (i * 7919) % ${ROWS} AS shuffled, 'name ' || i AS label,
  list_transform(range(200), j -> {'k': j, 'v': 'value ' || (i + j)}) AS heavy,
  {'n': i, 'tags': ['t' || (i % 5), NULL]} AS small
  FROM range(${ROWS}) r(i)`;

describe('Pages of a table with nested columns, read by row id', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let p: FakeWebviewPanel;
  let table: string;
  let queries: string[];

  beforeAll(async () => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-nestedpages-'));
    const path = join(tmp, 'heavy.parquet');
    await engine.query(`COPY (${DATA}) TO '${path.replace(/\\/g, '/')}' (FORMAT PARQUET)`);
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
    p = created[created.length - 1];
    await p.send({ type: 'ready' });
    expect(p.last('error')).toBeUndefined();
    table = p.last('dataPage').data.tableName;
    queries = [];
    const query = engine.query.bind(engine);
    vi.spyOn(engine, 'query').mockImplementation(async (sql: string, ...rest: any[]) => { queries.push(sql); return query(sql, ...rest); });
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  /** What the page should hold, read straight from the table in that order. */
  async function expected(order: string, where: string, offset: number, limit: number) {
    const rows = (await engine.query(
      `SELECT CAST(id AS VARCHAR), left(CAST(heavy AS VARCHAR), 501), CAST(small AS VARCHAR), ` +
      `CASE WHEN length(CAST(heavy AS VARCHAR)) <= 4000 THEN CAST(to_json(heavy) AS VARCHAR) END, CAST(to_json(small) AS VARCHAR) ` +
      `FROM "${table}" ${where} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`
    )).rows;
    return {
      ids: rows.map(r => r[0]),
      heavy: rows.map(r => r[1]),
      small: rows.map(r => r[2]),
      heavyJson: rows.map(r => r[3] ?? ''),
      smallJson: rows.map(r => r[4] ?? ''),
    };
  }

  async function shown(offset: number, limit: number) {
    queries.length = 0;
    const page = (await p.fetchPage(offset, limit))!;
    const nested = (i: number) => (page.nested?.[i] ?? []).map((j: string | null) => j ?? '');
    return {
      page: { ids: page.rows.map(r => r[0]), heavy: page.rows.map(r => r[3]), small: page.rows.map(r => r[4]), heavyJson: nested(3), smallJson: nested(4) },
      reads: queries.filter(q => q.includes('left(CAST(')),
    };
  }

  it('under a sort (rows in a few runs of ids): the same text and JSON, converted from a copy of the page rows', async () => {
    await p.send({ type: 'sort', columnIndex: 0, direction: 'desc' });
    const { page, reads } = await shown(1000, 50);
    expect(page).toEqual(await expected('id DESC', '', 1000, 50));
    expect(page.heavy[0].length).toBe(501); // shortened, "there is more"
    expect(page.heavyJson.every(j => j === '')).toBe(true); // too large for its JSON
    expect(JSON.parse(page.smallJson[0])).toEqual({ n: 1999, tags: ['t4', null] });
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every(q => /AS MATERIALIZED/.test(q))).toBe(true);
  });

  it('a page spread over the table (joined to the view): the same, from a copy too', async () => {
    await p.send({ type: 'sort', columnIndex: 1, direction: 'asc' });
    const { page, reads } = await shown(500, 60);
    expect(page).toEqual(await expected('shuffled', '', 500, 60));
    expect(reads.every(q => /AS MATERIALIZED/.test(q) && /JOIN/.test(q))).toBe(true);
  });

  it('a search: the same rows and values as the table gives', async () => {
    await p.send({ type: 'sort', columnIndex: 0, direction: 'none' });
    await p.send({ type: 'search', term: 'name 12' });
    const { page } = await shown(0, 200);
    expect(page).toEqual(await expected('id', `WHERE contains(label, 'name 12')`, 0, 200));
    expect(page.ids.length).toBe(111); // 12, 120-129, 1200-1299
  });

  it('no sort, filter or search (rows as stored): their ids first, then the rows from a copy', async () => {
    await p.send({ type: 'search', term: '' });
    for (const offset of [0, 1990, 2950]) { // across the blocks of 2048 rows, up to the end
      const { page, reads } = await shown(offset, 100);
      expect(page).toEqual(await expected('id', '', offset, 100));
      expect(reads.every(q => /AS MATERIALIZED/.test(q))).toBe(true);
    }
    expect((await shown(2950, 100)).page.ids.length).toBe(50);
  });

  it('a cell\'s whole value (the inspector): converted from a copy of its row, the same text and JSON', async () => {
    const page = (await p.fetchPage(2100, 10))!;
    queries.length = 0;
    await p.send({ type: 'cellValue', rowid: page.rowids[3], columnIndex: 3 });
    const reads = queries.filter(q => q.includes('to_json('));
    expect(reads.length).toBe(1);
    expect(reads[0]).toMatch(/AS MATERIALIZED/);
    const [text, json] = (await engine.query(
      `SELECT CAST(heavy AS VARCHAR), CAST(to_json(heavy) AS VARCHAR) FROM "${table}" WHERE id = 2103`
    )).rows[0];
    expect(p.last('cellValue').data).toEqual({ rowid: page.rowids[3], columnIndex: 3, text, json });
  });
});
