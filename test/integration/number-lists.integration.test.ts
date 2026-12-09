/**
 * Integration tests: lists of numbers (a Parquet column INTEGER[], DOUBLE[]...)
 * are not numbers. The column profile and the selection's statistics summed
 * them as numbers: DuckDB refused (no sum of a list), so the profile failed
 * and the selection showed no statistics, not even for its numeric columns.
 *
 * Real CsvPreviewPanel (fake webview) + real DuckDB worker.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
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

const READINGS = `SELECT * FROM (VALUES
  (1, [1, 2, 3], [1.5, 2.25]::DECIMAL(10,2)[], [DATE '2024-01-01'], 10.5),
  (2, [], []::DECIMAL(10,2)[], [], 20),
  (3, NULL, NULL, NULL, NULL)
) v(id, nums, amounts, days, price)`;

describe('Lists of numbers', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let path: string;

  beforeEach(async () => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-number-lists-'));
    path = join(tmp, 'readings.parquet');
    await engine.query(`COPY (${READINGS}) TO '${path.replace(/\\/g, '/')}' (FORMAT PARQUET)`);
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  async function open(): Promise<FakeWebviewPanel> {
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
    const p = created[created.length - 1];
    await p.send({ type: 'ready' });
    expect(p.last('error')).toBeUndefined();
    return p;
  }

  it.each([[1, 'nums'], [2, 'amounts'], [3, 'days']])('the profile of a list column (%s, %s) opens', async (columnIndex) => {
    const p = await open();
    await p.send({ type: 'profileColumn', columnIndex });
    expect(p.last('error')).toBeUndefined();
  });

  it('the selection\'s statistics are those of its numbers; its lists of numbers are left out', async () => {
    const p = await open();
    await p.send({ type: 'selectionStats', columns: [0, 1, 2, 3, 4], startRow: 0, endRow: 2 });
    expect(p.last('error')).toBeUndefined();
    expect(p.last('selectionStatsResult')?.data).toMatchObject({ count: 15, hasNumeric: true, sum: 36.5, min: 1, max: 20 });
  });

  it('only lists of numbers selected: a count, no sum', async () => {
    const p = await open();
    await p.send({ type: 'selectionStats', columns: [1, 2], startRow: 0, endRow: 2 });
    expect(p.last('selectionStatsResult')?.data).toEqual({ count: 6, hasNumeric: false });
  });
});
