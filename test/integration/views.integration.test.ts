/**
 * Integration tests: the materialized view behind sorted / filtered / searched
 * grids (and the file order after positional inserts).
 *
 * Correctness: reading every page in sequence gives exactly the expected rows,
 * in order, with no gaps or duplicates — also after deletes (positions left
 * as gaps, skipped when reading; rebuilt when there are very many) and appends.
 *
 * Performance contract: the view only holds positions (no copy of the table)
 * and pages are read by position range, never with ORDER BY + OFFSET (which
 * sorted the whole view for every page); a delete doesn't renumber the view.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine } from '../helpers/realEngine';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { TableManager } from '../../src/services/TableManager';
import { SortState, ColumnFilters } from '../../src/types';

// Large generated data: slower than 5 s when the machine is busy
vi.setConfig({ testTimeout: 30_000 });

const N = 5000;
const PAGE = 2000;

describe('Materialized views', () => {
  let engine: DuckDbEngine;
  let tm: TableManager;
  let tmp: string;

  beforeEach(async () => {
    engine = createRealEngine();
    tm = new TableManager(engine);
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-views-'));
    const path = join(tmp, 'data.csv');
    // amount has many ties (sorting must fall back to the file order)
    writeFileSync(path, 'id,group,amount\n' + Array.from({ length: N }, (_, i) => `${i},g${i % 7},${(i * 37) % 101}`).join('\n') + '\n');
    await tm.loadTable(vscode.Uri.file(path) as any, 'data');
  }, 30_000);

  afterEach(() => {
    engine.dispose();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  const params = (sort: SortState, filters: ColumnFilters = {}, searchTerm = '') => ({ sort, filters, searchTerm });
  const SORT_AMOUNT: SortState = { columnIndex: 2, direction: 'desc' };
  const NO_SORT: SortState = { columnIndex: -1, direction: 'none' };

  /** Every page in sequence, as the virtual scroller reads them. */
  async function allPages(p: { sort: SortState; filters: ColumnFilters; searchTerm: string }) {
    const first = await tm.getDataPage('data', { ...p, offset: 0, limit: PAGE });
    const rows = [...first.rows];
    const rowids = [...first.rowids];
    for (let offset = PAGE; offset < first.filteredCount; offset += PAGE) {
      const page = await tm.getDataPage('data', { ...p, offset, limit: PAGE });
      rows.push(...page.rows);
      rowids.push(...page.rowids);
    }
    return { rows, rowids, count: first.filteredCount };
  }

  /** What the grid must show, computed directly. */
  async function expected(where: string, order: string) {
    const r = await engine.query(
      `SELECT CAST(id AS VARCHAR), CAST("group" AS VARCHAR), CAST(amount AS VARCHAR) FROM data ${where} ORDER BY ${order}`
    );
    return r.rows;
  }

  it('sorted: every page in sequence gives all rows in order (ties keep the file order)', async () => {
    const got = await allPages(params(SORT_AMOUNT));
    expect(got.count).toBe(N);
    expect(got.rows).toEqual(await expected('', 'amount DESC NULLS LAST, "__duckcsv_row_pos"'));
  });

  it('filtered + sorted', async () => {
    const got = await allPages(params(SORT_AMOUNT, { 1: ['g1', 'g3'] }));
    expect(got.rows).toEqual(await expected(`WHERE "group" IN ('g1', 'g3')`, 'amount DESC NULLS LAST, "__duckcsv_row_pos"'));
  });

  it('after a few deletes the pages stay contiguous', async () => {
    const before = await allPages(params(SORT_AMOUNT));
    const victims = [before.rowids[0], before.rowids[1999], before.rowids[2000], before.rowids[4999], before.rowids[3333]];
    await tm.deleteRows('data', victims);

    const after = await allPages(params(SORT_AMOUNT));
    expect(after.count).toBe(N - victims.length);
    expect(new Set(after.rowids).size).toBe(after.rowids.length);
    expect(after.rows).toEqual(await expected('', 'amount DESC NULLS LAST, "__duckcsv_row_pos"'));
  });

  it('after many deletes the pages stay contiguous', async () => {
    const before = await allPages(params(SORT_AMOUNT));
    const victims = before.rowids.filter((_, i) => i % 97 === 0); // ~52 rows, across all pages
    await tm.deleteRows('data', victims);

    const after = await allPages(params(SORT_AMOUNT));
    expect(after.count).toBe(N - victims.length);
    expect(after.rows).toEqual(await expected('', 'amount DESC NULLS LAST, "__duckcsv_row_pos"'));
  });

  it('single rows deleted at page boundaries, one at a time', async () => {
    const order = 'amount DESC NULLS LAST, "__duckcsv_row_pos"';
    // Displayed positions: the last row of a page, the first of the next, ...
    for (const position of [1999, 2000, 1999, 0, 3997, 4000, 1]) {
      const current = await allPages(params(SORT_AMOUNT));
      await tm.deleteRows('data', [current.rowids[position]]);
      const after = await allPages(params(SORT_AMOUNT));
      expect(after.rows, `after deleting position ${position}`).toEqual(await expected('', order));
      expect(after.rowids).toEqual(current.rowids.filter((_, i) => i !== position));
    }
  });

  it('random deletes and appends: every page stays exact after each step', async () => {
    let seed = 3;
    const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const order = 'amount DESC NULLS LAST, "__duckcsv_row_pos"';
    let current = await allPages(params(SORT_AMOUNT));
    for (let step = 0; step < 25; step++) {
      if (rand() < 0.25) {
        await tm.addRow('data');
      } else {
        // Single rows, runs of adjacent rows, the first and the last row
        const n = current.rowids.length;
        const at = Math.floor(rand() * n);
        const pick = rand();
        const victims = pick < 0.15 ? [current.rowids[0]]
          : pick < 0.3 ? [current.rowids[n - 1]]
          : pick < 0.6 ? current.rowids.slice(at, at + 1 + Math.floor(rand() * 40))
          : Array.from({ length: 1 + Math.floor(rand() * 30) }, () => current.rowids[Math.floor(rand() * n)]);
        await tm.deleteRows('data', [...new Set(victims)]);
      }
      current = await allPages(params(SORT_AMOUNT));
      expect(current.rows, `step ${step}`).toEqual(await expected('', order));
      expect(new Set(current.rowids).size).toBe(current.rowids.length);
      // Pages that don't start on a page boundary, too
      const odd = await tm.getDataPage('data', { ...params(SORT_AMOUNT), offset: 1234, limit: 777 });
      expect(odd.rowids).toEqual(current.rowids.slice(1234, 1234 + 777));
    }
  });

  it('selection statistics across deleted rows use the same rows as the pages', async () => {
    const before = await allPages(params(SORT_AMOUNT));
    await tm.deleteRows('data', before.rowids.slice(1995, 2005).concat(before.rowids.slice(0, 3)));
    const got = await allPages(params(SORT_AMOUNT));
    const stats = await tm.getSelectionStats('data', [0, 2], 1980, 2020, {}, SORT_AMOUNT, '');
    const amounts = got.rows.slice(1980, 2021).map(r => Number(r[2]));
    const ids = got.rows.slice(1980, 2021).map(r => Number(r[0]));
    expect(stats.sum).toBe(amounts.reduce((a, b) => a + b, 0) + ids.reduce((a, b) => a + b, 0));
    expect(stats.min).toBe(Math.min(...amounts, ...ids));
    expect(stats.max).toBe(Math.max(...amounts, ...ids));
  });

  it('an appended row shows up at the end of the view', async () => {
    await allPages(params(SORT_AMOUNT)); // build the view
    const added = await tm.addRow('data');
    const got = await allPages(params(SORT_AMOUNT));
    expect(got.count).toBe(N + 1);
    expect(got.rowids[got.rowids.length - 1]).toBe(added.id);
  });

  it('after inserts at a position, the file order is read through the view', async () => {
    await tm.addRowAt('data', 10, 'above');
    await tm.addRowAt('data', 4000, 'below');
    const got = await allPages(params(NO_SORT));
    expect(got.count).toBe(N + 2);
    expect(got.rows).toEqual(await expected('', '"__duckcsv_row_pos"'));
  });

  it('edits show up in a sorted view without rebuilding it', async () => {
    const before = await allPages(params(SORT_AMOUNT));
    await tm.updateCell('data', before.rowids[2500], 1, 'edited');
    const page = await tm.getDataPage('data', { ...params(SORT_AMOUNT), offset: 2000, limit: PAGE });
    expect(page.rows[500][1]).toBe('edited');
    expect(page.rowids[500]).toBe(before.rowids[2500]); // still at the same position
  });

  it('edits that change a column type keep the view on the same rows (rowids are stable)', async () => {
    // The view points at rows by DuckDB's rowid: UPDATE and ALTER ... TYPE must keep it
    const before = await allPages(params(SORT_AMOUNT));
    await tm.deleteRows('data', before.rowids.filter((_, i) => i % 50 === 0));
    const kept = await allPages(params(SORT_AMOUNT));
    await tm.updateCell('data', kept.rowids[10], 2, 'n/a'); // amount → text (ALTER)
    await tm.updateCell('data', kept.rowids[20], 1, 'g9');
    let after = await allPages(params(SORT_AMOUNT));
    expect(after.rowids).toEqual(kept.rowids);
    expect(after.rows[10]).toEqual([kept.rows[10][0], kept.rows[10][1], 'n/a']);
    expect(after.rows[20]).toEqual([kept.rows[20][0], 'g9', kept.rows[20][2]]);
    await tm.updateCell('data', kept.rowids[10], 2, kept.rows[10][2]); // back to a number (ALTER)
    after = await allPages(params(SORT_AMOUNT));
    expect(after.rowids).toEqual(kept.rowids);
    expect(after.rows.map(r => r[0])).toEqual(kept.rows.map(r => r[0]));
    expect(after.rows[10]).toEqual(kept.rows[10]);
  });

  it('selection statistics use the same rows as the pages', async () => {
    const got = await allPages(params(SORT_AMOUNT));
    const stats = await tm.getSelectionStats('data', [2], 1990, 2010, {}, SORT_AMOUNT, '');
    const values = got.rows.slice(1990, 2011).map(r => Number(r[2]));
    expect(stats.sum).toBe(values.reduce((a, b) => a + b, 0));
    expect(stats.min).toBe(Math.min(...values));
    expect(stats.max).toBe(Math.max(...values));
  });

  it('after very many deletes the positions are rebuilt and pages stay exact', async () => {
    const path = join(tmp, 'big.csv');
    writeFileSync(path, 'id,amount\n' + Array.from({ length: 12_000 }, (_, i) => `${i},${(i * 37) % 101}`).join('\n') + '\n');
    await tm.loadTable(vscode.Uri.file(path) as any, 'big');
    const p = (offset: number, limit: number) => tm.getDataPage('big', { ...params({ columnIndex: 1, direction: 'asc' }), offset, limit });
    const all = await p(0, 20_000);
    const spy = vi.spyOn(engine, 'query');
    await tm.deleteRows('big', all.rowids.filter((_, i) => i % 6 !== 0).slice(0, 6_000)); // 6000 gaps: kept
    expect(spy.mock.calls.filter(c => /CREATE TEMP TABLE "__view_/.test(String(c[0])))).toEqual([]);
    await tm.deleteRows('big', all.rowids.filter((_, i) => i % 6 !== 0).slice(6_000)); // 10000 gaps: kept
    expect(spy.mock.calls.filter(c => /CREATE TEMP TABLE "__view_/.test(String(c[0])))).toEqual([]);
    await tm.deleteRows('big', all.rowids.filter((_, i) => i % 6 === 0).slice(0, 5)); // beyond: rebuilt
    expect(spy.mock.calls.filter(c => /CREATE TEMP TABLE "__view_/.test(String(c[0]))).length).toBe(1);
    spy.mockRestore();

    const rest = await engine.query(`SELECT CAST(id AS VARCHAR), CAST(amount AS VARCHAR) FROM big ORDER BY amount ASC NULLS LAST, "__duckcsv_row_pos"`);
    expect(rest.rows.length).toBe(12_000 - 10_005);
    const pages = [...(await p(0, 1000)).rows, ...(await p(1000, 1000)).rows];
    expect(pages).toEqual(rest.rows);
    await tm.addRow('big');
    expect((await p(1995, 10)).rows.length).toBe(1); // the appended row, right after the others
  });

  describe('performance contract', () => {
    it('the view holds only positions, not a copy of the table', async () => {
      const spy = vi.spyOn(engine, 'query');
      await tm.getDataPage('data', { ...params(SORT_AMOUNT), offset: 0, limit: PAGE });
      const create = spy.mock.calls.map(c => String(c[0])).find(sql => /^CREATE TEMP TABLE "__view_/.test(sql))!;
      const view = create.match(/^CREATE TEMP TABLE "([^"]+)"/)![1];
      const cols = await engine.query(`SELECT column_name FROM information_schema.columns WHERE table_name = '${view}' ORDER BY ordinal_position`);
      expect(cols.rows.map(r => r[0])).toEqual(['__pos', '__rid', '__key']);
      spy.mockRestore();
    });

    it('view pages are read by position range, never with OFFSET', async () => {
      await tm.getDataPage('data', { ...params(SORT_AMOUNT), offset: 0, limit: PAGE });
      const spy = vi.spyOn(engine, 'query');
      await tm.getDataPage('data', { ...params(SORT_AMOUNT), offset: 4000, limit: PAGE });
      await tm.getSelectionStats('data', [2], 4000, 4500, {}, SORT_AMOUNT, '');
      const sql = spy.mock.calls.map(c => String(c[0]));
      expect(sql.some(q => /__pos >= 4000 AND __pos < 6000/.test(q))).toBe(true);
      expect(sql.filter(q => /__view_/.test(q) && /OFFSET/.test(q))).toEqual([]);
      spy.mockRestore();
    });

    it('deleting rows does not renumber the view', async () => {
      const before = await allPages(params(SORT_AMOUNT));
      const spy = vi.spyOn(engine, 'query');
      await tm.deleteRows('data', [before.rowids[10], before.rowids[20]]);
      await tm.deleteRows('data', before.rowids.slice(100, 150));
      const sql = spy.mock.calls.map(c => String(c[0]));
      expect(sql.filter(q => /^(UPDATE|CREATE TEMP TABLE) "__view_/.test(q))).toEqual([]);
      spy.mockRestore();
    });
  });
});
