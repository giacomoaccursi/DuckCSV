/**
 * DuckDB native engine — a child process running DuckDB's own library
 * (@duckdb/node-api): every core but one, no 4 GB limit (DuckDB-WASM's),
 * spilling to disk when memory runs out. 3–8x faster than DuckDB-WASM on a
 * 1M-row CSV; saving the user's large Parquet file out of order in one sort
 * instead of running out of memory.
 *
 * Speaks the protocol of the WASM worker (see duckdb-worker.ts), one request
 * at a time in the order received. A separate process: a crash in DuckDB
 * ends it, not VS Code's extension host (the engine then restarts it).
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs';
import { cpus, tmpdir, totalmem } from 'os';
import { join } from 'path';
import type { DuckDBConnection, DuckDBInstance, DuckDBValue } from '@duckdb/node-api';

/**
 * Not bundled: the platform's native library comes with the package — in
 * the VSIX of that platform only; elsewhere this fails and the engine uses
 * DuckDB-WASM.
 */
function loadDuckDb(): typeof import('@duckdb/node-api') {
  try {
    return require('@duckdb/node-api');
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message.split('\n')[0] : String(err);
    throw new Error(`Native DuckDB is not available for ${process.platform}-${process.arch}: ${reason}`);
  }
}

const PARQUET_CODECS = new Set(['UNCOMPRESSED', 'SNAPPY', 'GZIP', 'ZSTD', 'LZ4', 'LZ4_RAW', 'BROTLI']);
/** Rows per row group (DuckDB's default; an insert decompresses the last one). */
const ROW_GROUP_ROWS = 122880;

let instance: DuckDBInstance | null = null;
let conn: DuckDBConnection | null = null;
/** Where DuckDB spills what doesn't fit in memory; removed when this process ends. */
let spillDir: string | undefined;

const reply = (msg: object) => { process.send?.(msg); };
const result = (id: number, rows: string[][], columns: string[] = [], columnTypes: string[] = []) =>
  reply({ id, type: 'result', columns, columnTypes, rows, numRows: rows.length });
const failure = (id: number, err: unknown, fallback: string) =>
  reply({ id, type: 'result', columns: [], columnTypes: [], rows: [], numRows: 0, error: err instanceof Error ? err.message : fallback });

// One request at a time, in order (a connection runs one statement at a time,
// and the panels' requests must not overtake one another)
let queue: Promise<void> = Promise.resolve();
process.on('message', (msg: any) => {
  queue = queue.then(() => handle(msg)).catch(() => { /* each handler replies itself */ });
});

// The extension host went away (VS Code closed, the engine replaced) or
// stopped this process (Stop, a restart): end, leaving nothing in the temp
// folder — at once, not through process.exit(): exiting runs DuckDB's
// destructors, which wait for its threads (for a running query: Stop did not
// stop it) and can hang on Windows, the files it read staying open. The
// database is in memory: nothing to write, the system frees the rest.
const end = () => {
  removeSpillDir();
  process.kill(process.pid, 'SIGKILL');
};
process.on('disconnect', end);
process.on('SIGTERM', end);
process.on('uncaughtException', (err) => { console.error('DuckCSV native DuckDB:', err); end(); });
process.on('exit', removeSpillDir);

