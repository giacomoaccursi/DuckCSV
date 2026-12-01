/**
 * DuckDB Worker — runs DuckDB WASM in a separate thread.
 *
 * Receives query requests from the main thread, executes them,
 * and sends back serialized results. The main thread stays free.
 */

import { parentPort } from 'worker_threads';
import { join } from 'path';
import { copyFileSync, linkSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { bundledExtensionNames, seedExtensionCache } from './bundledExtensions';
import { fixOpenFileAbove2GB } from './duckdbWasmPatches';

const duckdb = require('@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs');

// ─── Types ───────────────────────────────────────────────────────────────────

interface QueryRequest {
  id: number;
  type: 'query';
  sql: string;
}

interface QueryResponse {
  id: number;
  type: 'result';
  columns: string[];
  columnTypes: string[];
  rows: string[][];
  numRows: number;
  error?: string;
}

interface InitRequest {
  type: 'init';
  wasmDir: string;
  /** Bundled extensions (<dir>/<version>/<platform>/*.wasm); see bundledExtensions.ts */
  extensionsDir?: string;
  /** Private directory used as the extension cache home (no writes to ~/.duckdb) */
  cacheDir?: string;
  /** Override the extension repository (tests use an unreachable one to prove offline use) */
  extensionRepository?: string;
}

interface InitResponse {
  type: 'ready';
  /** Extensions served from the bundled files (never downloaded), e.g. ["icu","json","parquet"] */
  bundledExtensions: string[];
}

interface ExportParquetRequest {
  id: number;
  type: 'exportParquet';
  /** SELECT producing the rows/columns to export (the caller chooses columns and order) */
  query: string;
  /** How to write the file (kept from the Parquet file being saved, see TableManager.ParquetWriteOptions) */
  compression: string;
  rowGroupSize?: number;
  keyValue?: [string, string][];
  /**
   * Instead of `query`: queries whose rows, one after the other, are the
   * rows to write (each sorts a small part of a large table). Each is
   * written to its own file first; the file is written from them, read in
   * sequence (which keeps their order).
   */
  pieces?: string[];
}

const PARQUET_CODECS = new Set(['UNCOMPRESSED', 'SNAPPY', 'GZIP', 'ZSTD', 'LZ4', 'LZ4_RAW', 'BROTLI']);

interface DropFileRequest {
  id: number;
  type: 'dropFile';
  path: string;
}

interface CountStatementsRequest {
  id: number;
  type: 'countStatements';
  sql: string;
}

interface CompactRequest {
  id: number;
  type: 'compact';
  /** Compact only when DuckDB holds at least this many bytes */
  minBytes: number;
  /** Bytes each table took when loaded (uncompressed), by name */
  tableBytes: Record<string, number>;
  /** Don't compact if an insert into a table would then decompress more than this */
  maxRegroupBytes: number;
}

/** Rows per row group (DuckDB's default; an insert decompresses the last one). */
const ROW_GROUP_ROWS = 122880;

type WorkerMessage = QueryRequest | InitRequest | ExportParquetRequest | DropFileRequest | CountStatementsRequest | CompactRequest;

// ─── State ───────────────────────────────────────────────────────────────────

let db: any = null;
let conn: any = null;

// ─── Message Handler ─────────────────────────────────────────────────────────

parentPort?.on('message', async (msg: WorkerMessage) => {
  switch (msg.type) {
    case 'init':
      try {
        const bundledExtensions = await initialize(msg);
        parentPort?.postMessage({ type: 'ready', bundledExtensions } as InitResponse);
      } catch (err: unknown) {
        const error = err instanceof Error ? err.message : 'DuckDB initialization failed';
        parentPort?.postMessage({ type: 'initError', error });
      }
      break;

    case 'query':
      executeQuery(msg);
      break;

    case 'exportParquet':
      exportParquet(msg);
      break;

    case 'dropFile':
      dropFile(msg);
      break;

    case 'compact':
      compact(msg);
      break;

    case 'countStatements':
      countStatements(msg);
      break;
  }
});

// ─── Initialization ──────────────────────────────────────────────────────────

async function initialize(msg: InitRequest): Promise<string[]> {
  const { wasmDir, extensionsDir, cacheDir, extensionRepository } = msg;
  const bundledExtensions = useBundledExtensions(extensionsDir, cacheDir, extensionRepository);

  const DUCKDB_BUNDLES = {
    eh: {
      mainModule: join(wasmDir, 'duckdb-eh.wasm'),
      mainWorker: join(wasmDir, 'duckdb-node-eh.worker.cjs'),
    },
  };

  const logger = new duckdb.ConsoleLogger();
  db = await duckdb.createDuckDB(DUCKDB_BUNDLES, logger, duckdb.NODE_RUNTIME);
  await db.instantiate();
  // The runtime the WASM module calls is set up by instantiate()
  fixOpenFileAbove2GB((globalThis as any).DUCKDB_RUNTIME);
  db.open({ query: { castBigIntToDouble: true } });
  conn = db.connect();

  // DuckDB's file cache can't tell that a file was replaced (DuckDB-WASM under
  // Node reports no modification time): a Parquet file saved by DuckCSV then
  // failed to be read again ("Invalid data"). Every table is in memory
  // anyway, so the cache gains nothing.
  conn.query('SET enable_external_file_cache = false');

  if (extensionRepository) {
    conn.query(`SET custom_extension_repository = '${extensionRepository.replace(/'/g, "''")}'`);
  }

  // With the bundled extensions available, never auto-download any other one:
  // DuckDB-WASM blocks forever when a download fails (offline). Load the
  // bundled ones explicitly instead; anything else fails at once with a clear
  // "exists in the X extension" error.
  if (bundledExtensions.length > 0) {
    conn.query('SET autoload_known_extensions = false');
    return bundledExtensions.filter(name => {
      try {
        conn.query(`LOAD ${name}`);
        return true;
      } catch (err: unknown) {
        console.warn(`DuckCSV: could not load bundled extension ${name}`, err);
        return false;
      }
    });
  }
  return bundledExtensions;
}

/**
 * Serve the bundled extensions from a private cache instead of downloading
 * them. Best effort: on any failure DuckDB keeps its default behavior.
 * Returns the names of the extensions actually served from the bundle.
 */
function useBundledExtensions(extensionsDir?: string, cacheDir?: string, repository?: string): string[] {
  // DuckDB keeps extensions under the home folder: use the private cache, so
  // the user's ~/.duckdb is never written, also when no bundled extension is
  // available (DuckDB would download there). Must be the real 'os' module
  // object (not an ES-module copy): DuckDB-WASM calls require('os').homedir()
  // when it loads an extension. This only affects this worker thread.
  if (cacheDir) {
    const nodeOs = require('os') as typeof import('os');
    nodeOs.homedir = () => cacheDir;
  }
  if (!extensionsDir || !cacheDir) { return []; }
  try {
    const available = seedExtensionCache({ bundledDir: extensionsDir, cacheHome: cacheDir, repository });
    if (available === 0) { return []; }
    return bundledExtensionNames(extensionsDir);
  } catch (err: unknown) {
    console.warn('DuckCSV: bundled DuckDB extensions unavailable, falling back to downloads', err);
    return [];
  }
}

// ─── Query Execution ─────────────────────────────────────────────────────────

function executeQuery(msg: QueryRequest): void {
  const { id, sql } = msg;

  try {
    const result = conn.query(sql);

    const columns: string[] = result.schema.fields.map((f: any) => f.name);
    const columnTypes: string[] = result.schema.fields.map((f: any) => f.type?.toString() || '');
    const numRows = result.numRows;
    const numCols = result.numCols;

    // Serialize all result rows
    const rows: string[][] = [];

    // Pre-fetch column vectors to avoid repeated getChildAt lookups
    const columnVectors: any[] = [];
    for (let j = 0; j < numCols; j++) {
      columnVectors.push(result.getChildAt(j));
    }

    // Pre-compute date column flags to avoid toLowerCase() per cell
    const isDateCol: boolean[] = columnTypes.map(t => {
      const lower = t.toLowerCase();
      return lower.includes('date') || lower.includes('timestamp');
    });

    for (let i = 0; i < numRows; i++) {
      const row: string[] = [];
      for (let j = 0; j < numCols; j++) {
        const val = columnVectors[j]?.get(i);
        row.push(formatValue(val, isDateCol[j]));
      }
      rows.push(row);
    }

    const response: QueryResponse = { id, type: 'result', columns, columnTypes, rows, numRows };
    parentPort?.postMessage(response);
  } catch (err: unknown) {
    const error = err instanceof Error ? err.message : 'Query failed';
    const response: QueryResponse = { id, type: 'result', columns: [], columnTypes: [], rows: [], numRows: 0, error };
    parentPort?.postMessage(response);
  }
}

// ─── Value Formatting ────────────────────────────────────────────────────────

function formatValue(val: any, isDate: boolean): string {
  if (val === null || val === undefined) { return ''; }
  if (val instanceof Date) { return val.toISOString().split('T')[0]; }
  if (typeof val === 'bigint') { return val.toString(); }

  if (typeof val === 'number' && isDate) {
    const ms = val > 1e10 ? val : val * 86400000;
    const d = new Date(ms);
    if (!isNaN(d.getTime())) {
      return d.toISOString().split('T')[0];
    }
  }

  return String(val);
}

// ─── File Cache ──────────────────────────────────────────────────────────────

/**
 * Forget DuckDB's cached handle/contents for a file, so the next read sees
 * the current content on disk. Dropping a file that was never opened is a no-op.
 */
function dropFile(msg: DropFileRequest): void {
  forgetFile(msg.path);
  parentPort?.postMessage({ id: msg.id, type: 'result', columns: [], columnTypes: [], rows: [], numRows: 0 });
}

/**
 * DuckDB-WASM knows a file by the name a query used: on Windows "C:/a/b.csv"
 * (SQL gets forward slashes), which "C:\a\b.csv" doesn't drop — the file
 * stayed open (a later read saw its old content; its folder could not be
 * removed). Both spellings are dropped.
 */
function forgetFile(path: string): void {
  for (const name of new Set([path, path.replace(/\\/g, '/')])) {
    try { db.dropFile(name); } catch { /* not registered — nothing cached */ }
  }
}

// ─── Compacting ──────────────────────────────────────────────────────────────

/**
 * CHECKPOINT: compacts the tables in memory (~half the memory for a loaded
 * file), unless that would do harm:
 *  - a table with deleted (or moved) rows gets its rowids renumbered, and
 *    views point at rows by rowid: no table may have them. Such a table has
 *    fewer rows than its highest rowid + 1.
 *  - an insert into a compacted table decompresses its last row group: for
 *    a file of few, very large rows (one row group) that was the whole
 *    table — 1.4 GB for the user's Parquet file, leaving no room for the
 *    next queries. Not compacted when that would exceed `maxRegroupBytes`.
 * Temporary tables (views, query results) are not affected. Checking and
 * compacting run here in one go: no other query (a delete) runs in between.
 * Replies with one row: [memory before, memory after or '', why not].
 */
function compact(msg: CompactRequest): void {
  const { id, minBytes, tableBytes, maxRegroupBytes } = msg;
  const reply = (rows: string[][], error?: string) =>
    parentPort?.postMessage({ id, type: 'result', columns: ['before', 'after', 'reason'], columnTypes: ['', '', ''], rows, numRows: rows.length, error });
  const memory = () => Number(conn.query('SELECT sum(memory_usage_bytes) FROM duckdb_memory()').getChildAt(0)?.get(0) ?? 0);
  try {
    const before = memory();
    if (!(before >= minBytes)) { reply([[String(before), '', 'small']]); return; }
    const tables = conn.query("SELECT database_name, schema_name, table_name FROM duckdb_tables() WHERE NOT temporary");
    const q = (name: unknown) => `"${String(name).replace(/"/g, '""')}"`;
    for (let i = 0; i < tables.numRows; i++) {
      const table = String(tables.getChildAt(2).get(i));
      const name = [0, 1, 2].map(c => q(tables.getChildAt(c).get(i))).join('.');
      const counts = conn.query(`SELECT count(*), coalesce(max(rowid) + 1, 0) FROM ${name}`);
      const rows = Number(counts.getChildAt(0)?.get(0));
      const rowids = Number(counts.getChildAt(1)?.get(0));
      if (rows !== rowids) { reply([[String(before), '', `${table}: deleted rows`]]); return; }
      const bytes = tableBytes[table];
      const lastGroup = rowids % ROW_GROUP_ROWS; // the group the next insert goes to (0: a new one)
      if (bytes && rows > 0 && (bytes * lastGroup) / rows > maxRegroupBytes) {
        reply([[String(before), '', `${table}: large last row group`]]);
        return;
      }
    }
    conn.query('CHECKPOINT');
    reply([[String(before), String(memory()), '']]);
  } catch (err: unknown) {
    reply([], err instanceof Error ? err.message : 'Could not compact');
  }
}

// ─── Statements ──────────────────────────────────────────────────────────────

/** Comments are tokens too; ";" is an operator token (possibly with a trailing comment). */
const COMMENT_TOKEN = 5;
const OPERATOR_TOKEN = 3;

/**
 * Number of statements written in `sql`, with DuckDB's own tokenizer (so a
 * ";" inside a string, a quoted name or a comment doesn't count, and neither
 * does a trailing ";"). Not the statements DuckDB runs: PIVOT is one.
 */
function countStatements(msg: CountStatementsRequest): void {
  const { id, sql } = msg;
  try {
    const tokens = db.tokenize(sql) as { offsets: number[]; types: number[] };
    let count = 0;
    let inStatement = false;
    tokens.types.forEach((type, i) => {
      if (type === COMMENT_TOKEN) { return; }
      const text = sql.slice(tokens.offsets[i], tokens.offsets[i + 1] ?? sql.length).trim();
      if (type === OPERATOR_TOKEN && text.startsWith(';')) { inStatement = false; return; }
      if (!inStatement) { count++; inStatement = true; }
    });
    parentPort?.postMessage({ id, type: 'result', columns: ['count'], columnTypes: ['INTEGER'], rows: [[String(count)]], numRows: 1 });
  } catch (err: unknown) {
    const error = err instanceof Error ? err.message : 'Could not read the query';
    parentPort?.postMessage({ id, type: 'result', columns: [], columnTypes: [], rows: [], numRows: 0, error });
  }
}

// ─── Parquet Export ──────────────────────────────────────────────────────────

function exportParquet(msg: ExportParquetRequest): void {
  const { id, rowGroupSize, keyValue, pieces } = msg;
  const str = (v: string) => `'${v.replace(/'/g, "''")}'`;
  const compression = PARQUET_CODECS.has(String(msg.compression).toUpperCase()) ? String(msg.compression).toUpperCase() : 'ZSTD';
  const options = [`FORMAT PARQUET`, `COMPRESSION ${compression}`];
  if (rowGroupSize && Number.isInteger(rowGroupSize) && rowGroupSize > 0) { options.push(`ROW_GROUP_SIZE ${rowGroupSize}`); }
  if (keyValue && keyValue.length > 0) { options.push(`KV_METADATA {${keyValue.map(([k, v]) => `${str(k)}: ${str(v)}`).join(', ')}}`); }
  // DuckDB-WASM under Node writes COPY targets to the real file system: use a
  // private, unique directory (concurrent exports, several VS Code windows)
  // and always remove it.
  const dir = mkdtempSync(join(tmpdir(), 'duckcsv-export-'));
  const file = join(dir, 'export.parquet');

  let buffer: Uint8Array | null = null;
  let error: string | undefined;
  // Forward slashes: DuckDB reads "\" in a path as an escape on Windows
  const literal = (path: string) => `'${path.replace(/\\/g, '/').replace(/'/g, "''")}'`;
  const pieceFiles: string[] = [];
  try {
    let query = msg.query;
    if (pieces && pieces.length > 0) {
      const readAs: string[] = [];
      pieces.forEach((piece, i) => {
        const pieceFile = join(dir, `piece-${i}.parquet`);
        pieceFiles.push(pieceFile);
        conn.query(`COPY (${piece}) TO ${literal(pieceFile)} (FORMAT PARQUET, COMPRESSION UNCOMPRESSED)`);
        forgetFile(pieceFile);
        // Read back under a name DuckDB-WASM has never seen: by the name it wrote
        // it under, a piece (whole on disk) was read as an empty file — "too small
        // to be a Parquet file" — its handle for the written file being stale
        const fresh = join(dir, `read-${i}.parquet`);
        try { linkSync(pieceFile, fresh); } catch { copyFileSync(pieceFile, fresh); } // no hard links on this disk
        pieceFiles.push(fresh);
        readAs.push(fresh);
      });
      query = `SELECT * FROM read_parquet([${readAs.map(literal).join(', ')}])`;
    }
    conn.query(`COPY (${query}) TO ${literal(file)} (${options.join(', ')})`);
    buffer = db.copyFileToBuffer(file);
  } catch (err: unknown) {
    error = err instanceof Error ? err.message : 'Parquet export failed';
  } finally {
    for (const f of [file, ...pieceFiles]) { forgetFile(f); }
    // Never let a leftover folder in the system's temp stop the worker (an
    // error thrown here was unhandled: the engine stopped, the save failed)
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* best effort */ }
  }
  // Reply only after cleanup: once the export resolves, no temp file is left
  if (buffer) {
    parentPort?.postMessage({ id, type: 'parquetBuffer', buffer }, [buffer.buffer as ArrayBuffer]);
  } else {
    parentPort?.postMessage({ id, type: 'parquetBuffer', buffer: null, error });
  }
}
