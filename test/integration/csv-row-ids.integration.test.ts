/**
 * Integration tests: the ids and positions a CSV file's rows get on loading.
 *
 * They were numbered with row_number() OVER () while reading: that made
 * native DuckDB read the file on one thread (1M rows: 1.08 s, 0.43 s
 * without). There, rows are read first and numbered from their row ids after
 * (in file order, as before). DuckDB-WASM reads on one thread anyway (no
 * gain): it numbers them while reading.
 *
 * Real TableManager + real DuckDB worker.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush, TEST_ENGINE } from '../helpers/realEngine';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { TableManager } from '../../src/services/TableManager';

describe('Row ids of a CSV file', () => {
  let engine: DuckDbEngine;
  let tmp: string;
  let queries: string[];

  beforeEach(() => {
    engine = createRealEngine();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-csvids-'));
    queries = [];
    const query = engine.query.bind(engine);
    vi.spyOn(engine, 'query').mockImplementation(async (sql: string, ...rest: any[]) => { queries.push(sql); return query(sql, ...rest); });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  async function load(content: string) {
    const path = join(tmp, 'data.csv');
    writeFileSync(path, content);
    const tm = new TableManager(engine);
    const meta = await tm.loadTable(vscode.Uri.file(path) as any, 'data');
    const rows = (await engine.query(`SELECT "__duckcsv_row_id", "__duckcsv_row_pos", id FROM data ORDER BY rowid`)).rows;
    return { meta, rows };
  }

  it('in file order from 0, positions alike', async () => {
    const lines = Array.from({ length: 5000 }, (_, i) => `${i},name ${i}`);
    const { rows } = await load('id,name\n' + lines.join('\n') + '\n');
    expect(rows.length).toBe(5000);
    expect(rows.every(([rid, pos, id], i) => rid === String(i) && Number(pos) === i && id === String(i))).toBe(true);
  });

  it('rows that could not be read are skipped: the ids still follow the rows kept', async () => {
    const { meta, rows } = await load('id,name\n0,a\n1,b,extra\n2,c\n3,d\n');
    expect(meta.rejectedRows).toBe(1);
    expect(rows).toEqual([['0', '0', '0'], ['1', '1', '2'], ['2', '2', '3']]);
  });

  it.runIf(TEST_ENGINE === 'native')('native: the file is read without numbering it (one thread), then numbered', async () => {
    await load('id,name\n0,a\n1,b\n');
    const created = queries.filter(q => /^CREATE TABLE "data"/.test(q));
    expect(created.length).toBeGreaterThan(0);
    expect(created.every(q => !/row_number\(\)/.test(q))).toBe(true);
    expect(queries.some(q => /^UPDATE "data" SET "__duckcsv_row_id" = rowid/.test(q))).toBe(true);
  });
});
