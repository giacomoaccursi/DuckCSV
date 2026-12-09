/**
 * Integration tests: which cells of an inline query result can be edited, and
 * that edits land exactly on the right file cell.
 *
 *  - per query shape: displayed rows == the original query's rows, and the
 *    editable columns are exactly the expected ones
 *  - positive edits: one file cell changes (the right one), undo/redo, display
 *  - each protection layer in isolation (faulty plan → layer 1c / layer 2,
 *    file changed after the query → layer 3, backend rejects forbidden edits)
 *
 * Real CsvPreviewPanel (fake webview) + real DuckDB worker, checked via Save.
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
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';
import { CsvWorkspacePanel } from '../../src/panels/CsvWorkspacePanel';
import { TableManager } from '../../src/services/TableManager';
import { InlineQueryManager } from '../../src/services/InlineQueryManager';
import { planEditableQuery, verifyEditablePlan } from '../../src/services/QueryEditability';
import { statementText } from '../../src/shared/sqlStatements';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const extUri = vscode.Uri.file('/fake-extension');

const HEADER = ['id', 'name', 'city', 'amount'];
// Duplicated values and NULLs on purpose
const ROWS = [
  ['1', 'Alice', 'Rome', '10.5'],
  ['2', 'Bob', 'Milan', '20.0'],
  ['3', 'Carol', '', '30.0'],
  ['4', 'Bob', 'Milan', ''],
  ['5', 'Eve', 'Naples', '50.0'],
];
const ORIGINAL = [HEADER, ...ROWS];
const toCsv = (grid: string[][]) => grid.map(r => r.join(',')).join('\n') + '\n';
const parseCsv = (text: string) => text.trimEnd().split('\n').map(l => l.split(','));

type Source = string | null; // source column of each result column (null = not editable)

interface Case { label: string; sql: string; sources: Source[] | 'read-only'; ordered?: boolean }

/** Expected editability, per query shape. `people` is the panel's table. */
const EDITABLE: Case[] = [
  { label: 'SELECT *', sql: 'SELECT * FROM people', sources: ['id', 'name', 'city', 'amount'] },
  { label: 'FROM-only', sql: 'FROM people', sources: ['id', 'name', 'city', 'amount'] },
  { label: 'projection in another order + WHERE', sql: 'SELECT city, name FROM people WHERE amount > 15', sources: ['city', 'name'] },
  { label: 'aliases', sql: 'SELECT name AS nome, city AS citta FROM people', sources: ['name', 'city'] },
  { label: 'table alias + qualified columns', sql: 'SELECT p.name, p.city FROM people p', sources: ['name', 'city'] },
  { label: 'different case', sql: 'SELECT NAME, City FROM people', sources: ['name', 'city'] },
  { label: '* EXCLUDE', sql: 'SELECT * EXCLUDE (id) FROM people', sources: ['name', 'city', 'amount'] },
  { label: '* RENAME', sql: 'SELECT * RENAME (name AS who) FROM people', sources: ['id', 'name', 'city', 'amount'] },
  { label: '* REPLACE (replaced column read-only)', sql: 'SELECT * REPLACE (upper(name) AS name) FROM people', sources: ['id', null, 'city', 'amount'] },
  { label: '* plus a computed column', sql: 'SELECT *, amount * 2 AS twice FROM people', sources: ['id', 'name', 'city', 'amount', null] },
  { label: 'computed column first', sql: 'SELECT upper(name) AS shout, name FROM people', sources: [null, 'name'] },
  { label: 'alias shadowing a column name', sql: 'SELECT name AS city, city FROM people', sources: ['name', null] },
  { label: 'same column twice', sql: 'SELECT name, name FROM people', sources: ['name', 'name'] },
  { label: 'leading comment', sql: '-- only the names\nSELECT name FROM people', sources: ['name'] },
  { label: 'parenthesized', sql: '(SELECT name FROM people ORDER BY id)', sources: ['name'], ordered: true },
  { label: 'FROM-first SELECT', sql: 'FROM people SELECT name, amount', sources: ['name', 'amount'] },
  { label: 'schema-qualified table', sql: 'SELECT name FROM main.people', sources: ['name'] },
  { label: 'ORDER BY position', sql: 'SELECT name, id FROM people ORDER BY 1 DESC, 2', sources: ['name', 'id'], ordered: true },
  { label: 'ORDER BY + LIMIT', sql: 'SELECT name FROM people ORDER BY id LIMIT 2', sources: ['name'], ordered: true },
  { label: 'window column', sql: 'SELECT name, row_number() OVER (ORDER BY id) AS rn FROM people', sources: ['name', null] },
  { label: 'QUALIFY', sql: 'SELECT name FROM people QUALIFY row_number() OVER (ORDER BY id) <= 2', sources: ['name'] },
  { label: 'trailing semicolon', sql: 'SELECT name FROM people;', sources: ['name'] },
  { label: 'trailing comment', sql: 'SELECT name FROM people -- all of them', sources: ['name'] },
  { label: 'last line commented out', sql: 'SELECT name, city FROM people\n-- WHERE amount > 15\n', sources: ['name', 'city'] },
  { label: 'semicolon, then a comment', sql: 'SELECT name FROM people; -- done', sources: ['name'] },
  { label: 'a file row repeated (unnest)', sql: 'SELECT unnest([1, 2]) AS k, name FROM people', sources: [null, 'name'] },
];

