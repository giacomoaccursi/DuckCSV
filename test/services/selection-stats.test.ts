/**
 * Tests for selection stats — verifies that backend SQL correctly computes
 * count, sum, avg, min, max for column selections, including edge cases
 * with NULL values, empty cells, and type-widened columns.
 */

import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { join } from 'path';
import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { TableManager } from '../../src/services/TableManager';

// Fixtures in a folder of their own: written in the repository, a Parquet file
// failed the bundled-extensions test (nothing may leak there) run alongside
const FIXTURES = mkdtempSync(join(tmpdir(), 'duckcsv-selection-stats-'));
afterAll(() => rmSync(FIXTURES, { recursive: true, force: true }));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const duckdb = require('@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs');

class TestEngine {
  private db: any;
  private conn: any;

  async init() {
    const DUCKDB_DIST = join(__dirname, '..', '..', 'node_modules', '@duckdb', 'duckdb-wasm', 'dist');
    const DUCKDB_BUNDLES = {
      mvp: {
        mainModule: join(DUCKDB_DIST, 'duckdb-mvp.wasm'),
        mainWorker: join(DUCKDB_DIST, 'duckdb-node-mvp.worker.cjs'),
      },
      eh: {
        mainModule: join(DUCKDB_DIST, 'duckdb-eh.wasm'),
        mainWorker: join(DUCKDB_DIST, 'duckdb-node-eh.worker.cjs'),
      },
    };
    const logger = new duckdb.VoidLogger();
    this.db = await duckdb.createDuckDB(DUCKDB_BUNDLES, logger, duckdb.NODE_RUNTIME);
    await this.db.instantiate();
    this.db.open({ query: { castBigIntToDouble: true } });
    this.conn = this.db.connect();
  }

  async query(sql: string) {
    const result = this.conn.query(sql);
    const columns: string[] = result.schema.fields.map((f: any) => f.name);
    const rows: string[][] = [];
    for (let i = 0; i < result.numRows; i++) {
      const row: string[] = [];
      for (let j = 0; j < columns.length; j++) {
        const col = result.getChildAt(j);
        const val = col?.get(i);
        row.push(val === null || val === undefined ? '' : String(val));
      }
      rows.push(row);
    }
    return { columns, rows, numRows: result.numRows };
  }

  cancel() {}
  dispose() {
    if (this.conn) { this.conn.close(); this.conn = null; }
    if (this.db) { this.db.dropFiles(); this.db = null; }
  }
}

