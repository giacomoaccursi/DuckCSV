/**
 * Integration tests: nested values (Parquet lists, structs, maps).
 *
 * Their text as DuckDB writes it can't be read back reliably (strings without
 * quotes, NULL vs 'NULL'): pages also carry their JSON, for display only.
 * The rows themselves keep DuckDB's text (edits, search, copy and save use it).
 *
 * Real CsvPreviewPanel (fake webview) + real DuckDB worker.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';
import { isNestedType } from '../../src/services/TableManager';

const extUri = vscode.Uri.file('/fake-extension');

const ORDERS = `SELECT * FROM (VALUES
  (1, {'name': 'Ann', 'address': {'city': 'Rome', 'zip': '00100'}}, [1, 2, 3], MAP {'a': 1}, [{'sku': 'X1', 'qty': 2}], ['red', NULL], 'plain'),
  (2, {'name': 'Bob', 'address': {'city': 'Milan', 'zip': NULL}}, [], MAP {}, [], NULL, 'text'),
  (3, NULL, NULL, NULL, NULL, ['a, b', 'NULL'], NULL)
) v(id, customer, nums, attrs, items, tags, note)`;

describe('Nested values', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let path: string;

  beforeEach(async () => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-nested-'));
    path = join(tmp, 'orders.parquet');
    await engine.query(`COPY (${ORDERS}) TO '${path.replace(/\\/g, '/')}' (FORMAT PARQUET)`);
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  async function open(e = engine): Promise<FakeWebviewPanel> {
    CsvPreviewPanel.createOrShow(extUri, { engine: e, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
    const p = created[created.length - 1];
    await p.send({ type: 'ready' });
    expect(p.last('error')).toBeUndefined();
    return p;
  }

  const parse = (json: string) => (json === '' ? null : JSON.parse(json));

  it('nested types are recognized', () => {
    for (const t of ['INTEGER[]', 'VARCHAR[3]', 'STRUCT(a INTEGER)', 'STRUCT(sku VARCHAR, qty INTEGER)[]', 'MAP(VARCHAR, INTEGER)', 'UNION(a INTEGER, b VARCHAR)']) {
      expect(isNestedType(t), t).toBe(true);
    }
    for (const t of ['INTEGER', 'VARCHAR', 'DECIMAL(18,3)', 'TIMESTAMP WITH TIME ZONE', undefined]) {
      expect(isNestedType(t), String(t)).toBe(false);
    }
  });

  it('the first page carries the JSON of every nested column, and only those', async () => {
    const p = await open();
    const data = p.last('dataPage').data;
    expect(Object.keys(data.nested).map(Number).sort()).toEqual([1, 2, 3, 4, 5]); // not id, not note
    expect(data.nested[1].map(parse)).toEqual([
      { name: 'Ann', address: { city: 'Rome', zip: '00100' } },
      { name: 'Bob', address: { city: 'Milan', zip: null } },
      null,
    ]);
    expect(data.nested[2].map(parse)).toEqual([[1, 2, 3], [], null]);
    expect(data.nested[3].map(parse)).toEqual([{ a: 1 }, {}, null]);
    expect(data.nested[4].map(parse)).toEqual([[{ sku: 'X1', qty: 2 }], [], null]);
    expect(data.nested[5].map(parse)).toEqual([['red', null], null, ['a, b', 'NULL']]); // NULL is not 'NULL'
    // The rows keep DuckDB's text
    expect(data.rows[0][2]).toBe('[1, 2, 3]');
  });

  it('pages read while scrolling, sorted or filtered carry it too, aligned with their rows', async () => {
    const p = await open();
    await p.send({ type: 'sort', columnIndex: 0, direction: 'desc' });
    const sorted = (await p.fetchPage(0, 10)) as any;
    expect(sorted.rows.map((r: string[]) => r[0])).toEqual(['3', '2', '1']);
    expect(sorted.nested[2].map(parse)).toEqual([null, [], [1, 2, 3]]);

    await p.send({ type: 'search', term: 'milan' });
    const found = (await p.fetchPage(0, 10)) as any;
    expect(found.rows.map((r: string[]) => r[0])).toEqual(['2']);
    expect(parse(found.nested[1][0])).toEqual({ name: 'Bob', address: { city: 'Milan', zip: null } });
  });

  it('a query result with nested columns carries it too', async () => {
    const p = await open();
    const t = p.last('dataPage').data.tableName;
    await p.send({ type: 'executeQuery', sql: `SELECT id, customer.address AS address, items FROM ${t} ORDER BY id`, mode: 'inline' });
    const data = p.last('dataPage').data;
    expect(Object.keys(data.nested).map(Number)).toEqual([1, 2]);
    expect(parse(data.nested[1][0])).toEqual({ city: 'Rome', zip: '00100' });
  });

  it("a query's nested columns taken from the file are editable, with or without a WHERE", async () => {
    const p = await open();
    const t = p.last('dataPage').data.tableName;
    for (const [sql, editable] of [
      [`SELECT * FROM ${t}`, [true, true, true, true, true, true, true]],
      [`SELECT items, customer, id + 0 AS n FROM ${t} WHERE id > 1`, [true, true, false]],
      [`SELECT customer FROM ${t} WHERE id = 1`, [true]],
    ] as const) {
      await p.send({ type: 'executeQuery', sql, mode: 'inline' });
      expect(p.last('queryError'), sql).toBeUndefined();
      expect(p.last('dataPage').data.editableColumns, sql).toEqual(editable);
    }
  });

  describe('editing nested values', () => {
    const schema = async () => (await engine.query(`DESCRIBE SELECT * FROM read_parquet('${path.replace(/\\/g, '/')}')`)).rows.map(r => r[1]);
    async function edit(p: FakeWebviewPanel, row: number, column: number, value: string) {
      const page = (await p.fetchPage(0, 10))!;
      p.clearMessages();
      await p.send({ type: 'editCell', rowid: page.rowids[row], columnIndex: column, value });
      return { confirm: p.last('cellEditConfirm')?.data, rejected: p.last('cellEditRejected')?.data, error: p.last('error')?.message };
    }

    it('a list written like DuckDB does, or as JSON, is stored as a list', async () => {
      const p = await open();
      let r = await edit(p, 0, 2, '[1, 2, 99]');
      expect(r.error).toBeUndefined();
      expect(r.confirm.value).toBe('[1, 2, 99]');
      expect(parse(r.confirm.nested)).toEqual([1, 2, 99]);
      r = await edit(p, 1, 2, '[7,8]'); // JSON
      expect(r.confirm.value).toBe('[7, 8]');
      expect(r.confirm.columnTypes[2]).toBe('INTEGER[]');
    });

    it('a struct can be written as JSON; the answer is how DuckDB stores it', async () => {
      const p = await open();
      const r = await edit(p, 0, 1, '{"name": "Zoe", "address": {"city": "Paris", "zip": "75001"}}');
      expect(r.error).toBeUndefined();
      expect(r.confirm.value).toBe("{'name': Zoe, 'address': {'city': Paris, 'zip': 75001}}");
      expect(parse(r.confirm.nested)).toEqual({ name: 'Zoe', address: { city: 'Paris', zip: '75001' } });
    });

    it('a value that is not a list is refused: the column keeps its type, and so does the saved Parquet', async () => {
      const p = await open();
      const r = await edit(p, 0, 2, 'not a list');
      expect(r.error).toMatch(/not a list that fits column "nums" \(INTEGER\[\]\).*\[1, 2, 3\].*JSON/);
      expect(r.rejected).toEqual({ rowid: 0, columnIndex: 2, value: '[1, 2, 3]' });
      const table = (await engine.query(`SELECT table_name FROM information_schema.columns WHERE column_name = 'nums'`)).rows[0][0];
      expect((await engine.query(`SELECT data_type FROM information_schema.columns WHERE table_name = '${table}' AND column_name = 'nums'`)).rows[0][0]).toBe('INTEGER[]');
      await edit(p, 1, 6, 'changed'); // a real edit, so Save writes
      await p.send({ type: 'save' });
      expect(p.last('error')).toBeUndefined();
      expect(await schema()).toEqual(['INTEGER', 'STRUCT("name" VARCHAR, address STRUCT(city VARCHAR, zip VARCHAR))',
        'INTEGER[]', 'MAP(VARCHAR, INTEGER)', 'STRUCT(sku VARCHAR, qty INTEGER)[]', 'VARCHAR[]', 'VARCHAR']);
    });

    // DuckDB updates a list (or map) by deleting and re-inserting the row: it
    // gets a new rowid and moves to the end of the table
    it('after editing a list the rows stay in file order, with the right values', async () => {
      const p = await open();
      await edit(p, 0, 2, '[9]');
      const page = (await p.fetchPage(0, 10)) as any;
      expect(page.rows.map((r: string[]) => r[0])).toEqual(['1', '2', '3']);
      expect(page.rows[0][2]).toBe('[9]');
      expect(parse(page.nested[2][0])).toEqual([9]);
    });

    it('after editing a list under a sort, every row shows its own values', async () => {
      const p = await open();
      await p.send({ type: 'sort', columnIndex: 0, direction: 'desc' });
      const before = (await p.fetchPage(0, 10))!;
      await p.send({ type: 'editCell', rowid: before.rowids[1], columnIndex: 2, value: '[42]' }); // id 2
      await p.send({ type: 'editCell', rowid: before.rowids[2], columnIndex: 3, value: '{"z": 26}' }); // id 1, a map as JSON
      expect(p.last('error')).toBeUndefined();
      const after = (await p.fetchPage(0, 10))!;
      expect(after.rows.map(r => [r[0], r[2], r[3]])).toEqual([['3', '', ''], ['2', '[42]', '{}'], ['1', '[1, 2, 3]', '{z=26}']]);
      expect(after.rowids).toEqual(before.rowids);
    });

    it('undo of a list edit puts the old list back in place', async () => {
      const p = await open();
      await edit(p, 0, 2, '[9]');
      await p.send({ type: 'undo' });
      const page = (await p.fetchPage(0, 10))!;
      expect(page.rows.map(r => [r[0], r[2]])).toEqual([['1', '[1, 2, 3]'], ['2', '[]'], ['3', '']]);
    });

    it('emptying a nested cell makes it NULL', async () => {
      const p = await open();
      const r = await edit(p, 0, 4, '');
      expect(r.error).toBeUndefined();
      expect(r.confirm.value).toBe('');
      expect((await p.fetchPage(0, 1) as any).nested[4][0]).toBe('');
    });
  });

  it('a Parquet file saved by DuckCSV can be read again by the same engine', async () => {
    const p = await open();
    const page = (await p.fetchPage(0, 10))!;
    await p.send({ type: 'editCell', rowid: page.rowids[0], columnIndex: 6, value: 'saved' });
    await p.send({ type: 'save' });
    expect(p.last('error')).toBeUndefined();
    const again = await engine.query(`SELECT note FROM read_parquet('${path.replace(/\\/g, '/')}') ORDER BY id`);
    expect(again.rows.map(r => r[0])).toEqual(['saved', 'text', '']);
  });

  it('the queries that open nested columns up run and give the expected columns and rows', async () => {
    const p = await open();
    const t = p.last('dataPage').data.tableName;
    const run = async (sql: string) => {
      p.clearMessages();
      await p.send({ type: 'executeQuery', sql, mode: 'inline' });
      expect(p.last('queryError'), sql).toBeUndefined();
      return p.last('dataPage').data;
    };
    const { expandFieldsSql, unnestSql, structFields } = await import('../../media/src/query/nested-queries.js');
    const fields = structFields(p.last('dataPage').data.columnTypes[1]);
    let data = await run(expandFieldsSql(`"${t}"`, p.last('dataPage').data.headers, 1, fields));
    expect(data.headers).toEqual(['id', 'customer.name', 'customer.address', 'nums', 'attrs', 'items', 'tags', 'note']);
    expect(data.rows.map((r: string[]) => r[1])).toEqual(['Ann', 'Bob', '']);

    const headers = ['id', 'customer', 'nums', 'attrs', 'items', 'tags', 'note'];
    const perItem = unnestSql(`"${t}"`, headers, 4);
    data = await run(perItem);
    expect(data.rows.map((r: string[]) => [r[0], r[4]])).toEqual([['1', "{'sku': X1, 'qty': 2}"]]); // rows with an empty list left out
    expect(data.columnTypes[4]).toBe('STRUCT(sku VARCHAR, qty INTEGER)');

    data = await run(expandFieldsSql(`(${perItem})`, headers, 4, structFields(data.columnTypes[4])));
    expect(data.headers).toEqual(['id', 'customer', 'nums', 'attrs', 'items.sku', 'items.qty', 'tags', 'note']);
    expect(data.rows[0].slice(4, 6)).toEqual(['X1', '2']);
  });

  it('a file without nested columns sends no JSON', async () => {
    path = join(tmp, 'flat.parquet');
    await engine.query(`COPY (SELECT 1 AS a, 'x' AS b) TO '${path.replace(/\\/g, '/')}' (FORMAT PARQUET)`);
    const p = await open();
    expect(p.last('dataPage').data.nested).toBeUndefined();
  });

  it('without the json extension the pages still come, as text only', async () => {
    // No bundled extensions: a CSV, and a query that makes nested values
    // DuckDB-WASM without its bundled extensions (native DuckDB has json built in)
    const bare = createRealEngine({ kind: 'wasm', extensionsDir: join(tmpdir(), 'duckcsv-no-such-extensions') });
    try {
      path = join(tmp, 'flat.csv');
      require('fs').writeFileSync(path, 'id\n1\n2\n');
      const p = await open(bare);
      const t = p.last('dataPage').data.tableName;
      await p.send({ type: 'executeQuery', sql: `SELECT id, [id, id + 1] AS pair FROM ${t} ORDER BY id`, mode: 'inline' });
      expect(p.last('queryError')).toBeUndefined();
      const data = p.last('dataPage').data;
      expect(data.rows).toEqual([['1', '[1, 2]'], ['2', '[2, 3]']]);
      expect(data.nested).toBeUndefined();
      expect((await p.fetchPage(0, 10))!.rows.length).toBe(2);
    } finally {
      bare.dispose();
    }
  }, 60_000);
});