const READ_ONLY: Case[] = [
  { label: 'DISTINCT', sql: 'SELECT DISTINCT city FROM people', sources: 'read-only' },
  { label: 'DISTINCT ON', sql: 'SELECT DISTINCT ON (city) city, name FROM people ORDER BY city, id', sources: 'read-only' },
  { label: 'GROUP BY', sql: 'SELECT city, count(*) AS n FROM people GROUP BY city', sources: 'read-only' },
  { label: 'GROUP BY ALL', sql: 'SELECT city FROM people GROUP BY ALL', sources: 'read-only' },
  { label: 'aggregate without GROUP BY', sql: 'SELECT count(*) AS n FROM people', sources: 'read-only' },
  { label: 'sum', sql: 'SELECT sum(amount) AS s FROM people', sources: 'read-only' },
  { label: 'CTE', sql: 'WITH x AS (SELECT * FROM people) SELECT name FROM x', sources: 'read-only' },
  { label: 'subquery in FROM', sql: 'SELECT name FROM (SELECT * FROM people)', sources: 'read-only' },
  { label: 'self JOIN', sql: 'SELECT a.name FROM people a JOIN people b USING (id)', sources: 'read-only' },
  { label: 'UNION ALL', sql: 'SELECT name FROM people UNION ALL SELECT name FROM people', sources: 'read-only' },
  { label: 'column aliases on the table', sql: 'SELECT * FROM people AS p(a, b, c, d)', sources: 'read-only' },
  { label: 'COLUMNS(...)', sql: "SELECT COLUMNS('n.*') FROM people", sources: 'read-only' },
  { label: 'no table', sql: 'SELECT 1 AS one', sources: 'read-only' },
  { label: 'only computed columns', sql: 'SELECT upper(name) AS u FROM people', sources: 'read-only' },
  { label: 'PIVOT (not serializable)', sql: 'PIVOT people ON city USING count(*)', sources: 'read-only' },
];