function removeSpillDir(): void {
  if (!spillDir) { return; }
  try { rmSync(spillDir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort */ }
  spillDir = undefined;
}

const SPILL_PREFIX = 'duckcsv-spill-';

/**
 * Spill folders of DuckCSV processes that no longer run: one stopped on
 * Windows (which ends it at once, nothing removed) or that crashed.
 */
function removeStaleSpillDirs(): void {
  try {
    for (const name of readdirSync(tmpdir())) {
      const pid = Number(/^duckcsv-spill-(\d+)-/.exec(name)?.[1]);
      if (!pid || pid === process.pid || isRunning(pid)) { continue; }
      try { rmSync(join(tmpdir(), name), { recursive: true, force: true }); } catch { /* in use or not ours */ }
    }
  } catch { /* the temp folder can't be read: nothing to clean */ }
}

function isRunning(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (err: unknown) { return (err as NodeJS.ErrnoException).code === 'EPERM'; }
}

async function handle(msg: any): Promise<void> {
  switch (msg.type) {
    case 'init':
      try {
        reply({ type: 'ready', bundledExtensions: await initialize(msg.threads) });
      } catch (err: unknown) {
        reply({ type: 'initError', error: err instanceof Error ? err.message : 'DuckDB initialization failed' });
      }
      return;
    case 'query':
      try {
        const r = await connection().runAndReadAll(msg.sql);
        result(msg.id, r.getRows().map(row => row.map(text)), r.columnNames(), r.columnTypes().map(t => t.toString()));
      } catch (err: unknown) {
        failure(msg.id, err, 'Query failed');
      }
      return;
    case 'writeParquet':
      try {
        await writeParquet(msg);
        result(msg.id, []);
      } catch (err: unknown) {
        failure(msg.id, err, 'Parquet export failed');
      }
      return;
    case 'exportParquet':
      await exportParquet(msg);
      return;
    case 'dropFile':
      // DuckDB reads local files directly and sees when they change: nothing cached to forget
      result(msg.id, []);
      return;
    case 'compact':
      await compact(msg);
      return;
  }
}

async function initialize(threads?: number): Promise<string[]> {
  const { DuckDBInstance: Instance } = loadDuckDb();
  removeStaleSpillDirs();
  spillDir = mkdtempSync(join(tmpdir(), `${SPILL_PREFIX}${process.pid}-`));
  instance = await Instance.create(':memory:', {
    // One core left for VS Code (unless told otherwise: tests run many engines at once)
    threads: String(threads && threads > 0 ? threads : Math.max(1, cpus().length - 1)),
    // At most half the memory, the rest spilled to disk (DuckDB's default,
    // 80%, for each VS Code window's process: two could take more than there is)
    memory_limit: `${Math.max(256, Math.floor(totalmem() / 2 / 1048576))}MiB`,
    temp_directory: spillDir,
    // json, parquet and icu are built in: never download anything (offline,
    // nothing written to the user's ~/.duckdb); another extension fails at once
    autoinstall_known_extensions: 'false',
    autoload_known_extensions: 'false',
    // Every table is in memory: a cache of the files read gains nothing
    enable_external_file_cache: 'false',
  });
  conn = await instance.connect();
  const builtIn = await conn.runAndReadAll(
    `SELECT extension_name FROM duckdb_extensions() WHERE loaded AND extension_name IN ('icu', 'json', 'parquet') ORDER BY 1`
  );
  return builtIn.getRows().map(r => String(r[0]));
}

function connection(): DuckDBConnection {
  if (!conn) { throw new Error('DuckDB is not started'); }
  return conn;
}

/** A value as text: DuckDB's own (a DECIMAL as 1.25, a TIMESTAMP with its time); NULL as ''. */
function text(value: DuckDBValue): string {
  if (value === null || value === undefined) { return ''; }
  return typeof value === 'string' ? value : String(value);
}

// ─── Parquet ─────────────────────────────────────────────────────────────────

interface ParquetRequest {
  id: number;
  query: string;
  compression: string;
  rowGroupSize?: number;
  keyValue?: [string, string][];
  pieces?: string[];
}

const literal = (path: string) => `'${path.replace(/\\/g, '/').replace(/'/g, "''")}'`;

function parquetOptions(msg: ParquetRequest): string {
  const str = (v: string) => `'${v.replace(/'/g, "''")}'`;
  const compression = PARQUET_CODECS.has(String(msg.compression).toUpperCase()) ? String(msg.compression).toUpperCase() : 'ZSTD';
  const options = [`FORMAT PARQUET`, `COMPRESSION ${compression}`];
  if (msg.rowGroupSize && Number.isInteger(msg.rowGroupSize) && msg.rowGroupSize > 0) { options.push(`ROW_GROUP_SIZE ${msg.rowGroupSize}`); }
  if (msg.keyValue && msg.keyValue.length > 0) {
    options.push(`KV_METADATA {${msg.keyValue.map(([k, v]) => `${str(k)}: ${str(v)}`).join(', ')}}`);
  }
  return options.join(', ');
}

/** Write the rows of `query` (or of `pieces`, one after the other) as a Parquet file at `path`. */
async function writeParquet(msg: ParquetRequest & { path: string }): Promise<void> {
  if (!msg.pieces || msg.pieces.length === 0) {
    await connection().run(`COPY (${msg.query}) TO ${literal(msg.path)} (${parquetOptions(msg)})`);
    return;
  }
  // Pieces read back in sequence keep their order (see TableExporter.inPositionOrder)
  const dir = mkdtempSync(join(tmpdir(), 'duckcsv-export-'));
  try {
    const files = msg.pieces.map((_, i) => join(dir, `piece-${i}.parquet`));
    for (let i = 0; i < msg.pieces.length; i++) {
      await connection().run(`COPY (${msg.pieces[i]}) TO ${literal(files[i])} (FORMAT PARQUET, COMPRESSION UNCOMPRESSED)`);
    }
    await connection().run(`COPY (SELECT * FROM read_parquet([${files.map(literal).join(', ')}])) TO ${literal(msg.path)} (${parquetOptions(msg)})`);
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* best effort */ }
  }
}

