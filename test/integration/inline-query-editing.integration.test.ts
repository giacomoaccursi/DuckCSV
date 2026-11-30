/**
 * Integration tests: editing cells while an inline query result is shown.
 *
 * The webview shows the query RESULT but edits are applied to the panel's FILE
 * table using the result's coordinates (rowid + column index). These tests
 * check two invariants that must hold whatever editing policy is chosen
 * (read-only results, or editing only when the mapping is certain):
 *
 *  1. An edit never changes a cell other than the one the user clicked.
 *     (Changing that cell, or nothing at all, are both acceptable.)
 *  2. What the user sees is what gets saved, also after re-sorting.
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

const PEOPLE = [
  ['id', 'name', 'city'],
  ['1', 'Alice', 'Rome'],
  ['2', 'Bob', 'Milan'],
  ['3', 'Carol', 'Turin'],
];
const toCsv = (grid: string[][]) => grid.map(r => r.join(',')).join('\n') + '\n';
const parseCsv = (text: string) => text.trimEnd().split('\n').map(l => l.split(','));

/** A cell of the FILE, identified by the person's id (stable) and a column name. */
interface FileCell { id: string; column: string }

describe('Editing an inline query result', () => {
  let engine: DuckDbEngine;
  let services: any;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let peoplePath: string;
  let p: FakeWebviewPanel;

  beforeEach(async () => {
    engine = createRealEngine();
    services = { engine, queryHistory: new QueryHistoryService(fakeMemento()) };
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-inline-edit-'));
    peoplePath = join(tmp, 'people.csv');
    writeFileSync(peoplePath, toCsv(PEOPLE));
    p = await openPreview(peoplePath);
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  // ─── Helpers ─────────────────────────────────────────────────────────────

  async function openPreview(path: string): Promise<FakeWebviewPanel> {
    CsvPreviewPanel.createOrShow(extUri, services, vscode.Uri.file(path) as any, 1 as any);
    const panel = created[created.length - 1];
    await panel.send({ type: 'ready' });
    expect(panel.last('error')).toBeUndefined();
    return panel;
  }

  const tableOf = (panel: FakeWebviewPanel): string => panel.last('dataPage').data.tableName;

  async function runInline(sql: string): Promise<{ headers: string[]; rows: string[][]; rowids: number[] }> {
    await p.send({ type: 'executeQuery', sql, mode: 'inline' });
    expect(p.last('queryError')).toBeUndefined();
    const page = p.last('dataPage').data;
    expect(page.isQueryResult).toBe(true);
    const fetched = (await p.fetchPage())!;
    return { headers: page.headers, rows: fetched.rows, rowids: fetched.rowids };
  }

  /**
   * Edit a cell of the displayed result exactly like the webview does:
   * it sends the rowid of the displayed row and the column index in the RESULT.
   */
  async function editResultCell(
    result: { headers: string[]; rows: string[][]; rowids: number[] },
    rowIndex: number, columnName: string, value: string
  ): Promise<void> {
    const columnIndex = result.headers.indexOf(columnName);
    expect(columnIndex).toBeGreaterThanOrEqual(0);
    await p.send({ type: 'editCell', rowid: result.rowids[rowIndex], columnIndex, value });
  }

  async function saveAndRead(): Promise<string[][]> {
    await p.send({ type: 'save' });
    return parseCsv(readFileSync(peoplePath, 'utf8'));
  }

  /** Cells of the saved file that differ from the original, as id/column pairs. */
  function changedCells(saved: string[][]): FileCell[] {
    const [header, ...origRows] = PEOPLE;
    const [savedHeader, ...savedRows] = saved;
    expect(savedHeader).toEqual(header);
    expect(savedRows).toHaveLength(origRows.length);
    const changes: FileCell[] = [];
    origRows.forEach((orig, r) => {
      orig.forEach((value, c) => {
        if (savedRows[r][c] !== value) { changes.push({ id: orig[0], column: header[c] }); }
      });
    });
    return changes;
  }

  /** Invariant 1: nothing changed except (possibly) the clicked cell. */
  function expectOnlyChanged(saved: string[][], allowed: FileCell | null): void {
    const changes = changedCells(saved);
    const unexpected = changes.filter(c => !allowed || c.id !== allowed.id || c.column !== allowed.column);
    expect(unexpected, `unexpected cells changed in the file: ${JSON.stringify(unexpected)}`).toEqual([]);
  }

  // ─── Displaying the result ───────────────────────────────────────────────

  describe('queries that do not start with SELECT are displayed', () => {
    const shapes: [string, (t: string) => string][] = [
      ['WITH (CTE)', t => `WITH x AS (SELECT * FROM "${t}" WHERE id >= 2) SELECT name FROM x ORDER BY name`],
      ['leading comment', t => `-- only some people\nSELECT name FROM "${t}" WHERE id >= 2 ORDER BY name`],
      ['parenthesized', t => `(SELECT name FROM "${t}" WHERE id >= 2 ORDER BY name)`],
      ['FROM-first syntax', t => `FROM "${t}" SELECT name WHERE id >= 2 ORDER BY name`],
    ];

    for (const [label, sql] of shapes) {
      it(label, async () => {
        await p.send({ type: 'executeQuery', sql: sql(tableOf(p)), mode: 'inline' });

        expect(p.last('queryError')).toBeUndefined();
        expect(p.last('error')).toBeUndefined();
        expect(p.last('dataPage').data.isQueryResult).toBe(true);
        expect(await p.fetchRows()).toEqual([['Bob'], ['Carol']]);
      });
    }
  });

  // ─── Wrong column ────────────────────────────────────────────────────────

  describe('column mapping', () => {
    it('result columns in a different order than the file', async () => {
      const result = await runInline(`SELECT city, name FROM "${tableOf(p)}"`);
      const bob = result.rows.findIndex(r => r[1] === 'Bob');

      await editResultCell(result, bob, 'city', 'Torino');

      expectOnlyChanged(await saveAndRead(), { id: '2', column: 'city' });
    });

    it('result with a computed column before the real ones', async () => {
      const result = await runInline(`SELECT upper(name) AS shout, name, city FROM "${tableOf(p)}"`);
      const carol = result.rows.findIndex(r => r[1] === 'Carol');

      await editResultCell(result, carol, 'name', 'Caroline');

      expectOnlyChanged(await saveAndRead(), { id: '3', column: 'name' });
    });

    it('editing a computed column never changes the file', async () => {
      const result = await runInline(`SELECT upper(name) AS shout, name, city FROM "${tableOf(p)}"`);

      await editResultCell(result, 0, 'shout', 'HELLO');

      expectOnlyChanged(await saveAndRead(), null);
    });
  });

  // ─── Wrong row ───────────────────────────────────────────────────────────

  describe('row mapping', () => {
    it('GROUP BY result (rowid injection fails, falls back to result row numbers)', async () => {
      const result = await runInline(
        `SELECT city, count(*) AS n FROM "${tableOf(p)}" GROUP BY city ORDER BY city DESC`
      );
      const milan = result.rows.findIndex(r => r[0] === 'Milan'); // 3rd row of the result

      await editResultCell(result, milan, 'city', 'Milano');

      // An aggregate row maps to no single file row: at most Bob's city may change
      expectOnlyChanged(await saveAndRead(), { id: '2', column: 'city' });
    });

    it('CTE (the query does not start with SELECT, so no rowid is injected)', async () => {
      const result = await runInline(
        `WITH x AS (SELECT * FROM "${tableOf(p)}" WHERE id >= 2) SELECT * FROM x`
      );
      const carol = result.rows.findIndex(r => r[1] === 'Carol');

      await editResultCell(result, carol, 'name', 'Caroline');

      expectOnlyChanged(await saveAndRead(), { id: '3', column: 'name' });
    });

    it('SELECT DISTINCT (rowid injection fails)', async () => {
      const result = await runInline(`SELECT DISTINCT city FROM "${tableOf(p)}" ORDER BY city DESC`);
      const milan = result.rows.findIndex(r => r[0] === 'Milan');

      await editResultCell(result, milan, 'city', 'Milano');

      expectOnlyChanged(await saveAndRead(), { id: '2', column: 'city' });
    });

    it('query on a table of another panel never changes this file', async () => {
      const tagsPath = join(tmp, 'tags.csv');
      writeFileSync(tagsPath, 'id,name,city\n9,Zed,Paris\n8,Yan,Oslo\n7,Xia,Lima\n');
      const other = await openPreview(tagsPath);

      const result = await runInline(`SELECT * FROM "${tableOf(other)}"`);
      await editResultCell(result, 1, 'name', 'Changed');

      expectOnlyChanged(await saveAndRead(), null);
    });

    it('JOIN with a table of another panel', async () => {
      const tagsPath = join(tmp, 'tags.csv');
      writeFileSync(tagsPath, 'id,tag\n3,vip\n1,new\n');
      const other = await openPreview(tagsPath);

      const result = await runInline(
        `SELECT name, tag FROM "${tableOf(p)}" JOIN "${tableOf(other)}" USING (id) ORDER BY name DESC`
      );
      const alice = result.rows.findIndex(r => r[0] === 'Alice'); // 2nd row of the result

      await editResultCell(result, alice, 'name', 'Alicia');

      expectOnlyChanged(await saveAndRead(), { id: '1', column: 'name' });
    });
  });

  // ─── Control: the mapping is exact ───────────────────────────────────────

  describe('control cases (mapping is exact)', () => {
    it('SELECT * with a WHERE', async () => {
      const result = await runInline(`SELECT * FROM "${tableOf(p)}" WHERE id >= 2`);
      const carol = result.rows.findIndex(r => r[1] === 'Carol');

      await editResultCell(result, carol, 'name', 'Caroline');

      expectOnlyChanged(await saveAndRead(), { id: '3', column: 'name' });
    });
  });

  // ─── What you see is what you save ───────────────────────────────────────

  describe('displayed values match saved values', () => {
    it('after editing and re-sorting the result', async () => {
      const result = await runInline(`SELECT * FROM "${tableOf(p)}"`);
      const bob = result.rows.findIndex(r => r[1] === 'Bob');
      await editResultCell(result, bob, 'name', 'Bobby');

      // Re-sort the result: the view is rebuilt from the query result
      await p.send({ type: 'sort', columnIndex: 0, direction: 'asc' });
      const shown = (await p.fetchRows())!;
      const shownBob = shown.find(r => r[0] === '2')!;

      const saved = await saveAndRead();
      const savedBob = saved.find(r => r[0] === '2')!;
      expect(shownBob[1]).toBe(savedBob[1]);
    });
  });
});
