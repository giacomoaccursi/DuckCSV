/**
 * Integration tests: SQLite databases, opened as DuckDB's are: every table
 * listed, one read when it is shown or a query names it. Types come from the
 * values stored, since SQLite puts any value in any column.
 *
 * Real CsvWorkspacePanel (fake webview) + real DuckDB + real reader worker.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, crashEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { DATABASE_EDITOR, DatabaseEditorProvider } from '../../src/panels/DatabaseEditorProvider';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const extUri = vscode.Uri.file('/fake-extension');
// Not seen by vite, which doesn't know this module
const { DatabaseSync } = (process as any).getBuiltinModule('node:sqlite');

function makeSqlite(path: string, sql: string): void {
  const db = new DatabaseSync(path);
  try { db.exec(sql); } finally { db.close(); }
}

const SHOP = `
  CREATE TABLE orders (id INTEGER PRIMARY KEY, customer TEXT, total REAL, day DATE, at DATETIME);
  INSERT INTO orders WITH RECURSIVE r(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM r WHERE i < 5000)
    SELECT i, 'customer ' || (i * 7 % 1000), i / 4.0, '2024-01-' || printf('%02d', 1 + i % 28), '2024-01-02 10:30:00' FROM r;
  CREATE TABLE codes (code TEXT PRIMARY KEY, label) WITHOUT ROWID;
  INSERT INTO codes VALUES ('b', 'È "quoted", with
two lines'), ('a', '');
  CREATE VIEW large AS SELECT id, total FROM orders WHERE total > 1200;
  CREATE VIEW broken AS SELECT * FROM missing;
  CREATE TABLE empty (n INTEGER, t TEXT);
`;

describe('SQLite databases', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let shop: string;

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-sqlite-'));
    shop = join(tmp, 'shop (1).db');
    makeSqlite(shop, SHOP);
    vi.spyOn(vscode.window as any, 'showWarningMessage').mockImplementation(async () => undefined);
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  async function open(path = shop): Promise<FakeWebviewPanel> {
    const panel = new FakeWebviewPanel(DATABASE_EDITOR, 'db');
    created.push(panel);
    const provider = new DatabaseEditorProvider(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any);
    provider.resolveCustomEditor(provider.openCustomDocument(vscode.Uri.file(path) as any), panel as any);
    await panel.send({ type: 'ready' });
    return panel;
  }
  /** Open a database made with `sql`, and give its first table's page. */
  async function pageOf(sql: string): Promise<any> {
    const path = join(tmp, 'made.sqlite');
    makeSqlite(path, sql);
    const p = await open(path);
    expect(p.last('error')).toBeUndefined();
    return p.last('dataPage').data;
  }
  const tables = (p: FakeWebviewPanel) => p.last('tableList').tables.map((t: any) => `${t.name}:${t.rows === 'unknown' ? '?' : t.rowCount}`);
  const page = (p: FakeWebviewPanel) => p.last('dataPage').data;

  it('every table and view listed, with its columns; the first one shown', async () => {
    const p = await open();
    expect(p.last('error')).toBeUndefined();
    expect(tables(p)).toEqual(['codes:2', 'empty:0', 'orders:5000', 'broken:?', 'large:?']);
    expect(p.last('tableList').tables[2].headers).toEqual(['id', 'customer', 'total', 'day', 'at']);
    expect(page(p)).toMatchObject({ tableName: 'codes', headers: ['code', 'label'], totalRows: 2 });
    expect(page(p).rows).toEqual([['a', ''], ['b', 'È "quoted", with\ntwo lines']]);
  });

  it('typed: sorted by value, dates as dates, pages far down', async () => {
    const p = await open();
    await p.send({ type: 'switchTable', tableName: 'orders' });
    expect(page(p).columnTypes).toEqual(['BIGINT', 'VARCHAR', 'DOUBLE', 'DATE', 'TIMESTAMP']);
    expect(page(p).rows[0]).toEqual(['1', 'customer 7', '0.25', '2024-01-02', '2024-01-02 10:30:00']);
    expect((await p.fetchPage(4990, 100))!.rows.at(-1)![0]).toBe('5000');
    await p.send({ type: 'sort', columnIndex: 2, direction: 'desc' });
    expect((await p.fetchPage(0, 1))!.rows[0][0]).toBe('5000');
  });

  it('a view; an empty table; a view that fails says why and the table shown stays', async () => {
    const p = await open();
    await p.send({ type: 'switchTable', tableName: 'large' });
    expect(page(p)).toMatchObject({ tableName: 'large', totalRows: 200 });
    await p.send({ type: 'switchTable', tableName: 'empty' });
    expect(page(p)).toMatchObject({ tableName: 'empty', headers: ['n', 't'], columnTypes: ['BIGINT', 'VARCHAR'], totalRows: 0 });
    await p.send({ type: 'switchTable', tableName: 'broken' });
    expect(p.last('error').message).toMatch(/shop \(1\)\.db.*missing/);
    expect(p.last('tableList').activeTable).toBe('empty');
  });

  it('a query reads the tables it names, shown or not', async () => {
    const p = await open();
    await p.send({ type: 'executeQuery', sql: 'SELECT c.code, count(*) AS n FROM Codes c, ORDERS o GROUP BY 1 ORDER BY 1', mode: 'inline' });
    expect(p.last('queryError')).toBeUndefined();
    expect(page(p).rows).toEqual([['a', '5000'], ['b', '5000']]);
    await p.send({ type: 'executeQuery', sql: 'SELECT * FROM broken', mode: 'inline' });
    expect(p.last('queryError').message).toMatch(/missing/);
  });

  describe('a column holds any value, as SQLite allows', () => {
    it('numbers and text: text, each as stored', async () => {
      const data = await pageOf(`CREATE TABLE t (n INTEGER); INSERT INTO t VALUES (5), ('not a number'), (NULL), (1.5), (2.0)`);
      expect(data.columnTypes).toEqual(['VARCHAR']);
      expect(data.rows).toEqual([['5'], ['not a number'], [''], ['1.5'], ['2']]);
    });

    it('no declared type (CREATE TABLE AS): the type of the values', async () => {
      const data = await pageOf(`CREATE TABLE t AS SELECT 1 + 0 AS i, 'é' AS s, 2.5 * 1 AS r, x'00FF' AS b`);
      expect(data.columnTypes).toEqual(['BIGINT', 'VARCHAR', 'DOUBLE', 'BLOB']);
      expect(data.rows).toEqual([['1', 'é', '2.5', '\\x00\\xFF']]);
    });

    it('64-bit integers, and one among decimals, exact', async () => {
      const data = await pageOf(`CREATE TABLE t (a INTEGER, b); INSERT INTO t VALUES (9223372036854775807, 9007199254740993), (1, 0.5)`);
      expect(data.rows).toEqual([['9223372036854775807', '9007199254740993'], ['1', '0.5']]);
    });

    it('dates not as DuckDB writes them stay the text stored', async () => {
      const data = await pageOf(`CREATE TABLE t (a DATE, b DATETIME, c DATE);
        INSERT INTO t VALUES ('2024-02-30', '2024-01-02T10:00:00Z', '2024-01-02'), ('2024-01-01', '2024-01-02 10:00:00', '2024-02-29')`);
      expect(data.columnTypes).toEqual(['VARCHAR', 'VARCHAR', 'DATE']);
      expect(data.rows[0]).toEqual(['2024-02-30', '2024-01-02T10:00:00Z', '2024-01-02']);
    });

    it('rows of NULLs, empty text, a text larger than DuckDB reads in a line', async () => {
      const data = await pageOf(`CREATE TABLE t (x); INSERT INTO t VALUES (NULL), (''), (NULL), (replace(hex(zeroblob(1500000)), '0', 'è'))`);
      expect(data.totalRows).toBe(4);
      expect((await engine.query(`SELECT x IS NULL, length(x) FROM t`)).rows).toEqual([['true', ''], ['false', '0'], ['true', ''], ['false', '3000000']]);
    });

    it('names DuckDB takes as the same, or special ones', async () => {
      const data = await pageOf(`CREATE TABLE "a ""b"" (c)" ("x y" INTEGER, "x""z" TEXT); INSERT INTO "a ""b"" (c)" VALUES (1, 'v')`);
      expect(data).toMatchObject({ tableName: 'a "b" (c)', headers: ['x y', 'x"z'], rows: [['1', 'v']] });
    });
  });

  it('Stop or a crash (the engine restarts): opened again, on the same table', async () => {
    const p = await open();
    await p.send({ type: 'switchTable', tableName: 'orders' });
    p.clearMessages();
    await crashEngine(engine);
    await vi.waitFor(() => expect(page(p)).toMatchObject({ tableName: 'orders', totalRows: 5000 }), { timeout: 30_000 });
  });

  it('changed by another program: read again', async () => {
    const p = await open();
    makeSqlite(shop, `INSERT INTO codes VALUES ('c', 'new')`);
    utimesSync(shop, new Date(), new Date(Date.now() + 5000));
    await p.setVisible(false);
    await p.setVisible(true);
    expect(page(p)).toMatchObject({ tableName: 'codes', totalRows: 3 });
  });

  it('open for writing in another program: read all the same; nothing written, nothing left behind', async () => {
    const bytes = readFileSync(shop);
    const other = new DatabaseSync(shop);
    other.exec('BEGIN IMMEDIATE');
    try {
      expect(page(await open()).totalRows).toBe(2);
    } finally {
      other.exec('ROLLBACK');
      other.close();
    }
    expect(readFileSync(shop).equals(bytes)).toBe(true);
    expect(readdirSync(tmp)).toEqual(['shop (1).db']);
  });

  it('two panels on the same file, and a file of the same tables', async () => {
    const a = await open();
    const copy = join(tmp, 'copy.sqlite3');
    copyFileSync(shop, copy);
    const b = await open(copy);
    expect(b.last('error')).toBeUndefined();
    expect(page(b)).toMatchObject({ tableName: 'codes_2', totalRows: 2 });
    b.dispose();
    await flush(engine);
    await a.send({ type: 'search', term: 'quoted' });
    expect((await a.fetchPage(0, 5))!.rows).toHaveLength(1);
  });

  it('added to a workspace with a CSV; a file that is no database says so', async () => {
    const p = await open();
    const csv = join(tmp, 'extra.csv');
    writeFileSync(csv, 'code,qty\na,3\n');
    await p.send({ type: 'addTable', filePath: csv });
    await p.send({ type: 'executeQuery', sql: 'SELECT qty FROM extra JOIN codes USING (code)', mode: 'inline' });
    expect(page(p).rows).toEqual([['3']]);
    const bad = join(tmp, 'bad.sqlite');
    writeFileSync(bad, 'hello');
    expect((await open(bad)).last('error').message).toMatch(/not a DuckDB or SQLite database/);
    writeFileSync(bad, Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(2000, 7)]));
    expect((await open(bad)).last('error').message).toMatch(/bad\.sqlite" could not be read/);
  });

  it('the manifest opens *.sqlite and *.sqlite3 in DuckCSV', () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf8'));
    const patterns = pkg.contributes.customEditors.find((e: any) => e.viewType === DATABASE_EDITOR).selector.map((s: any) => s.filenamePattern);
    expect(patterns).toEqual(expect.arrayContaining(['*.db', '*.sqlite', '*.sqlite3']));
  });
});