describe('Inline query editability', () => {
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
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-editability-'));
    path = join(tmp, 'people.csv');
    writeFileSync(path, toCsv(ORIGINAL));
    p = await openPreview(path);
    expect(p.last('dataPage').data.tableName).toBe('people');
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  // ─── Helpers ─────────────────────────────────────────────────────────────

  async function runInline(sql: string, panel = p) {
    panel.clearMessages();
    await panel.send({ type: 'executeQuery', sql, mode: 'inline' });
    expect(panel.last('queryError'), JSON.stringify(panel.last('queryError'))).toBeUndefined();
    expect(panel.last('error'), JSON.stringify(panel.last('error'))).toBeUndefined();
    const data = panel.last('dataPage').data;
    expect(data.isQueryResult).toBe(true);
    const page = (await panel.fetchPage(0, 500))!;
    return { headers: data.headers as string[], editable: data.editableColumns as boolean[], rows: page.rows, rowids: page.rowids };
  }

  /** The original query, run directly (what the user asked for), formatted like the grid. */
  async function direct(sql: string): Promise<string[][]> {
    const r = await engine.query(`SELECT CAST(COLUMNS(*) AS VARCHAR) FROM (${statementText(sql)})`);
    const internal = r.columns.map(c => c.startsWith('__duckcsv_'));
    return r.rows.map(row => row.filter((_, i) => !internal[i]));
  }

  const sorted = (rows: string[][]) => [...rows].map(r => JSON.stringify(r)).sort();

  async function saveAndRead(): Promise<string[][]> {
    await p.send({ type: 'save' });
    return parseCsv(readFileSync(path, 'utf8'));
  }

  /** Cells of the saved file that differ from ORIGINAL: [rowIndex, columnName, value]. */
  function diff(saved: string[][]): [number, string, string][] {
    const out: [number, string, string][] = [];
    expect(saved[0]).toEqual(HEADER);
    expect(saved.length).toBe(ORIGINAL.length);
    for (let r = 1; r < ORIGINAL.length; r++) {
      for (let c = 0; c < HEADER.length; c++) {
        if ((saved[r][c] ?? '') !== ORIGINAL[r][c]) { out.push([r, HEADER[c], saved[r][c]]); }
      }
    }
    return out;
  }

  const editValue = (column: string) => (column === 'id' || column === 'amount' ? '999' : 'EDITED');

  // ─── Display + editability per query shape ───────────────────────────────

  describe('display and editable columns', () => {
    for (const c of [...EDITABLE, ...READ_ONLY]) {
      it(`${c.sources === 'read-only' ? 'read-only' : 'editable'}: ${c.label}`, async () => {
        const result = await runInline(c.sql);
        const expected = await direct(c.sql);

        // The displayed rows are exactly the original query's rows
        if (c.ordered) { expect(result.rows).toEqual(expected); } else { expect(sorted(result.rows)).toEqual(sorted(expected)); }
        expect(result.headers.some(h => h.startsWith('__'))).toBe(false);

        const expectedEditable = c.sources === 'read-only'
          ? result.headers.map(() => false)
          : c.sources.map(s => s !== null);
        expect(result.editable).toEqual(expectedEditable);
      });
    }
  });

  // ─── Positive edits land on the right file cell ──────────────────────────

  describe('edits change exactly the right file cell', () => {
    for (const c of EDITABLE) {
      it(c.label, async () => {
        const sources = c.sources as Source[];
        const result = await runInline(c.sql);
        const columnIndex = sources.findIndex(s => s !== null);
        const source = sources[columnIndex]!;
        // A row whose displayed values identify a single file row through the "id" or the edited cell
        const rowIndex = 0;
        const shown = result.rows[rowIndex][columnIndex];
        const value = editValue(source);

        await p.send({ type: 'editCell', rowid: result.rowids[rowIndex], columnIndex, value });
        expect(p.last('error'), JSON.stringify(p.last('error'))).toBeUndefined();
        expect(p.last('cellEditRejected')).toBeUndefined();

        // Exactly one cell changed, in the source column, from the shown value
        const changes = diff(await saveAndRead());
        expect(changes.length, JSON.stringify(changes)).toBe(1);
        const [fileRow, column, newValue] = changes[0];
        expect(column).toBe(source);
        expect(Number(newValue)).toBe(Number(value)); // '999' may be saved as '999.0' for DOUBLE
        if (isNaN(Number(value))) { expect(newValue).toBe(value); }
        expect(ORIGINAL[fileRow][HEADER.indexOf(source)]).toBe(shown);
        // ...and it is the file row the result row came from: every other
        // mapped column of the result row matches that file row
        sources.forEach((s, i) => {
          if (s !== null && s !== source) { expect(ORIGINAL[fileRow][HEADER.indexOf(s)]).toBe(result.rows[rowIndex][i]); }
        });

        // The result shows the new value (every column bound to that cell)
        const after = (await p.fetchPage(0, 500))!;
        const at = after.rowids.indexOf(result.rowids[rowIndex]);
        sources.forEach((s, i) => { if (s === source) { expect(Number(after.rows[at][i]) || after.rows[at][i]).toBe(Number(value) || value); } });

        // Undo restores the file exactly
        await p.send({ type: 'undo' });
        expect(diff(await saveAndRead())).toEqual([]);
      });
    }
  });

  // ─── Backend rejects forbidden edits (the webview could be wrong) ────────

  describe('the extension refuses edits that are not allowed', () => {
    it('a computed column', async () => {
      const result = await runInline('SELECT upper(name) AS shout, name FROM people');
      await p.send({ type: 'editCell', rowid: result.rowids[0], columnIndex: 0, value: 'X' });
      expect(p.last('cellEditRejected')?.data).toEqual({ rowid: result.rowids[0], columnIndex: 0, value: result.rows[0][0] });
      expect(p.last('error')?.message).toMatch(/can't be edited/);
      expect(diff(await saveAndRead())).toEqual([]);
    });

    it('a read-only result (GROUP BY)', async () => {
      const result = await runInline('SELECT city, count(*) AS n FROM people GROUP BY city');
      await p.send({ type: 'editCell', rowid: result.rowids[0], columnIndex: 0, value: 'X' });
      expect(p.last('cellEditRejected')).toBeDefined();
      expect(p.last('error')?.message).toMatch(/read-only/);
      expect(diff(await saveAndRead())).toEqual([]);
    });

    it('inserting or deleting rows while a result is shown', async () => {
      const result = await runInline('SELECT * FROM people');
      for (const msg of [
        { type: 'addRow' },
        { type: 'addRowAt', rowid: result.rowids[0], position: 'above' },
        { type: 'deleteRow', rowid: result.rowids[0] },
        { type: 'deleteRows', rowids: [result.rowids[0], result.rowids[1]] },
      ]) {
        p.clearMessages();
        await p.send(msg);
        expect(p.last('error')?.message, JSON.stringify(msg)).toMatch(/while a query result is shown/);
        expect(p.last('rowMutation')).toBeUndefined();
      }
      expect(diff(await saveAndRead())).toEqual([]);
    });
  });

  // ─── Layer 3: the file changed after the query ran ───────────────────────

  describe('layer 3: the file cell must still hold the shown value', () => {
    it('a cell changed after the query ran is not overwritten', async () => {
      const result = await runInline('SELECT name, city FROM people ORDER BY id');
      // Change the underlying cell behind the user's back
      await engine.query(`UPDATE people SET name = 'Changed' WHERE id = 1`);

      await p.send({ type: 'editCell', rowid: result.rowids[0], columnIndex: 0, value: 'Mine' });

      expect(p.last('error')?.message).toMatch(/changed since the query ran/);
      expect(p.last('cellEditRejected')?.data.value).toBe('Alice');
      const saved = await saveAndRead();
      expect(saved[1][1]).toBe('Changed'); // not 'Mine'
    });

    it('a row deleted after the query ran is not recreated', async () => {
      const result = await runInline('SELECT name FROM people ORDER BY id');
      await engine.query(`DELETE FROM people WHERE id = 1`);

      await p.send({ type: 'editCell', rowid: result.rowids[0], columnIndex: 0, value: 'Mine' });

      expect(p.last('error')?.message).toMatch(/no longer exists/);
      expect(parseCsv((await saveAndRead(), readFileSync(path, 'utf8'))).map(r => r[1])).not.toContain('Mine');
    });
  });

  // ─── Behaviour while the result is shown ─────────────────────────────────

  describe('while the result is shown', () => {
    /** Rows of the result as the grid shows them, and the grid's row count. */
    async function shown(panel = p) {
      const page = (await panel.fetchPage(0, 100))!;
      return { rows: page.rows, count: panel.last('dataPage').data.filteredRows as number };
    }

    it('undo of an insert removes the row from the result too (no empty row left)', async () => {
      await p.send({ type: 'addRow' });
      const added = (await p.fetchPage(0, 100))!;
      await p.send({ type: 'editCell', rowid: added.rowids[added.rowids.length - 1], columnIndex: 1, value: 'New' });
      const sql = "SELECT name, city FROM people WHERE name = 'New' OR id = 1";
      expect((await runInline(sql)).rows).toEqual([['Alice', 'Rome'], ['New', '']]);

      await p.send({ type: 'undo' }); // the name
      await p.send({ type: 'undo' }); // the row
      expect(p.last('error')).toBeUndefined();
      const after = await shown();
      expect(after.rows).toEqual(await direct(sql));
      expect(after.rows).toEqual([['Alice', 'Rome']]);
      expect(after.count).toBe(1);

      // Redo puts the row back in the file. It comes back empty, so the query
      // doesn't select it; redoing the name is an edit, and edits never add or
      // remove rows of the result (as when editing in the result itself)
      await p.send({ type: 'redo' });
      expect((await shown()).rows).toEqual([['Alice', 'Rome']]);
      await p.send({ type: 'redo' });
      expect((await shown()).rows).toEqual([['Alice', 'Rome']]);
      expect(await saveAndRead()).toEqual([...ORIGINAL, ['', 'New', '', '']]);
      // Running the query again shows it
      expect((await runInline(sql)).rows).toEqual([['Alice', 'Rome'], ['New', '']]);
    });

    it('undo of a delete shows the row again only if the query selects it', async () => {
      await p.send({ type: 'deleteRows', rowids: [0, 2] }); // Alice (Rome), Carol (no city)
      const sql = "SELECT id, name FROM people WHERE city = 'Rome' OR city = 'Milan' ORDER BY id";
      expect((await runInline(sql)).rows).toEqual([['2', 'Bob'], ['4', 'Bob']]);

      await p.send({ type: 'undo' });
      const after = await shown();
      expect(after.rows).toEqual([['1', 'Alice'], ['2', 'Bob'], ['4', 'Bob']]); // not Carol
      expect(after.count).toBe(3);
      expect(after.rows).toEqual(await direct(sql));
    });

    it('rows coming back follow ORDER BY and LIMIT exactly like the query', async () => {
      await p.send({ type: 'deleteRows', rowids: [0] });
      const sql = 'SELECT id, name FROM people ORDER BY id LIMIT 2';
      expect((await runInline(sql)).rows).toEqual([['2', 'Bob'], ['3', 'Carol']]);
      await p.send({ type: 'undo' });
      expect((await shown()).rows).toEqual([['1', 'Alice'], ['2', 'Bob']]);
    });

    it('after the rows changed, the result keeps its sort, editability and edits the right cell', async () => {
      await p.send({ type: 'deleteRows', rowids: [4] }); // Eve
      const result = await runInline('SELECT name, upper(name) AS shout, city FROM people');
      expect(result.editable).toEqual([true, false, true]);
      await p.send({ type: 'sort', columnIndex: 0, direction: 'desc' });

      await p.send({ type: 'undo' }); // Eve is back
      const grid = p.last('dataPage').data;
      expect(grid.sort).toEqual({ columnIndex: 0, direction: 'desc' });
      expect(grid.editableColumns).toEqual([true, false, true]);
      const page = (await p.fetchPage(0, 10))!;
      expect(page.rows.map(r => r[0])).toEqual(['Eve', 'Carol', 'Bob', 'Bob', 'Alice']);

      await p.send({ type: 'editCell', rowid: page.rowids[0], columnIndex: 2, value: 'Bari' }); // Eve
      expect(p.last('error')).toBeUndefined();
      expect((await p.fetchPage(0, 10))!.rows[0]).toEqual(['Eve', 'EVE', 'Bari']);
      expect(diff(await saveAndRead())).toEqual([[5, 'city', 'Bari']]);
    });

    it('if the query can no longer run, the table data is shown with the error', async () => {
      await p.send({ type: 'deleteRows', rowids: [4] });
      await runInline('SELECT name FROM people');
      vi.spyOn(InlineQueryManager.prototype, 'executeInline').mockResolvedValueOnce({ tempTableName: '', error: 'boom' });
      p.clearMessages();
      await p.send({ type: 'undo' });
      expect(p.last('queryError')?.message).toBe('boom');
      const grid = p.last('dataPage').data;
      expect(grid.isQueryResult).toBeFalsy();
      expect(grid.filteredRows).toBe(5); // the table, Eve back
    });

    it('undo of an edit does not run the query again', async () => {
      const result = await runInline('SELECT name, city FROM people ORDER BY id');
      await p.send({ type: 'editCell', rowid: result.rowids[0], columnIndex: 1, value: 'Bari' });
      const spy = vi.spyOn(engine, 'query');
      await p.send({ type: 'undo' });
      expect(spy.mock.calls.filter(c => /^CREATE TEMP TABLE "__inline_qr_/.test(String(c[0])))).toEqual([]);
      spy.mockRestore();
    });

    it('undo and redo update the displayed result', async () => {
      const result = await runInline('SELECT name, city FROM people ORDER BY id');
      await p.send({ type: 'editCell', rowid: result.rowids[1], columnIndex: 1, value: 'Turin' });

      await p.send({ type: 'undo' });
      expect((await p.fetchPage(0, 10))!.rows[1]).toEqual(['Bob', 'Milan']);
      await p.send({ type: 'redo' });
      expect((await p.fetchPage(0, 10))!.rows[1]).toEqual(['Bob', 'Turin']);
    });

    it('re-sorting the result after an edit keeps the new value', async () => {
      const result = await runInline('SELECT name, city FROM people');
      const bob = result.rows.findIndex((r, i) => r[0] === 'Bob' && result.rowids[i] !== undefined);
      await p.send({ type: 'editCell', rowid: result.rowids[bob], columnIndex: 0, value: 'Aaron' });

      await p.send({ type: 'sort', columnIndex: 0, direction: 'asc' });
      expect((await p.fetchPage(0, 10))!.rows[0][0]).toBe('Aaron');
    });

    it('editing under a sort/filter of the result edits the clicked row', async () => {
      await runInline('SELECT id, name, city FROM people');
      await p.send({ type: 'setFilters', filters: { 1: ['Bob'] } });
      await p.send({ type: 'sort', columnIndex: 0, direction: 'desc' });
      const page = (await p.fetchPage(0, 10))!;
      expect(page.rows.map(r => r[0])).toEqual(['4', '2']);

      await p.send({ type: 'editCell', rowid: page.rowids[0], columnIndex: 2, value: 'Como' }); // id 4

      expect(diff(await saveAndRead())).toEqual([[4, 'city', 'Como']]);
    });

    it('edits under a sort of the result keep the rows in place, without rebuilding the view', async () => {
      await runInline('SELECT id, name, amount FROM people');
      await p.send({ type: 'sort', columnIndex: 1, direction: 'asc' });
      const before = (await p.fetchPage(0, 10))!;
      const spy = vi.spyOn(engine, 'query');

      await p.send({ type: 'editCell', rowid: before.rowids[0], columnIndex: 1, value: 'Zed' }); // Alice
      await p.send({ type: 'editCell', rowid: before.rowids[1], columnIndex: 2, value: 'n/a' }); // widens amount
      await p.send({ type: 'undo' });
      expect(p.last('error')).toBeUndefined();

      const after = (await p.fetchPage(0, 10))!;
      expect(after.rowids).toEqual(before.rowids);
      expect(after.rows[0]).toEqual([before.rows[0][0], 'Zed', before.rows[0][2]]);
      expect(after.rows[1]).toEqual(before.rows[1]);
      expect(spy.mock.calls.filter(c => /^CREATE TEMP TABLE "__view_/.test(String(c[0])))).toEqual([]);
      spy.mockRestore();
      expect(diff(await saveAndRead())).toEqual([[1, 'name', 'Zed']]);
    });

    it('text typed into a numeric column widens it in the file and in the result', async () => {
      const result = await runInline('SELECT name, amount FROM people ORDER BY id');
      await p.send({ type: 'editCell', rowid: result.rowids[0], columnIndex: 1, value: 'n/a' });
      expect(p.last('error')).toBeUndefined();
      expect((await p.fetchPage(0, 10))!.rows[0]).toEqual(['Alice', 'n/a']);
      expect(diff(await saveAndRead())).toEqual([[1, 'amount', 'n/a']]);
    });

    it('editing one of two copies of the same column updates both', async () => {
      const result = await runInline('SELECT name, name FROM people ORDER BY id');
      await p.send({ type: 'editCell', rowid: result.rowids[0], columnIndex: 1, value: 'Alicia' });
      expect((await p.fetchPage(0, 10))!.rows[0]).toEqual(['Alicia', 'Alicia']);
    });

    it('a NULL cell can be edited and undone back to NULL', async () => {
      const result = await runInline('SELECT id, city FROM people ORDER BY id');
      await p.send({ type: 'editCell', rowid: result.rowids[2], columnIndex: 1, value: 'Bari' }); // Carol: NULL city
      expect(diff(await saveAndRead())).toEqual([[3, 'city', 'Bari']]);
      await p.send({ type: 'undo' });
      expect(diff(await saveAndRead())).toEqual([]);
    });

    it('after clearing the query, undo still restores the edited cell', async () => {
      const result = await runInline('SELECT city, name FROM people ORDER BY id');
      await p.send({ type: 'editCell', rowid: result.rowids[4], columnIndex: 0, value: 'Bologna' });
      await p.send({ type: 'clearQuery' });
      await p.send({ type: 'undo' });
      expect(diff(await saveAndRead())).toEqual([]);
    });

    it('concurrent edits are applied in order', async () => {
      const result = await runInline('SELECT name FROM people ORDER BY id');
      await Promise.all([
        p.send({ type: 'editCell', rowid: result.rowids[0], columnIndex: 0, value: 'A1' }),
        p.send({ type: 'editCell', rowid: result.rowids[1], columnIndex: 0, value: 'B1' }),
        p.send({ type: 'editCell', rowid: result.rowids[2], columnIndex: 0, value: 'C1' }),
      ]);
      expect(diff(await saveAndRead())).toEqual([[1, 'name', 'A1'], [2, 'name', 'B1'], [3, 'name', 'C1']]);
    });
  });

  // ─── Computed columns follow the edits ───────────────────────────────────

  describe('computed columns after an edit', () => {
    let info: ReturnType<typeof vi.fn>;
    beforeEach(() => {
      info = vi.fn(async () => undefined);
      vi.spyOn(vscode.window as any, 'showInformationMessage').mockImplementation(info as any);
    });
    const shown = async () => (await p.fetchPage(0, 50))!.rows;
    const infos = () => info.mock.calls.map(c => String(c[0]));

    it('a function of the edited column is recomputed', async () => {
      const r = await runInline('SELECT name, upper(name) AS shout FROM people ORDER BY id');
      await p.send({ type: 'editCell', rowid: r.rowids[0], columnIndex: 0, value: 'Zara' });
      expect((await shown())[0]).toEqual(['Zara', 'ZARA']);
      expect((await shown())[1]).toEqual(['Bob', 'BOB']); // other rows untouched
      expect(infos()).toEqual([]);
    });

    it('arithmetic on the edited column is recomputed', async () => {
      const r = await runInline('SELECT amount, amount * 2 AS twice FROM people ORDER BY id');
      await p.send({ type: 'editCell', rowid: r.rowids[0], columnIndex: 0, value: '7' });
      expect((await shown())[0]).toEqual(['7.0', '14.0']);
    });

    it('a NULL made non-NULL is recomputed (coalesce)', async () => {
      const r = await runInline("SELECT city, coalesce(city, '?') AS c FROM people ORDER BY id");
      expect((await shown())[2]).toEqual(['', '?']);
      await p.send({ type: 'editCell', rowid: r.rowids[2], columnIndex: 0, value: 'Bari' });
      expect((await shown())[2]).toEqual(['Bari', 'Bari']);
    });

    it('a * REPLACE expression is recomputed', async () => {
      const r = await runInline('SELECT * REPLACE (upper(name) AS name), name AS raw FROM people ORDER BY id');
      const raw = r.headers.indexOf('raw');
      await p.send({ type: 'editCell', rowid: r.rowids[0], columnIndex: raw, value: 'zoe' });
      const row = (await shown())[0];
      expect(row[1]).toBe('ZOE');
      expect(row[raw]).toBe('zoe');
    });

    it('undo and redo recompute it too', async () => {
      const r = await runInline('SELECT name, upper(name) AS shout FROM people ORDER BY id');
      await p.send({ type: 'editCell', rowid: r.rowids[0], columnIndex: 0, value: 'Zara' });
      await p.send({ type: 'undo' });
      expect((await shown())[0]).toEqual(['Alice', 'ALICE']);
      await p.send({ type: 'redo' });
      expect((await shown())[0]).toEqual(['Zara', 'ZARA']);
    });

    it('a column that depends on other rows (window) is reported as out of date', async () => {
      const r = await runInline('SELECT name, row_number() OVER (ORDER BY name) AS rn FROM people ORDER BY id');
      const before = (await shown())[0][1];
      await p.send({ type: 'editCell', rowid: r.rowids[0], columnIndex: 0, value: 'Zzz' });
      expect((await shown())[0]).toEqual(['Zzz', before]); // not recomputed in place
      expect(infos().some(m => /rn/.test(m) && /run the query again/i.test(m))).toBe(true);
    });

    it('a recomputation that no longer works is reported, the edit still applies', async () => {
      const r = await runInline('SELECT amount, amount * 2 AS twice FROM people ORDER BY id');
      await p.send({ type: 'editCell', rowid: r.rowids[0], columnIndex: 0, value: 'n/a' }); // amount becomes text
      expect(p.last('error')).toBeUndefined();
      expect((await shown())[0][0]).toBe('n/a');
      expect(infos().some(m => /twice/.test(m) && /run the query again/i.test(m))).toBe(true);
      expect(diff(await saveAndRead())).toEqual([[1, 'amount', 'n/a']]);
    });

    it('nothing is reported when there are no computed columns', async () => {
      const r = await runInline('SELECT name, city FROM people ORDER BY id');
      await p.send({ type: 'editCell', rowid: r.rowids[0], columnIndex: 0, value: 'Zara' });
      expect(infos()).toEqual([]);
    });
  });

  // ─── Other panels / environments ─────────────────────────────────────────

  describe('outside the preview', () => {
    it('workspace results are read-only (and queries like WITH are displayed)', async () => {
      CsvWorkspacePanel.createOrShow(extUri, services, vscode.Uri.file(path) as any);
      const ws = created[created.length - 1];
      await ws.send({ type: 'ready' });
      const table = ws.last('tableList').tables[0].name;

      const all = await runInline(`SELECT * FROM "${table}"`, ws);
      expect(all.editable).toEqual([false, false, false, false]);
      const cte = await runInline(`WITH x AS (SELECT * FROM "${table}") SELECT name FROM x ORDER BY name`, ws);
      expect(cte.rows.map(r => r[0])).toEqual(['Alice', 'Bob', 'Bob', 'Carol', 'Eve']);
    });

    it('a query needing an extension that is not bundled shows its error (no hang)', async () => {
      const sent = p.send({ type: 'executeQuery', sql: `SELECT * FROM read_xlsx('x.xlsx')`, mode: 'inline' });
      await Promise.race([sent, new Promise((_, reject) => setTimeout(() => reject(new Error('TIMEOUT: DuckDB is blocked')), 10_000))]);
      expect(p.last('queryError')?.message).toMatch(/excel/i);
    });

    it('without the bundled json extension results are read-only and nothing hangs', async () => {
      // DuckDB-WASM without its bundled extensions (native DuckDB has json built in)
      const e2 = createRealEngine({ kind: 'wasm', extensionsDir: join(tmp, 'no-extensions') });
      try {
        const tm = new TableManager(e2);
        const meta = await tm.loadTable(vscode.Uri.file(path) as any);
        const inline = new InlineQueryManager(e2, tm);
        const started = Date.now();
        await inline.executeInline(`SELECT name FROM "${meta.name}"`, meta);
        expect(Date.now() - started).toBeLessThan(10_000);
        expect(inline.getEditableColumns()).toEqual([false]);
      } finally {
        e2.dispose();
      }
    });
  });

  // ─── Each layer in isolation (faulty earlier layers) ─────────────────────

  describe('each protection layer on its own', () => {
    async function setup() {
      const tm = new TableManager(engine);
      const meta = await tm.loadTable(vscode.Uri.file(path) as any, 'iso');
      return { tm, meta };
    }
    const page = async (tm: TableManager, table: string) => (await tm.getDataPage(table, {
      filters: {}, sort: { columnIndex: -1, direction: 'none' }, searchTerm: '', offset: 0, limit: 100,
    })).rows;

    it('layer 1c: a rewrite that changes the rows is discarded (original rows shown, read-only)', async () => {
      const { tm, meta } = await setup();
      const sql = 'SELECT name FROM iso WHERE amount > 15';
      // Faulty layer 1: "forgets" the WHERE clause
      const inline = new InlineQueryManager(engine, tm, {
        plan: async () => ({ sql: `SELECT name, "__duckcsv_row_id" AS __orig_rid FROM iso`, candidates: [1] }),
        verify: verifyEditablePlan,
      });
      await inline.executeInline(sql, meta);

      expect(sorted(await page(tm, inline.getActiveTable()!))).toEqual(sorted(await direct(sql)));
      expect(inline.getEditableColumns()).toEqual([false]);
    });

    /** Run `sql` with a faulty layer 1 producing `rewritten` (must select __orig_rid last). */
    async function withRewrite(sql: string, rewritten: string, candidates: (number | null)[]) {
      const { tm, meta } = await setup();
      const inline = new InlineQueryManager(engine, tm, {
        plan: async () => ({ sql: rewritten, candidates }),
        verify: verifyEditablePlan,
      });
      await inline.executeInline(sql, meta);
      expect(sorted(await page(tm, inline.getActiveTable()!))).toEqual(sorted(await direct(sql)));
      return inline.getEditableColumns();
    }
    const RID = '"__duckcsv_row_id" AS __orig_rid';

    it('layer 1c: same number of rows but different values', async () => {
      expect(await withRewrite('SELECT name FROM iso', `SELECT upper(name), ${RID} FROM iso`, [1])).toEqual([false]);
    });

    it('layer 1c: the same values in other columns (columns compared by position)', async () => {
      expect(await withRewrite('SELECT name, city FROM iso', `SELECT city, name, ${RID} FROM iso`, [1, 2])).toEqual([false, false]);
    });

    it('layer 1c: values moved between rows (same values per column)', async () => {
      // Every column holds the same multiset of values, but the rows differ
      expect(await withRewrite(
        'SELECT id, name FROM iso',
        `SELECT id, lead(name, 1, 'Alice') OVER (ORDER BY id) AS name, ${RID} FROM iso`, [0, 1],
      )).toEqual([false, false]);
    });

    it('layer 1c: one row duplicated in place of another (same count)', async () => {
      expect(await withRewrite(
        'SELECT name FROM iso WHERE id IN (1, 2)',
        `SELECT name, ${RID} FROM iso WHERE id = 1 UNION ALL SELECT name, ${RID} FROM iso WHERE id = 1`, [1],
      )).toEqual([false]);
    });

    it('layer 1c: NULL is not an empty string', async () => {
      const { tm, meta } = await setup();
      const inline = new InlineQueryManager(engine, tm, {
        plan: async () => ({ sql: `SELECT coalesce(city, '') AS city, ${RID} FROM iso`, candidates: [2] }),
        verify: verifyEditablePlan,
      });
      await inline.executeInline('SELECT city FROM iso', meta);
      // The grid shows NULL and '' alike: check the result itself (Carol's city is NULL)
      const nulls = await engine.query(`SELECT count(*) FROM "${inline.getActiveTable()}" WHERE city IS NULL`);
      expect(nulls.rows[0][0]).toBe('1');
      expect(inline.getEditableColumns()).toEqual([false]);
    });

    it('layer 1c: a correct rewrite stays editable also with an empty result', async () => {
      expect(await withRewrite('SELECT name FROM iso WHERE id > 99', `SELECT name, ${RID} FROM iso WHERE id > 99`, [1])).toEqual([true]);
    });

    it('layer 1c compares row fingerprints in one pass per side (no EXCEPT ALL)', async () => {
      const { tm, meta } = await setup();
      const spy = vi.spyOn(engine, 'query');
      const inline = new InlineQueryManager(engine, tm);
      await inline.executeInline('SELECT name, city FROM iso WHERE amount > 15', meta);
      expect(inline.getEditableColumns()).toEqual([true, true]);
      expect(spy.mock.calls.map(c => String(c[0])).filter(q => /EXCEPT ALL/.test(q))).toEqual([]);
    });

    it('layer 2 compares per column a hash of every (row id, value), not each value with its file cell', async () => {
      // One by one took 1.2 s for a nested column of the user's Parquet file (SELECT *: 2.2 s, out of memory on DuckDB-WASM)
      const { tm, meta } = await setup();
      const spy = vi.spyOn(engine, 'query');
      const inline = new InlineQueryManager(engine, tm);
      await inline.executeInline('SELECT name, city FROM iso WHERE amount > 15', meta);
      expect(inline.getEditableColumns()).toEqual([true, true]);
      const sql = spy.mock.calls.map(c => String(c[0]));
      expect(sql.filter(q => /IS DISTINCT FROM t\./.test(q))).toEqual([]);
      // One hash sum per column, and each file row once (no counting, the ids being unique): 1M rows took 0.4 s instead of 0.1
      const check = sql.find(q => q.includes('r.n = f.n'))!;
      expect(check).not.toMatch(/GROUP BY/);
      expect(check.match(/hash\(/g)!.length).toBe(4); // name and city, each side
    });

    it('layer 2: a wrong column mapping is caught by the data check', async () => {
      const { tm, meta } = await setup();
      // Faulty layer 1: claims result "name" comes from file "city" and vice versa
      const inline = new InlineQueryManager(engine, tm, {
        plan: async (e, sql, base) => {
          const real = await planEditableQuery(e, sql, base);
          expect(real!.candidates).toEqual([1, 2]); // the real mapping: name→name, city→city
          return { ...real!, candidates: [2, 1] };
        },
        verify: verifyEditablePlan,
      });
      await inline.executeInline('SELECT name, city FROM iso', meta);
      expect(inline.getActiveTable()).not.toBeNull();
      expect(inline.getEditableColumns()).toEqual([false, false]);
    });

    it('layer 2: a wrong row id is caught by the data check', async () => {
      const { tm, meta } = await setup();
      // Faulty layer 1: binds rows through a shifted id
      const inline = new InlineQueryManager(engine, tm, {
        plan: async () => ({ sql: `SELECT name, "__duckcsv_row_id" + 1 AS __orig_rid FROM iso`, candidates: [1] }),
        verify: verifyEditablePlan,
      });
      await inline.executeInline('SELECT name FROM iso', meta);
      expect(inline.getEditableColumns()).toEqual([false]);
    });

    it('layer 2 alone keeps a coincidentally-equal column editable only when every value matches', async () => {
      const { tm, meta } = await setup();
      await engine.query(`UPDATE iso SET city = name`); // city now equals name on every row
      const inline = new InlineQueryManager(engine, tm, {
        plan: async () => ({ sql: `SELECT name, "__duckcsv_row_id" AS __orig_rid FROM iso`, candidates: [2] }),
        verify: verifyEditablePlan,
      });
      await inline.executeInline('SELECT name FROM iso', meta);
      // Values are identical, so layer 2 alone can't tell: layer 1 is what prevents this
      expect(inline.getEditableColumns()).toEqual([true]);
      // ...and the real layer 1 maps it correctly
      expect((await planEditableQuery(engine, 'SELECT name FROM iso', meta))!.candidates).toEqual([1]);
    });
  });
});
