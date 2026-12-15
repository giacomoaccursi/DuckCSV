/**
 * Integration tests: DuckDB database files. Opened (in their editor, or added
 * to a workspace), every table is listed and can be queried; the one shown is
 * read from the file, page by page, not copied in memory. The file is never
 * written, and let go when the tab closes.
 *
 * Real CsvWorkspacePanel (fake webview) + real DuckDB worker.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { makeDuckDbFile } from '../helpers/duckdbFile';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { CsvWorkspacePanel } from '../../src/panels/CsvWorkspacePanel';
import { DATABASE_EDITOR, DatabaseEditorProvider } from '../../src/panels/DatabaseEditorProvider';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const extUri = vscode.Uri.file('/fake-extension');
const SHOP = [
  `CREATE TABLE orders AS SELECT i AS id, 'customer ' || (i * 7 % 1000) AS customer, CAST(i / 4 AS DECIMAL(10,2)) AS total FROM range(5000) r(i)`,
  // Gaps in DuckDB's row ids
  'DELETE FROM orders WHERE id % 10 = 3',
  'CREATE SCHEMA hr',
  `CREATE TABLE hr.people AS SELECT * FROM (VALUES (1, 'Ann', {'city': 'Rome', 'tags': ['a', 'b']}), (2, 'Bob', NULL)) p(id, name, info)`,
  'CREATE VIEW big AS SELECT * FROM orders WHERE total > 1200',
  `CREATE VIEW broken AS SELECT error('no such luck') AS x`,
];

describe('DuckDB database files', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let shop: string;

  beforeEach(async () => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-db-'));
    shop = join(tmp, 'shop.duckdb');
    await makeDuckDbFile(shop, SHOP);
    vi.spyOn(vscode.window as any, 'showWarningMessage').mockImplementation(async () => undefined);
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  const services = () => ({ engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any);

  /** As VS Code opens a database: in the panel it made as the file's editor. */
  async function open(path = shop): Promise<FakeWebviewPanel> {
    const panel = new FakeWebviewPanel(DATABASE_EDITOR, 'db');
    created.push(panel);
    const provider = new DatabaseEditorProvider(extUri, services());
    provider.resolveCustomEditor(provider.openCustomDocument(vscode.Uri.file(path) as any), panel as any);
    await panel.send({ type: 'ready' });
    return panel;
  }
  const tables = (p: FakeWebviewPanel) => p.last('tableList').tables.map((t: any) => `${t.name}:${t.rows === 'unknown' ? '?' : t.rowCount}${t.rows === 'estimated' ? '~' : ''}`);
  const page = (p: FakeWebviewPanel) => p.last('dataPage').data;

  it('every table and view listed, the first one shown', async () => {
    const p = await open();
    expect(p.last('error')).toBeUndefined();
    expect(tables(p)).toEqual(['orders:4500', 'big:?', 'broken:?', 'hr_people:2~']);
    expect(p.last('tableList').activeTable).toBe('orders');
    expect(page(p)).toMatchObject({ headers: ['id', 'customer', 'total'], totalRows: 4500, tableName: 'orders' });
    expect(page(p).rows.slice(2, 4)).toEqual([['2', 'customer 14', '0.50'], ['4', 'customer 28', '1.00']]);
    expect(created).toHaveLength(1); // in the editor's own panel
  });

  it('the pages far down, sorted, filtered and searched, with whole values and statistics', async () => {
    const p = await open();
    expect((await p.fetchPage(4400, 100))!.rows.at(-1)![0]).toBe('4999');
    await p.send({ type: 'sort', columnIndex: 0, direction: 'desc' });
    expect((await p.fetchPage(2000, 3))!.rows.map(r => r[0])).toEqual(['2777', '2776', '2775']);
    await p.send({ type: 'search', term: 'customer 14' });
    const found = (await p.fetchPage(0, 100))!;
    expect(found.rows.every(r => r[1].startsWith('customer 14'))).toBe(true);
    await p.send({ type: 'cellValue', rowid: found.rowids[0], columnIndex: 0 });
    expect(p.last('cellValue').data.text).toBe(found.rows[0][0]);
    await p.send({ type: 'selectionStats', columns: [0], startRow: 0, endRow: 1 });
    expect(p.last('selectionStatsResult').data.max).toBe(Number(found.rows[0][0]));
    await p.send({ type: 'search', term: '' });
    await p.send({ type: 'setFilters', filters: { 2: ['1.00', '2.00'] } });
    expect((await p.fetchPage(0, 10))!.rows.map(r => r[0])).toEqual(['8', '4']);
    await p.send({ type: 'getColumnValues', columnIndex: 1 });
    expect(p.last('columnValues').data.values).toEqual(['customer 28', 'customer 56']);
  });

  it('read from the file: no copy of the table in memory', async () => {
    await open();
    const copies = await engine.query(`SELECT table_name FROM duckdb_tables() WHERE database_name = current_database()`);
    expect(copies.rows).toEqual([]);
  });

  it('a table of another schema, with nested values; then a view', async () => {
    const p = await open();
    await p.send({ type: 'switchTable', tableName: 'hr_people' });
    expect(page(p).rows.map((r: string[]) => r[1])).toEqual(['Ann', 'Bob']);
    expect(JSON.parse(page(p).nested[2][0])).toEqual({ city: 'Rome', tags: ['a', 'b'] });
    expect(tables(p)).toContain('hr_people:2');
    await p.send({ type: 'switchTable', tableName: 'big' });
    expect(page(p)).toMatchObject({ tableName: 'big', totalRows: 179 });
    await p.send({ type: 'sort', columnIndex: 0, direction: 'desc' });
    expect((await p.fetchPage(0, 1))!.rows[0][0]).toBe('4999');
  });

  it('a view that fails: says why, the table shown stays', async () => {
    const p = await open();
    await p.send({ type: 'switchTable', tableName: 'broken' });
    expect(p.last('error').message).toMatch(/no such luck/);
    expect(p.last('tableList').activeTable).toBe('orders');
    expect(page(p).tableName).toBe('orders');
  });

  it('queries join its tables, opened or not; our row ids are not shown', async () => {
    const p = await open();
    await p.send({ type: 'executeQuery', sql: 'SELECT p.*, o.total FROM hr_people p JOIN orders o USING (id) ORDER BY id', mode: 'inline' });
    expect(p.last('queryError')).toBeUndefined();
    expect(page(p).headers).toEqual(['id', 'name', 'info', 'total']);
    expect(page(p).rows.map((r: string[]) => r[3])).toEqual(['0.25', '0.50']);
    await p.send({ type: 'executeQuery', sql: 'SELECT * FROM orders LIMIT 1', mode: 'inline' });
    expect(page(p).headers).toEqual(['id', 'customer', 'total']);
  });

  it('a CSV file with the name of a table: both, under different names, with their own columns', async () => {
    const p = await open();
    const csv = join(tmp, 'orders.csv');
    writeFileSync(csv, 'code,qty\nx,1\n');
    await p.send({ type: 'addTable', filePath: csv });
    expect(p.last('error')).toBeUndefined();
    const added = p.last('tableList').tables.at(-1);
    expect(added).toMatchObject({ name: 'orders_2', headers: ['code', 'qty'], rowCount: 1 });
  });

  it('Stop (the engine restarts): opened again, on the same table', async () => {
    const p = await open();
    await p.send({ type: 'switchTable', tableName: 'hr_people' });
    p.clearMessages();
    await p.send({ type: 'cancelQuery' });
    await vi.waitFor(() => expect(p.last('dataPage')).toBeDefined(), { timeout: 30_000 });
    expect(page(p)).toMatchObject({ tableName: 'hr_people', totalRows: 2 });
    expect(tables(p)[0]).toBe('orders:4500');
  });

  it('changed by another program: read again when the tab is shown', async () => {
    const p = await open();
    const other = join(tmp, 'other.duckdb');
    await makeDuckDbFile(other, [`CREATE TABLE orders AS SELECT 7 AS id, 'new' AS customer`, 'CREATE TABLE extra AS SELECT 1 AS x']);
    rmSync(shop);
    copyFileSync(other, shop);
    const later = new Date(Date.now() + 60_000);
    utimesSync(shop, later, later);
    await p.setVisible(true);
    expect(tables(p)).toEqual(['extra:1~', 'orders:1']);
    expect(page(p)).toMatchObject({ tableName: 'orders', headers: ['id', 'customer'], rows: [['7', 'new']] });
  });

  it('the file is never written, and let go when the tab closes', async () => {
    const before = readFileSync(shop);
    const p = await open();
    await p.send({ type: 'executeQuery', sql: 'DROP TABLE orders', mode: 'inline' });
    expect(p.last('queryError')).toBeDefined();
    p.dispose();
    await flush(engine);
    await vi.waitFor(async () => {
      const attached = await engine.query(`SELECT count(*) FROM duckdb_databases() WHERE database_name LIKE '\\_\\_duckcsv%' ESCAPE '\\'`);
      expect(attached.rows[0][0]).toBe('0');
    });
    expect(readFileSync(shop).equals(before)).toBe(true);
    await makeDuckDbFile(shop, ['CREATE TABLE later AS SELECT 1']); // writable again by others
  });

  it('a .db that is something else: an error that says so', async () => {
    const thumbs = join(tmp, 'Thumbs.db');
    writeFileSync(thumbs, 'not a database at all');
    const p = await open(thumbs);
    expect(p.last('error').message).toBe('"Thumbs.db" is not a DuckDB or SQLite database.');
  });

  it('the manifest makes DuckCSV the editor of database files', () => {
    const { contributes } = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf8'));
    const editor = contributes.customEditors.find((e: any) => e.viewType === DATABASE_EDITOR);
    expect(editor.selector.map((s: any) => s.filenamePattern)).toEqual(['*.duckdb', '*.ddb', '*.db', '*.sqlite', '*.sqlite3']);
    expect(CsvWorkspacePanel.showInEditor).toBeTypeOf('function');
  });
});
