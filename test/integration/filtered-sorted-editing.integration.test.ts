/**
 * Integration tests: editing cells while column filters, search or sorting are
 * active (no inline SQL query).
 *
 * Same invariants as inline-query-editing.integration.test.ts:
 *  1. An edit changes exactly the clicked cell of the file, nothing else.
 *  2. What the user sees is what gets saved, also after changing the view.
 *
 * Driven end-to-end: real CsvPreviewPanel (fake webview) + real DuckDB worker,
 * checked through the real Save.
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

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const extUri = vscode.Uri.file('/fake-extension');

// Duplicated values on purpose (two people in Milan, two named Bob)
const PEOPLE = [
  ['id', 'name', 'city', 'age'],
  ['1', 'Alice', 'Rome', '30'],
  ['2', 'Bob', 'Milan', '25'],
  ['3', 'Carol', 'Turin', '35'],
  ['4', 'Bob', 'Milan', '41'],
  ['5', 'Eve', 'Naples', '22'],
];
const COL = { id: 0, name: 1, city: 2, age: 3 };
const toCsv = (grid: string[][]) => grid.map(r => r.join(',')).join('\n') + '\n';
const parseCsv = (text: string) => text.trimEnd().split('\n').map(l => l.split(','));

describe('Editing with filters, search and sorting', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let path: string;
  let p: FakeWebviewPanel;

  beforeEach(async () => {
    engine = createRealEngine();
    const services = { engine, queryHistory: new QueryHistoryService(fakeMemento()) };
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-view-edit-'));
    path = join(tmp, 'people.csv');
    writeFileSync(path, toCsv(PEOPLE));
    CsvPreviewPanel.createOrShow(extUri, services as any, vscode.Uri.file(path) as any, 1 as any);
    p = created[created.length - 1];
    await p.send({ type: 'ready' });
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  // ─── Helpers ─────────────────────────────────────────────────────────────

  /** Displayed page (rows + rowids) exactly as the virtual scroller receives it. */
  async function view() {
    const page = (await p.fetchPage(0, 100))!;
    return { rows: page.rows, rowids: page.rowids };
  }

  /** Edit the displayed cell of the row whose id is `id`, like a double-click does. */
  async function editShown(id: string, column: keyof typeof COL, value: string) {
    const { rows, rowids } = await view();
    const index = rows.findIndex(r => r[COL.id] === id);
    expect(index, `row with id ${id} is not displayed`).toBeGreaterThanOrEqual(0);
    await p.send({ type: 'editCell', rowid: rowids[index], columnIndex: COL[column], value });
    expect(p.last('error')).toBeUndefined();
  }

  async function saveAndRead(): Promise<string[][]> {
    await p.send({ type: 'save' });
    return parseCsv(readFileSync(path, 'utf8'));
  }

  /** Invariant 1: the saved file equals the original with exactly one cell changed. */
  function expectExactlyOneChange(saved: string[][], id: string, column: keyof typeof COL, value: string) {
    const expected = PEOPLE.map(r => [...r]);
    expected.find(r => r[COL.id] === id)![COL[column]] = value;
    expect(saved).toEqual(expected);
  }

  // ─── Sorting ─────────────────────────────────────────────────────────────

  describe('sorting', () => {
    it('sorted descending: edits the clicked row', async () => {
      await p.send({ type: 'sort', columnIndex: COL.age, direction: 'desc' });
      await editShown('2', 'name', 'Bobby');
      expectExactlyOneChange(await saveAndRead(), '2', 'name', 'Bobby');
    });

    it('sorted on the edited column: edits the clicked row', async () => {
      await p.send({ type: 'sort', columnIndex: COL.name, direction: 'asc' });
      await editShown('4', 'name', 'Aaron'); // would move to the top once re-sorted
      expectExactlyOneChange(await saveAndRead(), '4', 'name', 'Aaron');
    });

    it('rows with equal sort keys: edits the right one of the two', async () => {
      await p.send({ type: 'sort', columnIndex: COL.city, direction: 'asc' });
      await editShown('4', 'age', '99'); // id 2 and 4 are both "Milan"
      expectExactlyOneChange(await saveAndRead(), '4', 'age', '99');
    });

    it('numeric column edited with a non-numeric value while sorted', async () => {
      await p.send({ type: 'sort', columnIndex: COL.age, direction: 'asc' });
      await editShown('3', 'age', 'unknown'); // widens the column type
      expectExactlyOneChange(await saveAndRead(), '3', 'age', 'unknown');
    });
  });

  // ─── Filters and search ──────────────────────────────────────────────────

  describe('filters and search', () => {
    it('column filter: edits the clicked row', async () => {
      await p.send({ type: 'setFilters', filters: { [COL.city]: ['Milan'] } });
      expect((await view()).rows.map(r => r[COL.id])).toEqual(['2', '4']);
      await editShown('4', 'name', 'Robert');
      expectExactlyOneChange(await saveAndRead(), '4', 'name', 'Robert');
    });

    it('editing the filtered column itself', async () => {
      await p.send({ type: 'setFilters', filters: { [COL.city]: ['Milan'] } });
      await editShown('2', 'city', 'Genoa');
      expectExactlyOneChange(await saveAndRead(), '2', 'city', 'Genoa');
    });

    it('search: edits the clicked row', async () => {
      await p.send({ type: 'search', term: 'bob' });
      expect((await view()).rows.map(r => r[COL.id])).toEqual(['2', '4']);
      await editShown('2', 'age', '26');
      expectExactlyOneChange(await saveAndRead(), '2', 'age', '26');
    });

    it('filter + search + sort together', async () => {
      await p.send({ type: 'setFilters', filters: { [COL.city]: ['Milan', 'Rome'] } });
      await p.send({ type: 'search', term: 'b' });
      await p.send({ type: 'sort', columnIndex: COL.age, direction: 'desc' });
      expect((await view()).rows.map(r => r[COL.id])).toEqual(['4', '2']);
      await editShown('2', 'city', 'Como');
      expectExactlyOneChange(await saveAndRead(), '2', 'city', 'Como');
    });
  });

  // ─── What you see is what you save ───────────────────────────────────────

  describe('displayed values match saved values', () => {
    it('after editing under a sort and then changing the sort', async () => {
      await p.send({ type: 'sort', columnIndex: COL.age, direction: 'desc' });
      await editShown('4', 'name', 'Robert');

      await p.send({ type: 'sort', columnIndex: COL.id, direction: 'asc' });
      const shown = (await view()).rows;

      expect(shown).toEqual(await saveAndRead().then(r => r.slice(1)));
    });

    it('after editing under a filter and then removing the filter', async () => {
      await p.send({ type: 'setFilters', filters: { [COL.city]: ['Milan'] } });
      await editShown('2', 'name', 'Bobby');

      await p.send({ type: 'setFilters', filters: {} });
      const shown = (await view()).rows;

      expect(shown).toEqual(await saveAndRead().then(r => r.slice(1)));
    });

    it('undo after an edit under a sort restores the clicked cell', async () => {
      await p.send({ type: 'sort', columnIndex: COL.age, direction: 'desc' });
      await editShown('4', 'name', 'Robert');
      await p.send({ type: 'undo' });

      expect(await saveAndRead()).toEqual(PEOPLE);
    });
  });

  describe('a filter on a column whose type changes', () => {
    it('filtering on a text value, then the column going back to numbers, breaks nothing', async () => {
      await editShown('3', 'age', 'unknown'); // the column becomes text
      await p.send({ type: 'setFilters', filters: { [COL.age]: ['unknown'] } });
      expect((await view()).rows.map(r => r[COL.id])).toEqual(['3']);

      await editShown('3', 'age', '35'); // every value is a number again: the column goes back to numbers
      expect(p.last('cellEditConfirm').data.columnTypes[COL.age]).toBe('BIGINT');

      // Pages, counts, deletes and new filters still work (nothing matches "unknown" now)
      p.clearMessages();
      await p.send({ type: 'sort', columnIndex: COL.name, direction: 'asc' });
      expect(p.last('error')).toBeUndefined();
      expect((await view()).rows).toEqual([]);
      await p.send({ type: 'setFilters', filters: { [COL.age]: ['35', '25'] } });
      expect((await view()).rows.map(r => r[COL.id])).toEqual(['2', '3']);
      const { rowids } = await view();
      await p.send({ type: 'deleteRow', rowid: rowids[0] });
      expect(p.last('error')).toBeUndefined();
      expect(p.last('rowMutation').data.filteredRows).toBe(1);
    });

    it('a numeric filter value matches the number as shown, compared as a number (fast)', async () => {
      const spy = vi.spyOn(engine, 'query');
      await p.send({ type: 'setFilters', filters: { [COL.age]: ['25', '41'] } });
      expect((await view()).rows.map(r => r[COL.id])).toEqual(['2', '4']);
      const sql = spy.mock.calls.map(c => String(c[0])).filter(q => /"age" IN|CAST\("age" AS VARCHAR\) IN/.test(q));
      expect(sql.length).toBeGreaterThan(0);
      expect(sql.every(q => q.includes(`"age" IN (TRY_CAST('25' AS BIGINT), TRY_CAST('41' AS BIGINT))`))).toBe(true);
      spy.mockRestore();
    });
  });

  describe('undo and redo under a sort', () => {
    const ids = async () => (await view()).rows.map(r => r[COL.id]);
    /** Run `action` and return the views it rebuilt. */
    async function rebuilds(action: () => Promise<unknown>): Promise<number> {
      const spy = vi.spyOn(engine, 'query');
      await action();
      const n = spy.mock.calls.filter(c => /^CREATE TEMP TABLE "__view_/.test(String(c[0]))).length;
      spy.mockRestore();
      return n;
    }

    it('undo and redo of an edit keep the rows where they are, without rebuilding the view', async () => {
      await p.send({ type: 'sort', columnIndex: COL.age, direction: 'asc' });
      const before = await ids();
      await editShown('3', 'age', '1'); // would move to the top once re-sorted
      expect(await ids()).toEqual(before);

      expect(await rebuilds(() => p.send({ type: 'undo' }))).toBe(0);
      expect(p.last('error')).toBeUndefined();
      expect(await ids()).toEqual(before);
      expect((await view()).rows.find(r => r[COL.id] === '3')![COL.age]).toBe('35');

      expect(await rebuilds(() => p.send({ type: 'redo' }))).toBe(0);
      expect((await view()).rows.find(r => r[COL.id] === '3')![COL.age]).toBe('1');
      expect(await ids()).toEqual(before);
      expectExactlyOneChange(await saveAndRead(), '3', 'age', '1');
    });

    it('undo of a delete puts the row back at its sorted place', async () => {
      await p.send({ type: 'sort', columnIndex: COL.age, direction: 'desc' });
      const before = await ids();
      const { rowids } = await view();
      await p.send({ type: 'deleteRow', rowid: rowids[2] });
      expect(await ids()).toEqual(before.filter((_, i) => i !== 2));

      await p.send({ type: 'undo' });
      expect(await ids()).toEqual(before);
      await p.send({ type: 'redo' });
      expect(await ids()).toEqual(before.filter((_, i) => i !== 2));
      await p.send({ type: 'undo' });
      expect(await saveAndRead()).toEqual(PEOPLE);
    });

    it('undo of an added row removes it from the sorted view', async () => {
      await p.send({ type: 'sort', columnIndex: COL.age, direction: 'desc' });
      const before = await ids();
      await p.send({ type: 'addRow' });
      expect((await ids()).length).toBe(before.length + 1);
      await p.send({ type: 'undo' });
      expect(await ids()).toEqual(before);
      await p.send({ type: 'redo' });
      expect((await ids()).length).toBe(before.length + 1);
    });
  });
});
