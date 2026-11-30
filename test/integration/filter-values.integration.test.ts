/**
 * Integration tests: the values listed by a column's filter, 100 at a time.
 *
 * The dropdown asks for more while a page is full (100 values). An empty
 * string (frequent in Parquet files, or a cell emptied by hand) is not
 * listed: it was dropped after reading 100 values, so the first page held
 * 99, the dropdown took it for the last one, and every value after the
 * 100th could not be chosen at all.
 *
 * Every value must be reachable by paging, once, in order — whatever the
 * column's type, with NULLs and empty strings around, with quotes in values.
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

const extUri = vscode.Uri.file('/fake-extension');

describe('Filter values, page by page', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-filtervalues-'));
    vi.spyOn(vscode.window as any, 'showWarningMessage').mockImplementation(async () => undefined);
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  async function openParquet(select: string): Promise<FakeWebviewPanel> {
    const path = join(tmp, 'values.parquet');
    await engine.query(`COPY (${select}) TO '${sqlPath(path)}' (FORMAT PARQUET)`);
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
    const p = created[created.length - 1];
    await p.send({ type: 'ready' });
    expect(p.last('error')).toBeUndefined();
    tables.set(p, p.last('dataPage').data.tableName);
    return p;
  }
  const tables = new Map<FakeWebviewPanel, string>();

  /** Every value the dropdown can show: pages asked for as the dropdown does, while full */
  async function allValues(p: FakeWebviewPanel, columnIndex: number): Promise<{ values: string[]; pages: number[] }> {
    const values: string[] = [];
    const pages: number[] = [];
    let after: string | undefined;
    for (;;) {
      p.clearMessages();
      await p.send({ type: 'getColumnValues', columnIndex, afterValue: after });
      const page: string[] = p.last('columnValues').data.values;
      pages.push(page.length);
      values.push(...page);
      if (page.length < 100) { break; } // the dropdown's rule
      after = page[page.length - 1];
    }
    return { values, pages };
  }

  const expected = async (p: FakeWebviewPanel, column: string) => (await engine.query(
    `SELECT DISTINCT CAST("${column}" AS VARCHAR) AS v, "${column}" FROM "${tables.get(p)}" ` +
    `WHERE "${column}" IS NOT NULL AND CAST("${column}" AS VARCHAR) <> '' ORDER BY "${column}"`
  )).rows.map(r => r[0]);

  it('an empty string among the values: still 100 a page, every value reachable', async () => {
    const p = await openParquet(
      `SELECT i AS id, CASE WHEN i % 10 = 0 THEN '' WHEN i % 7 = 0 THEN NULL ELSE 'v' || lpad(CAST(i AS VARCHAR), 3, '0') END AS name FROM range(260) r(i)`
    );
    const { values, pages } = await allValues(p, 1);
    expect(pages[0]).toBe(100);
    expect(values).toEqual(await expected(p, 'name'));
    expect(values).not.toContain('');
    expect(new Set(values).size).toBe(values.length);
  });

  it('a CSV cell emptied by hand: the same', async () => {
    const p = await openParquet(`SELECT i AS id, 'v' || lpad(CAST(i AS VARCHAR), 3, '0') AS name FROM range(150) r(i)`);
    const page = (await p.fetchPage(0, 1))!;
    await p.send({ type: 'editCell', rowid: page.rowids[0], columnIndex: 1, value: '' });
    const { values } = await allValues(p, 1);
    expect(values.length).toBe(149);
    expect(values).toEqual(await expected(p, 'name'));
  });

  it('numbers, dates, timestamps, booleans, decimals: every value once, in order, past the first page', async () => {
    const p = await openParquet(
      `SELECT i AS id, i * 0.5 - 30 AS d, DATE '2024-01-01' + CAST(i AS INTEGER) AS day, ` +
      `TIMESTAMP '2024-01-01 00:00:00' + to_seconds(i * 3601) AS at, i % 2 = 0 AS flag, CAST(i AS DECIMAL(10,2)) / 7 AS dec ` +
      `FROM range(250) r(i)`
    );
    const columns = (await engine.query(`SELECT column_name FROM information_schema.columns WHERE table_name = '${tables.get(p)}' ORDER BY ordinal_position`)).rows.map(r => r[0]);
    for (const column of ['d', 'day', 'at', 'flag', 'dec']) {
      const { values } = await allValues(p, columns.indexOf(column));
      expect(values, column).toEqual(await expected(p, column));
    }
  });

  it("quotes, commas and other characters in the value the next page starts after", async () => {
    const names = Array.from({ length: 130 }, (_, i) => `O'Brien ${String(i).padStart(3, '0')}, "x"`);
    const p = await openParquet(`SELECT unnest([${names.map(n => `'${n.replace(/'/g, "''")}'`).join(', ')}]) AS name`);
    const { values, pages } = await allValues(p, 0);
    expect(pages).toEqual([100, 30]);
    expect(values).toEqual(await expected(p, 'name'));
  });
});