/** The same, as the file's bytes (the WASM worker's interface). */
async function exportParquet(msg: ParquetRequest): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'duckcsv-export-'));
  let buffer: Uint8Array | null = null;
  let error: string | undefined;
  try {
    const path = join(dir, 'export.parquet');
    await writeParquet({ ...msg, path });
    buffer = new Uint8Array(readFileSync(path));
  } catch (err: unknown) {
    error = err instanceof Error ? err.message : 'Parquet export failed';
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* best effort */ }
  }
  // Only after cleanup: once the export resolves, no temporary file is left
  reply({ id: msg.id, type: 'parquetBuffer', buffer, error });
}

// ─── Compacting ──────────────────────────────────────────────────────────────

/**
 * CHECKPOINT, unless it would do harm — the same rules as the WASM worker
 * (see compact there): no table with deleted or moved rows (their rowids
 * would be renumbered), none whose next insert would decompress too much.
 * Runs as one request: nothing else runs in between.
 */
async function compact(msg: { id: number; minBytes: number; tableBytes: Record<string, number>; maxRegroupBytes: number }): Promise<void> {
  const reply3 = (rows: string[][]) => result(msg.id, rows, ['before', 'after', 'reason'], ['', '', '']);
  const rows = async (sql: string) => (await connection().runAndReadAll(sql)).getRows();
  const memory = async () => Number((await rows('SELECT coalesce(sum(memory_usage_bytes), 0) FROM duckdb_memory()'))[0][0]);
  try {
    const before = await memory();
    if (!(before >= msg.minBytes)) { reply3([[String(before), '', 'small']]); return; }
    const q = (name: unknown) => `"${String(name).replace(/"/g, '""')}"`;
    for (const [database, schema, table] of await rows('SELECT database_name, schema_name, table_name FROM duckdb_tables() WHERE NOT temporary AND database_name = current_database()')) {
      const [count, end] = (await rows(`SELECT count(*), coalesce(max(rowid) + 1, 0) FROM ${q(database)}.${q(schema)}.${q(table)}`))[0];
      const tableRows = Number(count);
      const rowids = Number(end);
      if (tableRows !== rowids) { reply3([[String(before), '', `${table}: deleted rows`]]); return; }
      const bytes = msg.tableBytes[String(table)];
      const lastGroup = rowids % ROW_GROUP_ROWS;
      if (bytes && tableRows > 0 && (bytes * lastGroup) / tableRows > msg.maxRegroupBytes) {
        reply3([[String(before), '', `${table}: large last row group`]]);
        return;
      }
    }
    await connection().run('CHECKPOINT');
    reply3([[String(before), String(await memory()), '']]);
  } catch (err: unknown) {
    failure(msg.id, err, 'Could not compact');
  }
}
