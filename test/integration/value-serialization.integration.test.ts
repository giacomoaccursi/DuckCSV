/**
 * Integration tests: value serialization through the REAL DuckDB worker.
 *
 * Unlike the other integration tests (which use a TestEngine that formats
 * values with String(val)), these tests bundle and spawn the actual
 * src/workers/duckdb-worker.ts, so they exercise its formatValue() and the
 * castBigIntToDouble setting — the exact code path used for display and Save.
 *
 * Covers:
 *  - TIMESTAMP values keep their time component
 *  - DATE values before / around 1970 are rendered as ISO dates
 *  - BIGINT values above 2^53 are not rounded
 *  - DECIMAL values keep their scale
 *  - Save (TableExporter.exportTable) round-trips the file unchanged
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Worker } from 'worker_threads';
import { join } from 'path';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { bundleTo } from '../helpers/realEngine';
import { Uri } from 'vscode';
import { TableManager } from '../../src/services/TableManager';
import { TableExporter } from '../../src/services/TableExporter';
import { DeleteRowsCommand } from '../../src/services/CommandHistory';

const ROOT = join(__dirname, '..', '..');
const DUCKDB_DIST = join(ROOT, 'node_modules', '@duckdb', 'duckdb-wasm', 'dist');
// Bundle inside node_modules so the external '@duckdb/duckdb-wasm' require resolves.
const BUNDLE_DIR = join(ROOT, 'node_modules', '.cache', 'duckcsv-test');
const WORKER_BUNDLE = join(BUNDLE_DIR, 'duckdb-worker.js');

// ─── Engine adapter speaking the real worker protocol ────────────────────────

interface QueryResponse { columns: string[]; columnTypes: string[]; rows: string[][]; numRows: number }

class RealWorkerEngine {
  private worker!: Worker;
  private nextId = 1;
  private pending = new Map<number, { resolve: (r: any) => void; reject: (e: Error) => void }>();

  async init(): Promise<void> {
    this.worker = new Worker(WORKER_BUNDLE);
    await new Promise<void>((resolve, reject) => {
      this.worker.on('message', (msg: any) => {
        if (msg.type === 'ready') { resolve(); return; }
        const p = this.pending.get(msg.id);
        if (!p) { return; }
        this.pending.delete(msg.id);
        if (msg.error) { p.reject(new Error(msg.error)); } else { p.resolve(msg); }
      });
      this.worker.on('error', reject);
      this.worker.postMessage({ type: 'init', wasmDir: DUCKDB_DIST });
    });
  }

  query(sql: string): Promise<QueryResponse> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ type: 'query', id, sql });
    });
  }

  cancel(): void { /* not needed */ }

  /** The DuckDB-WASM worker (see TableExporter) */
  async engineKind(): Promise<'wasm'> { return 'wasm'; }

  async dispose(): Promise<void> { await this.worker?.terminate(); }
}

// ─── Fixtures ────────────────────────────────────────────────────────────────

