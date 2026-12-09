/**
 * Integration tests: row identity across inserts, deletes, undo and redo.
 *
 * Rows must keep a stable identity: inserting a row above/below, deleting,
 * undoing and redoing must always act on the row the user meant, keep the
 * displayed order, and save exactly what is displayed.
 *
 * Also checks that the internal bookkeeping columns are never visible
 * (headers, Save as CSV/Parquet, SELECT * in inline / side queries), that row
 * counts stay right, and that selection statistics cover the displayed rows.
 *
 * Driven end-to-end: real CsvPreviewPanel / CsvWorkspacePanel / QueryResultPanel
 * (fake webviews) + real DuckDB worker, checked through the real Save.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { TableExporter } from '../../src/services/TableExporter';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';
import { CsvWorkspacePanel } from '../../src/panels/CsvWorkspacePanel';
import { QueryResultPanel } from '../../src/panels/QueryResultPanel';
import { sqlPath } from '../helpers/sqlPath';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const extUri = vscode.Uri.file('/fake-extension');

const HEADER = ['id', 'name', 'amount'];
const ROWS = [
  ['1', 'Alice', '10'],
  ['2', 'Bob', '20'],
  ['3', 'Carol', '30'],
  ['4', 'Dan', '40'],
  ['5', 'Eve', '50'],
];
const EMPTY = ['', '', ''];
const toCsv = (rows: string[][]) => [HEADER, ...rows].map(r => r.join(',')).join('\n') + '\n';
const parseCsv = (text: string) => text.trimEnd().split('\n').map(l => l.split(','));

describe('Row identity', () => {
  let engine: DuckDbEngine;
  let services: any;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let path: string;
  let p: FakeWebviewPanel;

  async function openPreview(file: string): Promise<FakeWebviewPanel> {
    CsvPreviewPanel.createOrShow(extUri, services, vscode.Uri.file(file) as any, 1 as any);
    const panel = created[created.length - 1];
    await panel.send({ type: 'ready' });
    expect(panel.last('error')).toBeUndefined();
    return panel;
  }

  beforeEach(async () => {
    engine = createRealEngine();
    services = { engine, queryHistory: new QueryHistoryService(fakeMemento()) };
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-rowid-'));
    path = join(tmp, 'people.csv');
    writeFileSync(path, toCsv(ROWS));
    p = await openPreview(path);
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  // ─── Helpers ─────────────────────────────────────────────────────────────

  async function view(panel = p) {
    const page = (await panel.fetchPage(0, 500))!;
    return { rows: page.rows, rowids: page.rowids };
  }

  /** rowid (as sent to the webview) of the displayed row at `index`. */
  async function rowidAt(index: number, panel = p): Promise<number> {
    return (await view(panel)).rowids[index];
  }

  async function send(msg: any, panel = p) {
    await panel.send(msg);
    expect(panel.last('error'), JSON.stringify(panel.last('error'))).toBeUndefined();
  }

  const insertAt = async (index: number, position: 'above' | 'below') =>
    send({ type: 'addRowAt', rowid: await rowidAt(index), position });
  const editAt = async (index: number, column: number, value: string) =>
    send({ type: 'editCell', rowid: await rowidAt(index), columnIndex: column, value });
  const deleteAt = async (index: number) => send({ type: 'deleteRow', rowid: await rowidAt(index) });
  const undo = () => send({ type: 'undo' });
  const redo = () => send({ type: 'redo' });

  async function saveAndRead(): Promise<string[][]> {
    await send({ type: 'save' });
    return parseCsv(readFileSync(path, 'utf8')).map(r => (r.length === 1 && r[0] === '' ? EMPTY : r));
  }

  /** Invariant: the saved file and the displayed rows both equal `expected`. */
  async function expectContent(expected: string[][]) {
    expect((await view()).rows).toEqual(expected);
    expect(await saveAndRead()).toEqual([HEADER, ...expected]);
  }

  // ─── Insert above / below ────────────────────────────────────────────────

  describe('insert row above / below', () => {
    it('above a middle row', async () => {
      await insertAt(2, 'above');
      await expectContent([ROWS[0], ROWS[1], EMPTY, ROWS[2], ROWS[3], ROWS[4]]);
    });

    it('below the last row', async () => {
      await insertAt(4, 'below');
      await expectContent([...ROWS, EMPTY]);
    });

    it('above the first row', async () => {
      await insertAt(0, 'above');
      await expectContent([EMPTY, ...ROWS]);
    });

    it('editing the inserted row writes into it', async () => {
      await insertAt(1, 'below');
      await editAt(2, 1, 'Zed');
      await expectContent([ROWS[0], ROWS[1], ['', 'Zed', ''], ROWS[2], ROWS[3], ROWS[4]]);
    });

    it('an edit sent right after the insert (no waiting) is applied to the right row', async () => {
      const target = await rowidAt(3); // Dan
      const insert = p.send({ type: 'addRowAt', rowid: await rowidAt(0), position: 'below' });
      const edit = p.send({ type: 'editCell', rowid: target, columnIndex: 1, value: 'Daniel' });
      await Promise.all([insert, edit]);
      expect(p.last('error')).toBeUndefined();

      await expectContent([ROWS[0], EMPTY, ROWS[1], ROWS[2], ['4', 'Daniel', '40'], ROWS[4]]);
    });

    it('undo of an earlier edit after an insert restores the right cell', async () => {
      await editAt(3, 1, 'Daniel');   // Dan → Daniel
      await insertAt(0, 'above');     // used to renumber every row
      await undo();                   // removes the inserted row
      await expectContent([ROWS[0], ROWS[1], ROWS[2], ['4', 'Daniel', '40'], ROWS[4]]);
      await undo();                   // must restore Dan, not another row
      await expectContent(ROWS);

      await redo(); await redo();
      await expectContent([EMPTY, ROWS[0], ROWS[1], ROWS[2], ['4', 'Daniel', '40'], ROWS[4]]);
    });

    it('insert can be undone and redone', async () => {
      await insertAt(2, 'above');
      await undo();
      await expectContent(ROWS);
      await redo();
      await expectContent([ROWS[0], ROWS[1], EMPTY, ROWS[2], ROWS[3], ROWS[4]]);
    });

    it('many inserts at the same spot keep the order', async () => {
      // Each insert goes right above "Carol": positions get closer and closer
      for (let i = 0; i < 60; i++) {
        const rows = (await view()).rows;
        const carol = rows.findIndex(r => r[1] === 'Carol');
        await insertAt(carol, 'above');
        await editAt(carol, 1, `n${i}`);
      }
      const names = (await view()).rows.map(r => r[1]);
      expect(names.slice(0, 2)).toEqual(['Alice', 'Bob']);
      expect(names.slice(2, 62)).toEqual(Array.from({ length: 60 }, (_, i) => `n${i}`));
      expect(names.slice(62)).toEqual(['Carol', 'Dan', 'Eve']);
      expect((await saveAndRead()).slice(1).map(r => r[1])).toEqual(names);
    });
  });

  // ─── Insert at a position needs the file order ───────────────────────────

  describe('insert at a position needs the file order', () => {
    // Under a sort the new row would be placed by the sort, under a filter or
    // a search it would be hidden: inserting above/below is refused there
    for (const [label, msg] of [
      ['a sort', { type: 'sort', columnIndex: 1, direction: 'desc' }],
      ['a filter', { type: 'setFilters', filters: { 1: ['Alice', 'Bob'] } }],
      ['a search', { type: 'search', term: 'o' }],
    ] as const) {
      it(`is refused with ${label}, and nothing changes`, async () => {
        await send(msg);
        const target = await rowidAt(0);
        p.clearMessages();

        await p.send({ type: 'addRowAt', rowid: target, position: 'above' });

        expect(p.last('error')?.message).toMatch(/sort, filters and search/);
        expect(p.last('rowMutation')).toBeUndefined();
        p.clearMessages();
        await send({ type: 'sort', columnIndex: 0, direction: 'none' });
        await send({ type: 'setFilters', filters: {} });
        await send({ type: 'search', term: '' });
        await expectContent(ROWS);
      });
    }

    it('works again once the view is back to the file order', async () => {
      await send({ type: 'sort', columnIndex: 1, direction: 'desc' });
      await send({ type: 'sort', columnIndex: 1, direction: 'none' });
      await insertAt(1, 'above');
      await expectContent([ROWS[0], EMPTY, ROWS[1], ROWS[2], ROWS[3], ROWS[4]]);
    });

    it('a row deleted under a search every row matches: the rows are counted with it, and the grid is told it stays', async () => {
      await send({ type: 'search', term: '0' });
      await send({ type: 'deleteRow', rowid: p.last('dataPage').data.rowids[0] });
      expect(p.last('rowMutation').data).toEqual({ totalRows: 4, filteredRows: 4, filters: {}, searchTerm: '0' });
    });

    it('appending at the end is still allowed with a filter (the filter is cleared)', async () => {
      await send({ type: 'setFilters', filters: { 1: ['Alice'] } });
      await send({ type: 'addRow' });
      expect(p.last('rowMutation').data).toEqual({ totalRows: 6, filteredRows: 6, filters: {}, searchTerm: '' });
      await expectContent([...ROWS, EMPTY]);
    });
  });

  // ─── Delete ──────────────────────────────────────────────────────────────

  describe('delete', () => {
    it('undo puts the row back in its original position', async () => {
      await deleteAt(2);
      await undo();
      await expectContent(ROWS);
    });

    it('delete → undo → redo deletes the same row again', async () => {
      await deleteAt(2);
      await undo();
      await redo();
      await expectContent([ROWS[0], ROWS[1], ROWS[3], ROWS[4]]);
    });

    it('edits made after undoing a delete target the restored row', async () => {
      await deleteAt(2);
      await undo();
      await editAt(2, 1, 'Caroline');
      await expectContent([ROWS[0], ROWS[1], ['3', 'Caroline', '30'], ROWS[3], ROWS[4]]);
    });

    it('deleting several rows can be undone', async () => {
      await send({ type: 'deleteRows', rowids: [await rowidAt(1), await rowidAt(3)] });
      await expectContent([ROWS[0], ROWS[2], ROWS[4]]);
      await undo();
      await expectContent(ROWS);
    });

    it('NULL and empty values survive delete + undo', async () => {
      await editAt(1, 2, '');          // amount → NULL (numeric column)
      await deleteAt(1);
      await undo();
      await expectContent([ROWS[0], ['2', 'Bob', ''], ROWS[2], ROWS[3], ROWS[4]]);
    });
  });

  // ─── Mixed chains ────────────────────────────────────────────────────────

  describe('undo / redo chains', () => {
    it('insert, edit, delete, then undo everything and redo everything', async () => {
      await insertAt(1, 'above');         // [A, _, B, C, D, E]
      await editAt(1, 1, 'New');          // [A, New, B, C, D, E]
      await deleteAt(3);                  // [A, New, B, D, E]
      const after = [ROWS[0], ['', 'New', ''], ROWS[1], ROWS[3], ROWS[4]];
      await expectContent(after);

      await undo(); await undo(); await undo();
      await expectContent(ROWS);

      await redo(); await redo(); await redo();
      await expectContent(after);
    });

    it('delete, undo and redo work the same while a sort is active', async () => {
      await send({ type: 'sort', columnIndex: 2, direction: 'desc' }); // E, D, C, B, A
      await deleteAt(1);                  // Dan, as shown under the sort
      await undo();
      await redo();
      await undo();
      await send({ type: 'sort', columnIndex: 0, direction: 'none' });
      await expectContent(ROWS);
    });
  });

  // ─── Row counts ──────────────────────────────────────────────────────────

  describe('row counts', () => {
    const counts = () => {
      const m = p.last('rowMutation') ?? p.last('dataPage');
      return { total: m.data.totalRows, filtered: m.data.filteredRows };
    };

    it('stay right after insert, delete, undo and redo', async () => {
      await insertAt(0, 'below');
      expect(counts()).toEqual({ total: 6, filtered: 6 });
      await deleteAt(0);
      expect(counts()).toEqual({ total: 5, filtered: 5 });
      p.clearMessages(); await undo();
      expect(counts()).toEqual({ total: 6, filtered: 6 });
      p.clearMessages(); await undo();
      expect(counts()).toEqual({ total: 5, filtered: 5 });
      p.clearMessages(); await redo();
      expect(counts()).toEqual({ total: 6, filtered: 6 });
    });

    it('a page refresh after mutations reports the real counts', async () => {
      await insertAt(0, 'below');
      await insertAt(0, 'below');
      await deleteAt(4);
      p.clearMessages();
      await send({ type: 'save' }); // sends a fresh dataPage
      expect(p.last('dataPage').data.totalRows).toBe(6);
      expect(p.last('dataPage').data.filteredRows).toBe(6);
    });

    it('filtered count is real when a filter is active', async () => {
      await send({ type: 'setFilters', filters: { 1: ['Bob', 'Carol'] } });
      await deleteAt(0); // Bob
      expect(counts()).toEqual({ total: 4, filtered: 1 });
    });
  });

  // ─── Internal columns never visible ──────────────────────────────────────

  describe('internal columns are never visible', () => {
    const isInternal = (h: string) => h.startsWith('__');

    it('in the grid headers', async () => {
      expect(p.last('dataPage').data.headers).toEqual(HEADER);
      await insertAt(0, 'above');
      expect((await view()).rows.every(r => r.length === HEADER.length)).toBe(true);
    });

    it('in a Parquet export, which also keeps the displayed order', async () => {
      await insertAt(1, 'above');
      const panel = (CsvPreviewPanel as any).panels.get(vscode.Uri.file(path).toString());
      const out = join(tmp, 'out.parquet');
      const leftovers = () => [
        ...readdirSync(tmpdir()).filter(f => f.startsWith('duckcsv-export-')),
        // (DuckDB's own temporary files go to /tmp on POSIX)
        ...(process.platform === 'win32' ? [] : readdirSync('/tmp').filter(f => f.includes('__export_'))),
      ];
      const before = leftovers();
      await new TableExporter(engine, panel.tableManager).exportAuto(panel.tableName, out);
      // The export must not leave temporary files behind
      expect(leftovers().filter(f => !before.includes(f))).toEqual([]);

      const cols = await engine.query(`SELECT column_name FROM (DESCRIBE SELECT * FROM read_parquet('${sqlPath(out)}'))`);
      expect(cols.rows.map(r => r[0])).toEqual(HEADER);
      const data = await engine.query(`SELECT CAST(name AS VARCHAR) FROM read_parquet('${sqlPath(out)}')`);
      expect(data.rows.map(r => r[0])).toEqual(['Alice', '', 'Bob', 'Carol', 'Dan', 'Eve']);
    });

    it('a failing Parquet export reports the error and leaves no temporary files', async () => {
      const leftovers = () => readdirSync(tmpdir()).filter(f => f.startsWith('duckcsv-export-'));
      const before = leftovers();
      await expect(engine.exportParquet('SELECT * FROM no_such_table')).rejects.toThrow(/no_such_table/);
      expect(leftovers().filter(f => !before.includes(f))).toEqual([]);
      // The engine keeps working
      expect((await engine.query('SELECT 1')).rows).toEqual([['1']]);
    });

    it('in an inline SELECT *', async () => {
      await send({ type: 'executeQuery', sql: `SELECT * FROM "${p.last('dataPage').data.tableName}"`, mode: 'inline' });
      expect(p.last('queryError')).toBeUndefined();
      expect(p.last('dataPage').data.headers).toEqual(HEADER);
      expect((await view()).rows).toEqual(ROWS);
    });

    it('in a side-panel SELECT *', async () => {
      await QueryResultPanel.open(extUri as any, engine, `SELECT * FROM "${p.last('dataPage').data.tableName}"`);
      const qr = created[created.length - 1];
      await qr.send({ type: 'ready' });
      expect(qr.last('dataPage').data.headers).toEqual(HEADER);
      expect((await view(qr)).rows).toEqual(ROWS);
    });

    it('in a workspace SELECT * over a JOIN of two tables', async () => {
      const other = join(tmp, 'tags.csv');
      writeFileSync(other, 'id,tag\n1,vip\n3,new\n');
      CsvWorkspacePanel.createOrShow(extUri, services, vscode.Uri.file(path) as any);
      const ws = created[created.length - 1];
      await ws.send({ type: 'ready' });
      await ws.send({ type: 'addTable', filePath: other });
      const [a, b] = ws.last('tableList').tables.map((t: any) => t.name);

      await ws.send({ type: 'executeQuery', sql: `SELECT * FROM "${a}" JOIN "${b}" USING (id) ORDER BY id`, mode: 'inline' });

      expect(ws.last('queryError')).toBeUndefined();
      expect(ws.last('dataPage').data.headers.filter(isInternal)).toEqual([]);
      expect((await view(ws)).rows).toEqual([['1', 'Alice', '10', 'vip'], ['3', 'Carol', '30', 'new']]);
    });

    it('in the table list and column values of the workspace', async () => {
      CsvWorkspacePanel.createOrShow(extUri, services, vscode.Uri.file(path) as any);
      const ws = created[created.length - 1];
      await ws.send({ type: 'ready' });
      expect(ws.last('tableList').tables[0].headers).toEqual(HEADER);
    });

    it('a CSV with a column named exactly like an internal one gets a clear error', async () => {
      const bad = join(tmp, 'exact.csv');
      writeFileSync(bad, 'id,__duckcsv_row_id\n1,x\n');
      CsvPreviewPanel.createOrShow(extUri, services, vscode.Uri.file(bad) as any, 1 as any);
      const panel = created[created.length - 1];
      await panel.send({ type: 'ready' });
      expect(panel.last('error')?.message).toMatch(/reserved by DuckCSV/);
    });

    it('if the read order check ever failed, ids are reassigned from the physical order', async () => {
      const file = join(tmp, 'fallback.csv');
      writeFileSync(file, toCsv(ROWS));
      const original = engine.query.bind(engine);
      const spy = vi.spyOn(engine, 'query').mockImplementation(async (sql: string) => {
        // Pretend the ids assigned while reading were not in the file order
        if (/count\(\*\) FILTER \(WHERE "__duckcsv_row_id" <> rowid\)/.test(sql)) { return { columns: [], columnTypes: [], rows: [['3']], numRows: 1 }; }
        return original(sql);
      });
      const other = await openPreview(file);
      expect(spy.mock.calls.some(c => /^UPDATE .* SET "__duckcsv_row_id" = rowid/.test(String(c[0])))).toBe(true);
      spy.mockRestore();
      expect((await view(other)).rows).toEqual(ROWS);
      const ids = await engine.query(`SELECT count(*) FILTER (WHERE "__duckcsv_row_id" <> rowid OR "__duckcsv_row_pos" <> rowid) FROM "${other.last('dataPage').data.tableName}"`);
      expect(ids.rows).toEqual([['0']]);
    });

    it('a CSV that already uses the reserved prefix gets a clear error', async () => {
      const bad = join(tmp, 'reserved.csv');
      writeFileSync(bad, 'id,__duckcsv_mine\n1,x\n');
      CsvPreviewPanel.createOrShow(extUri, services, vscode.Uri.file(bad) as any, 1 as any);
      const panel = created[created.length - 1];
      await panel.send({ type: 'ready' });
      expect(panel.last('error')?.message).toMatch(/__duckcsv_/);
    });
  });

  // ─── Selection statistics ────────────────────────────────────────────────

  describe('selection statistics match the displayed rows', () => {
    async function statsFor(start: number, end: number) {
      p.clearMessages();
      await send({ type: 'selectionStats', columns: [2], startRow: start, endRow: end });
      return p.last('selectionStatsResult').data;
    }

    async function expectStatsMatchDisplay(start: number, end: number) {
      const values = (await view()).rows.slice(start, end + 1).map(r => r[2]).filter(v => v !== '').map(Number);
      const stats = await statsFor(start, end);
      expect(stats.sum).toBe(values.reduce((a, b) => a + b, 0));
      expect(stats.min).toBe(Math.min(...values));
      expect(stats.max).toBe(Math.max(...values));
    }

    it('with a sort on a column full of equal values', async () => {
      const many = Array.from({ length: 200 }, (_, i) => [String(i), ['x', 'y'][i % 2], String(i * 3)]);
      writeFileSync(path, toCsv(many));
      const future = new Date(Date.now() + 60_000);
      (await import('fs')).utimesSync(path, future, future);
      await p.setVisible(true); // reload the changed file
      await send({ type: 'sort', columnIndex: 1, direction: 'asc' });
      await expectStatsMatchDisplay(10, 120);
      await expectStatsMatchDisplay(95, 105); // across the x/y boundary
    });

    it('with a filter', async () => {
      await send({ type: 'setFilters', filters: { 1: ['Bob', 'Dan', 'Eve'] } });
      await expectStatsMatchDisplay(0, 1);
      await expectStatsMatchDisplay(1, 2);
    });

    it('after inserting rows above and below', async () => {
      await insertAt(1, 'above');
      await editAt(1, 2, '1000');
      await insertAt(4, 'below');
      await editAt(5, 2, '7');
      await expectStatsMatchDisplay(0, 3);
      await expectStatsMatchDisplay(3, 6);
    });
  });
});
