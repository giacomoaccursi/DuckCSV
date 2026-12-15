/**
 * Tables of the files DuckDB doesn't read (see workers/table-reader), listed
 * and loaded into DuckDB.
 */

import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { basename, join } from 'path';
import { Worker } from 'worker_threads';
import type { ListedTable, WrittenTable } from '../readers/tableFile';
import type { ReadRequest, TableFileKind } from '../workers/table-reader';
import { IQueryEngine } from './IQueryEngine';
import { SqlBuilder } from './SqlBuilder';

function run<T>(readerPath: string, request: ReadRequest): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const worker = new Worker(readerPath, { workerData: request });
    const fail = (reason: string) => reject(new Error(`"${basename(request.path)}" could not be read: ${reason}`));
    worker.once('message', (msg: { result?: T; error?: string }) => {
      if (msg.error !== undefined) { fail(msg.error); } else { resolve(msg.result as T); }
    });
    worker.once('error', err => fail(err.message));
    worker.once('exit', () => fail('its reader stopped'));
  });
}

function readerOf(engine: IQueryEngine): string {
  if (!engine.readerPath) { throw new Error('No reader for this file'); }
  return engine.readerPath;
}

export function listTables(engine: IQueryEngine, kind: TableFileKind, path: string): Promise<ListedTable[]> {
  return run(readerOf(engine), { action: 'list', kind, path });
}

/**
 * Read a table of the file and have `load` select from it: it is given the
 * SELECT list (the columns, typed) and the FROM expression.
 */
export async function readTable(
  engine: IQueryEngine, kind: TableFileKind, path: string, table: string,
  load: (columns: string, source: string) => Promise<unknown>
): Promise<WrittenTable> {
  const dir = await mkdtemp(join(tmpdir(), 'duckcsv-read-'));
  const out = join(dir, 'table.csv').replace(/\\/g, '/');
  try {
    const written = await run<WrittenTable>(readerOf(engine), { action: 'read', kind, path, table, out });
    const fields = ["'_': 'VARCHAR'", ...written.columns.map((_, i) => `'c${i}': 'VARCHAR'`)];
    const columns = written.columns.map(({ name, type }, i) => {
      const value = type === 'VARCHAR' ? `c${i}` : type === 'BLOB' ? `unhex(c${i})` : `CAST(c${i} AS ${type})`;
      return `${value} AS ${SqlBuilder.quote(name)}`;
    }).join(', ');
    await load(columns,
      `read_csv('${out.replace(/'/g, "''")}', auto_detect=false, header=false, delim=',', quote='"', escape='"', new_line='\\n', ` +
      // Its order kept, line breaks inside values too
      `parallel=false, columns={${fields.join(', ')}}, nullstr='', allow_quoted_nulls=false, ` +
      `max_line_size=${Math.max(2_000_000, written.longestLine + 1)})`
    );
    return written;
  } finally {
    await engine.dropFile?.(out).catch(() => { /* best effort */ });
    await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => { /* best effort */ });
  }
}