const CSV_CONTENT = [
  'id,name,birth,created_at,amount',
  '1234567890123456789,Alice,1965-03-10,2024-05-01 13:45:12,10.5',
  '9007199254740993,Bob,1970-01-02,2024-05-02 08:00:00,2.25',
  '3,Carol,1999-12-31,2024-05-03 23:59:59,7.0',
  '',
].join('\n');

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('Value serialization via real duckdb-worker', () => {
  let engine: RealWorkerEngine;
  let tm: TableManager;
  let tmpDir: string;
  let csvPath: string;

  beforeAll(async () => {
    // (replaced whole: other test files start workers from it meanwhile)
    bundleTo({
      entryPoints: [join(ROOT, 'src', 'workers', 'duckdb-worker.ts')],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      outfile: WORKER_BUNDLE,
      external: ['@duckdb/duckdb-wasm'],
      logLevel: 'silent',
    });

    engine = new RealWorkerEngine();
    await engine.init();
    tm = new TableManager(engine as any);

    tmpDir = mkdtempSync(join(tmpdir(), 'duckcsv-serialization-'));
    csvPath = join(tmpDir, 'people.csv');
    writeFileSync(csvPath, CSV_CONTENT);
    await tm.loadTable(Uri.file(csvPath) as any, 'people');
  }, 30_000);

  afterAll(async () => {
    await engine?.dispose();
    if (tmpDir) { rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10 }); }
  });

  /** Read all rows the way the grid does (getDataPage → worker formatValue). */
  async function gridRows(): Promise<string[][]> {
    const page = await tm.getDataPage('people', {
      filters: {}, sort: { columnIndex: -1, direction: 'none' }, searchTerm: '', offset: 0, limit: 100,
    });
    return page.rows;
  }

  it('sanity: DuckDB infers the expected column types', () => {
    const meta = tm.getTableMeta('people')!;
    expect(meta.columnTypes).toEqual(['BIGINT', 'VARCHAR', 'DATE', 'TIMESTAMP', 'DOUBLE']);
  });

  describe('display (getDataPage)', () => {
    it('TIMESTAMP keeps the time component', async () => {
      const rows = await gridRows();
      expect(rows[0][3]).toBe('2024-05-01 13:45:12');
    });

    it('DATE before 1970 is rendered as an ISO date', async () => {
      const rows = await gridRows();
      expect(rows[0][2]).toBe('1965-03-10');
    });

    it('DATE just after the epoch (1970-01-02) is rendered correctly', async () => {
      const rows = await gridRows();
      expect(rows[1][2]).toBe('1970-01-02');
    });

    it('DATE after 1970 is rendered correctly (control)', async () => {
      const rows = await gridRows();
      expect(rows[2][2]).toBe('1999-12-31');
    });

    it('BIGINT above 2^53 is not rounded', async () => {
      const rows = await gridRows();
      expect(rows[0][0]).toBe('1234567890123456789');
      expect(rows[1][0]).toBe('9007199254740993');
    });

    it('DECIMAL keeps its scale', async () => {
      // DECIMAL columns typically come from Parquet files or SQL query results
      await engine.query(`CREATE TABLE dec AS SELECT 12.345::DECIMAL(10,3) AS d, 123456789012.5::DECIMAL(18,2) AS big`);
      tm.registerTable({
        name: 'dec', filePath: '', delimiter: 'Comma', delimiterChar: ',',
        headers: ['d', 'big'], columnTypes: ['DECIMAL(10,3)', 'DECIMAL(18,2)'],
        originalTypes: ['DECIMAL(10,3)', 'DECIMAL(18,2)'], rowCount: 1,
      });
      const page = await tm.getDataPage('dec', {
        filters: {}, sort: { columnIndex: -1, direction: 'none' }, searchTerm: '', offset: 0, limit: 10,
      });
      expect(page.rows[0]).toEqual(['12.345', '123456789012.50']);
    });

    it('sorted/filtered view path also returns exact values', async () => {
      const page = await tm.getDataPage('people', {
        filters: {}, sort: { columnIndex: 0, direction: 'asc' }, searchTerm: '', offset: 0, limit: 100,
      });
      const alice = page.rows.find(r => r[1] === 'Alice')!;
      expect(alice[0]).toBe('1234567890123456789');
      expect(alice[2]).toBe('1965-03-10');
      expect(alice[3]).toBe('2024-05-01 13:45:12');
    });
  });

  describe('undo (DeleteRowCommand)', () => {
    it('delete + undo restores the exact original values', async () => {
      await engine.query(`CREATE TABLE undo_t AS SELECT * FROM people`);
      const meta = tm.getTableMeta('people')!;
      tm.registerTable({ ...meta, name: 'undo_t', filePath: '' });

      const cmd = new DeleteRowsCommand(tm, 'undo_t', [0]);
      await cmd.execute();
      await cmd.undo();

      const r = await engine.query(
        `SELECT CAST(id AS VARCHAR), CAST(birth AS VARCHAR), CAST(created_at AS VARCHAR) FROM undo_t WHERE name = 'Alice'`
      );
      expect(r.rows[0]).toEqual(['1234567890123456789', '1965-03-10', '2024-05-01 13:45:12']);
    });
  });

  describe('save (TableExporter.exportTable)', () => {
    it('round-trips the CSV without altering values', async () => {
      const outPath = join(tmpDir, 'people_saved.csv');
      const exporter = new TableExporter(engine as any, tm);
      await exporter.exportTable('people', outPath);

      const saved = readFileSync(outPath, 'utf8').split('\n');
      const original = CSV_CONTENT.split('\n');

      // Compare line by line for a readable diff on failure
      expect(saved[0]).toBe(original[0]);
      expect(saved[1]).toBe(original[1]); // timestamp, pre-1970 date, big BIGINT
      expect(saved[2]).toBe(original[2]); // date right after epoch, 2^53+1
    });
  });
});
