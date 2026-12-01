/**
 * Integration tests: saving writes the rows in their displayed order, without
 * sorting more than needed.
 *
 *  - Rows still in order (nothing inserted or moved since loading): written
 *    as stored. Saving used to sort every time (CSV) — a sort of the whole
 *    table for nothing.
 *  - Rows inserted in the middle: one sort by position…
 *  - …except for a very large table: sorting copied every column, and the
 *    user's 1 GB Parquet file could not be saved after inserting a row ("Out
 *    of Memory"). Its rows are sorted in ranges of positions, written one
 *    after the other. (A UNION ALL of ranges did NOT keep its order in a
 *    Parquet file: each range is written to its own file, read in sequence.)
 *    That is DuckDB-WASM (4 GB at most); native DuckDB sorts any table in
 *    one query, spilling to disk.
 *
 * Real CsvPreviewPanel (fake webview) + real DuckDB worker.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush, TEST_ENGINE } from '../helpers/realEngine';
import { sqlPath } from '../helpers/sqlPath';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { TableManager } from '../../src/services/TableManager';
import { CSV_IN_PIECES_FROM_BYTES, SORT_IN_PIECES_FROM_BYTES } from '../../src/services/TableExporter';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';

const extUri = vscode.Uri.file('/fake-extension');
const ROWS = 3000;

describe('Saving rows in their displayed order', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let queries: string[];
  let exports: { query: string; pieces?: string[] }[];

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-saveorder-'));
    watching = false;
    vi.spyOn(vscode.window as any, 'showWarningMessage').mockImplementation(async () => undefined);
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  let watching = false;
  /** From now on, record the queries and Parquet exports (from scratch) */
  function watch(): void {
    queries = [];
    exports = [];
    if (watching) { return; }
    watching = true;
    const query = engine.query.bind(engine);
    vi.spyOn(engine, 'query').mockImplementation(async (sql: string, ...rest: any[]) => { queries.push(sql); return query(sql, ...rest); });
    const writeParquet = engine.writeParquet.bind(engine);
    vi.spyOn(engine, 'writeParquet').mockImplementation(async (q: string, path: string, o: any) => { exports.push({ query: q, pieces: o?.pieces }); return writeParquet(q, path, o); });
  }

  async function open(path: string): Promise<FakeWebviewPanel> {
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
    const p = created[created.length - 1];
    await p.send({ type: 'ready' });
    expect(p.last('error')).toBeUndefined();
    return p;
  }

  function csvFile(bom = false): string {
    const path = join(tmp, 'rows.csv');
    writeFileSync(path, (bom ? '﻿' : '') + 'id,name\n' + Array.from({ length: ROWS }, (_, i) => `${i},name ${i}`).join('\n') + '\n');
    return path;
  }

  /** Delete every 3rd row; insert rows below rows 0, 1500 and 2998 (in that order of positions) */
  async function editInTheMiddle(p: FakeWebviewPanel): Promise<void> {
    const all = (await p.fetchPage(0, ROWS))!;
    await p.send({ type: 'deleteRows', rowids: all.rowids.filter((_, i) => i % 3 === 2) });
    for (const at of [1500, 0, 2998]) {
      await p.send({ type: 'addRowAt', rowid: all.rowids[at], position: 'below' });
      // the new row: the only one still empty (each is named right after it is added)
      const page = (await p.fetchPage(0, ROWS + 10))!;
      const index = page.rows.findIndex(r => r.every(cell => cell === ''));
      await p.send({ type: 'editCell', rowid: page.rowids[index], columnIndex: 1, value: `new after ${at}` });
    }
  }

  function expectedIds(): string[] {
    const ids: string[] = [];
    for (let i = 0; i < ROWS; i++) {
      if (i % 3 === 2) { continue; }
      ids.push(String(i));
      if (i === 0 || i === 1500 || i === 2998) { ids.push(''); }
    }
    return ids;
  }

  const csvIds = (path: string) => readFileSync(path, 'utf8').replace(/^﻿/, '').trimEnd().split('\n').slice(1).map(l => l.split(',')[0]);

  it('rows still in order are written as stored: no sort (CSV and Parquet)', async () => {
    const path = csvFile();
    const p = await open(path);
    const all = (await p.fetchPage(0, ROWS))!;
    await p.send({ type: 'deleteRows', rowids: all.rowids.filter((_, i) => i % 3 === 2) });
    await p.send({ type: 'editCell', rowid: all.rowids[0], columnIndex: 1, value: 'edited' });
    watch();
    await p.send({ type: 'save' });
    expect(queries.filter(q => q.startsWith('COPY'))).toHaveLength(1);
    expect(queries.filter(q => q.startsWith('COPY')).join('')).not.toMatch(/ORDER BY/);
    expect(csvIds(path)).toEqual(expectedIds().filter(id => id !== ''));

    const parquet = join(tmp, 'rows.parquet');
    await engine.query(`COPY (SELECT * FROM read_csv_auto('${sqlPath(path)}')) TO '${sqlPath(parquet)}' (FORMAT PARQUET)`);
    const pq = await open(parquet);
    const rows = (await pq.fetchPage(0, 3))!;
    await pq.send({ type: 'deleteRows', rowids: [rows.rowids[1]] });
    watch();
    await pq.send({ type: 'save' });
    expect(exports).toHaveLength(1);
    expect(exports[0].query).not.toMatch(/ORDER BY/);
    expect(exports[0].pieces).toBeUndefined();
  });

  /** Native DuckDB: one query, sorting when the rows aren't in order (no pieces) */
  const native = TEST_ENGINE === 'native';

  it('a very large table in order is written to CSV in pieces of rows, as stored (no sort)', async () => {
    // DuckDB-WASM holds a whole CSV file in memory while writing it: the user's
    // 1 GB Parquet file could not be saved as CSV ("failed to re-allocate block of 1073741824 bytes")
    const path = csvFile(true);
    const p = await open(path);
    const all = (await p.fetchPage(0, ROWS))!;
    await p.send({ type: 'deleteRows', rowids: all.rowids.filter((_, i) => i % 3 === 2) });
    await p.send({ type: 'editCell', rowid: all.rowids[0], columnIndex: 1, value: 'edited' });
    vi.spyOn(TableManager.prototype, 'loadedBytes').mockReturnValue(20 * CSV_IN_PIECES_FROM_BYTES);
    watch();
    await p.send({ type: 'save' });
    expect(p.last('error')).toBeUndefined();
    const copies = queries.filter(q => q.startsWith('COPY'));
    if (native) {
      expect(copies).toHaveLength(1);
      expect(copies[0]).not.toMatch(/ORDER BY|WHERE rowid/);
    } else {
      expect(copies.length).toBeGreaterThan(3);
      expect(copies.every(q => /WHERE rowid >= \d+ AND rowid < \d+\)/.test(q) && !/ORDER BY/.test(q))).toBe(true);
    }
    const text = readFileSync(path, 'utf8');
    expect(text.startsWith('﻿id,name\n0,edited\n')).toBe(true);
    expect(text.match(/id,name/g)).toHaveLength(1);
    expect(csvIds(path)).toEqual(expectedIds().filter(id => id !== ''));
    expect(readdirSync(tmp).filter(f => f.includes('.part'))).toEqual([]);
  });

  it('rows inserted in the middle of a table of ordinary size: one sort', async () => {
    const path = csvFile();
    const p = await open(path);
    await editInTheMiddle(p);
    watch();
    await p.send({ type: 'save' });
    const copies = queries.filter(q => q.startsWith('COPY'));
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatch(/ORDER BY/);
    expect(csvIds(path)).toEqual(expectedIds());
  });

  it('a very large table is sorted in ranges, written one after the other: CSV (header once, BOM kept)', async () => {
    const path = csvFile(true);
    const p = await open(path);
    await editInTheMiddle(p);
    vi.spyOn(TableManager.prototype, 'loadedBytes').mockReturnValue(20 * SORT_IN_PIECES_FROM_BYTES); // a few hundred rows a piece
    watch();
    await p.send({ type: 'save' });
    const copies = queries.filter(q => q.startsWith('COPY'));
    if (native) {
      expect(copies).toHaveLength(1);
      expect(copies[0]).toMatch(/ORDER BY/);
    } else {
      expect(copies.length).toBeGreaterThan(3);
      expect(copies.every(q => /WHERE .* ORDER BY/.test(q))).toBe(true);
    }
    const text = readFileSync(path, 'utf8');
    expect(text.startsWith('﻿id,name\n')).toBe(true);
    expect(text.match(/id,name/g)).toHaveLength(1);
    expect(csvIds(path)).toEqual(expectedIds());
    expect(readFileSync(path, 'utf8')).toContain('\n,new after 1500\n');
    expect(queries.filter(q => /CHECKPOINT/i.test(q))).toEqual([]);
    // no piece left behind
    expect(readdirSync(tmp).filter(f => f.includes('.part'))).toEqual([]);
  });

  it('a very large Parquet file: the same, with every column type as a single sort writes it', async () => {
    const source = join(tmp, 'typed.parquet');
    await engine.query(
      `COPY (SELECT i AS id, 'name ' || i AS name, i * 1.5 AS amount, CAST(i AS DECIMAL(18,3)) AS price, ` +
      `DATE '2024-01-01' + CAST(i % 300 AS INTEGER) AS day, TIMESTAMP '2024-01-01 10:00:00' + to_seconds(i) AS at, ` +
      `i % 2 = 0 AS flag, [i, i + 1] AS nums, {'a': i, 'b': 'x' || i} AS rec, MAP {'k': i} AS m ` +
      `FROM range(${ROWS}) r(i)) TO '${sqlPath(source)}' (FORMAT PARQUET, COMPRESSION ZSTD)`
    );
    const single = join(tmp, 'single.parquet');
    const pieces = join(tmp, 'pieces.parquet');
    for (const [target, big] of [[single, false], [pieces, true]] as const) {
      writeFileSync(target, readFileSync(source));
      const p = await open(target);
      await editInTheMiddle(p);
      vi.spyOn(TableManager.prototype, 'loadedBytes').mockReturnValue(big ? 20 * SORT_IN_PIECES_FROM_BYTES : 1000);
      watch();
      await p.send({ type: 'save' });
      expect(p.last('error')).toBeUndefined();
      expect(exports).toHaveLength(1);
      if (big && !native) { expect(exports[0].pieces!.length).toBeGreaterThan(3); } else { expect(exports[0].pieces).toBeUndefined(); }
      vi.mocked(TableManager.prototype.loadedBytes).mockRestore();
      p.dispose();
      await flush(engine);
    }
    const describe = async (file: string) => (await engine.query(`DESCRIBE SELECT * FROM read_parquet('${sqlPath(file)}')`)).rows.map(r => `${r[0]} ${r[1]}`);
    expect(await describe(pieces)).toEqual(await describe(single));
    const all = async (file: string) => (await engine.query(`SELECT * FROM read_parquet('${sqlPath(file)}', file_row_number = true) ORDER BY file_row_number`)).rows;
    const fromPieces = await all(pieces);
    expect(fromPieces).toEqual(await all(single));
    expect(fromPieces.map(r => r[0])).toEqual(expectedIds());
    const compression = await engine.query(`SELECT DISTINCT compression FROM parquet_metadata('${sqlPath(pieces)}')`);
    expect(compression.rows.map(r => r[0])).toEqual(['ZSTD']);
  });
});