describe('Selection Stats', () => {
  let engine: TestEngine;
  let tm: TableManager;
  const csvPath = join(FIXTURES, 'test-data-sel-stats.csv');

  beforeEach(async () => {
    engine = new TestEngine();
    await engine.init();
    tm = new TableManager(engine as any);
  });

  const parquetPath = join(FIXTURES, 'test-data-sel-stats.parquet');

  afterEach(() => {
    engine.dispose();
    try { unlinkSync(csvPath); } catch {}
    try { unlinkSync(parquetPath); } catch {}
  });

  // DuckDB-WASM gives a DECIMAL's digits without its scale: 1.25 read as 125,
  // a selection of prices (a Parquet file's DECIMAL) summed 100 times too much
  it('DECIMAL columns: the values, not their digits (1.25, not 125)', async () => {
    await engine.query(
      `COPY (SELECT 'A' AS name, CAST(1.25 AS DECIMAL(10,2)) AS price UNION ALL SELECT 'B', 2.50 UNION ALL SELECT 'C', NULL) ` +
      `TO '${parquetPath.replace(/\\/g, '/')}' (FORMAT PARQUET)`
    );
    await tm.loadTable({ fsPath: parquetPath } as any, 'test');
    const stats = await tm.getSelectionStats('test', [1], 0, 2, {}, { columnIndex: -1, direction: 'none' }, '');
    expect(stats).toMatchObject({ count: 3, hasNumeric: true, sum: 3.75, avg: 1.875, min: 1.25, max: 2.5 });
  });

  it('computes sum/avg/min/max on a BIGINT column', async () => {
    writeFileSync(csvPath, 'name,value\nA,10\nB,20\nC,30\nD,40\nE,50\n');
    const uri = { fsPath: csvPath } as any;
    await tm.loadTable(uri, 'test');

    const stats = await tm.getSelectionStats('test', [1], 0, 4, {}, { columnIndex: -1, direction: 'none' }, '');
    expect(stats.count).toBe(5);
    expect(stats.hasNumeric).toBe(true);
    expect(stats.sum).toBe(150);
    expect(stats.avg).toBe(30);
    expect(stats.min).toBe(10);
    expect(stats.max).toBe(50);
  });

  it('handles NULL values in numeric column', async () => {
    writeFileSync(csvPath, 'name,value\nA,10\nB,\nC,30\nD,\nE,50\n');
    const uri = { fsPath: csvPath } as any;
    await tm.loadTable(uri, 'test');

    const stats = await tm.getSelectionStats('test', [1], 0, 4, {}, { columnIndex: -1, direction: 'none' }, '');
    expect(stats.count).toBe(5); // 5 cells total (including NULLs)
    expect(stats.hasNumeric).toBe(true);
    expect(stats.sum).toBe(90); // 10 + 30 + 50
    expect(stats.avg).toBe(30); // 90 / 3 non-null
    expect(stats.min).toBe(10);
    expect(stats.max).toBe(50);
  });

  it('handles column after editing cell to empty (stays BIGINT with NULL)', async () => {
    writeFileSync(csvPath, 'name,value\nA,10\nB,20\nC,30\n');
    const uri = { fsPath: csvPath } as any;
    await tm.loadTable(uri, 'test');

    // Editing a BIGINT cell to empty → becomes NULL, type stays BIGINT
    await tm.updateCell('test', 1, 1, '');

    const stats = await tm.getSelectionStats('test', [1], 0, 2, {}, { columnIndex: -1, direction: 'none' }, '');
    expect(stats.count).toBe(3);
    expect(stats.hasNumeric).toBe(true);
    // Row 0: 10, Row 1: NULL, Row 2: 30
    expect(stats.sum).toBe(40); // 10 + 30
    expect(stats.min).toBe(10);
    expect(stats.max).toBe(30);
    expect(stats.avg).toBe(20); // 40 / 2 non-null
  });

  it('returns hasNumeric=false for text-only columns', async () => {
    writeFileSync(csvPath, 'name,city\nAlice,Rome\nBob,Milan\n');
    const uri = { fsPath: csvPath } as any;
    await tm.loadTable(uri, 'test');

    const stats = await tm.getSelectionStats('test', [0], 0, 1, {}, { columnIndex: -1, direction: 'none' }, '');
    expect(stats.count).toBe(2);
    expect(stats.hasNumeric).toBe(false);
    expect(stats.sum).toBeUndefined();
  });

  it('respects row range (partial selection)', async () => {
    writeFileSync(csvPath, 'name,value\nA,10\nB,20\nC,30\nD,40\nE,50\n');
    const uri = { fsPath: csvPath } as any;
    await tm.loadTable(uri, 'test');

    // Select only rows 1-3 (B=20, C=30, D=40)
    const stats = await tm.getSelectionStats('test', [1], 1, 3, {}, { columnIndex: -1, direction: 'none' }, '');
    expect(stats.count).toBe(3);
    expect(stats.sum).toBe(90);
    expect(stats.avg).toBe(30);
    expect(stats.min).toBe(20);
    expect(stats.max).toBe(40);
  });

  it('respects active sort when computing positional range', async () => {
    writeFileSync(csvPath, 'name,value\nA,50\nB,10\nC,40\nD,20\nE,30\n');
    const uri = { fsPath: csvPath } as any;
    await tm.loadTable(uri, 'test');

    // Sort ascending by value: 10, 20, 30, 40, 50
    // Select rows 0-2 → should be 10, 20, 30
    const stats = await tm.getSelectionStats('test', [1], 0, 2, {}, { columnIndex: 1, direction: 'asc' }, '');
    expect(stats.sum).toBe(60); // 10 + 20 + 30
    expect(stats.min).toBe(10);
    expect(stats.max).toBe(30);
  });

  it('handles all-NULL column', async () => {
    writeFileSync(csvPath, 'name,value\nA,\nB,\nC,\n');
    const uri = { fsPath: csvPath } as any;
    await tm.loadTable(uri, 'test');

    const meta = tm.getTableMeta('test');
    // DuckDB infers VARCHAR when all values are empty — no numeric stats
    const stats = await tm.getSelectionStats('test', [1], 0, 2, {}, { columnIndex: -1, direction: 'none' }, '');
    expect(stats.count).toBe(3);
    // If DuckDB inferred VARCHAR (all empty), hasNumeric is false
    // If it inferred BIGINT (with NULLs), hasNumeric is true but sum/avg undefined
    if (meta?.columnTypes[1] === 'VARCHAR') {
      expect(stats.hasNumeric).toBe(false);
    } else {
      expect(stats.hasNumeric).toBe(true);
    }
  });

  it('a numeric column empty in the selection does not make the minimum or maximum 0', async () => {
    // DuckDB's MIN/MAX of no value is NULL, read as '' — and Number('') is 0
    writeFileSync(csvPath, 'name,a,b\nA,5,\nB,7,\nC,10,\nD,1,99\n');
    await tm.loadTable({ fsPath: csvPath } as any, 'test');
    expect(tm.getTableMeta('test')!.columnTypes.slice(1)).toEqual(['BIGINT', 'BIGINT']);
    const both = await tm.getSelectionStats('test', [1, 2], 0, 2, {}, { columnIndex: -1, direction: 'none' }, '');
    expect(both).toMatchObject({ hasNumeric: true, sum: 22, min: 5, max: 10 });
    expect(both.avg).toBeCloseTo(22 / 3);
    const empty = await tm.getSelectionStats('test', [2], 0, 2, {}, { columnIndex: -1, direction: 'none' }, '');
    expect(empty).toMatchObject({ hasNumeric: true, min: undefined, max: undefined, avg: undefined });
    expect(empty.sum === undefined || empty.sum === 0).toBe(true);
  });

  it('negative numbers: the maximum is not 0 either', async () => {
    writeFileSync(csvPath, 'a,b\n-5,\n-7,\n-10,3\n');
    await tm.loadTable({ fsPath: csvPath } as any, 'test');
    const stats = await tm.getSelectionStats('test', [0, 1], 0, 1, {}, { columnIndex: -1, direction: 'none' }, '');
    expect(stats).toMatchObject({ sum: -12, min: -7, max: -5 });
  });
});
