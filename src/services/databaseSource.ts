/**
 * Database files: what kind a file is, and the tables of one attached to the
 * engine, read-only (DuckCSV never writes to a database).
 */

import { open } from 'fs/promises';
import { basename, extname } from 'path';
import { IQueryEngine } from './IQueryEngine';
import { SqlBuilder } from './SqlBuilder';
import type { TableFileKind } from '../workers/table-reader';

export type DatabaseKind = 'duckdb' | TableFileKind;

/** File extensions databases usually have (any file is recognized by its content, see databaseKind). */
export const DATABASE_EXTENSIONS = ['duckdb', 'ddb', 'db', 'sqlite', 'sqlite3'];

/** Excel workbooks: several tables too, each sheet one. */
export const EXCEL_EXTENSIONS = ['xlsx', 'xlsm'];

/** A table or view of an attached database. */
export interface DatabaseTable {
  schema: string;
  name: string;
  isView: boolean;
  columns: { name: string; type: string }[];
  /** About how many rows it has (deleted ones included); undefined for a view. */
  estimatedRows?: number;
}

/** What a file is by its first bytes (".db" is used by DuckDB, SQLite and others), or undefined: not a database. */
export async function databaseKind(path: string): Promise<DatabaseKind | undefined> {
  const handle = await open(path, 'r');
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(16), 0, 16, 0);
    if (bytesRead >= 12 && buffer.toString('latin1', 8, 12) === 'DUCK') { return 'duckdb'; }
    if (bytesRead >= 15 && buffer.toString('latin1', 0, 15) === 'SQLite format 3') { return 'sqlite'; }
    // A zip; or, encrypted, an OLE file (its reader says so)
    const start = bytesRead >= 4 ? buffer.readUInt32BE(0) : 0;
    if ((start === 0x504b0304 || start === 0xd0cf11e0) && EXCEL_EXTENSIONS.includes(extname(path).slice(1).toLowerCase())) { return 'excel'; }
    return undefined;
  } finally {
    await handle.close();
  }
}

let aliasCounter = 0;

/** Attach the database at `path`, read-only. Returns the name its tables are addressed by. */
export async function attachDatabase(engine: IQueryEngine, path: string): Promise<string> {
  const alias = `__duckcsv_db_${Date.now()}_${aliasCounter++}`;
  const file = path.replace(/\\/g, '/').replace(/'/g, "''");
  const attach = () => engine.query(`ATTACH '${file}' AS ${SqlBuilder.quote(alias)} (TYPE duckdb, READ_ONLY)`);
  try {
    await attach().catch(async (error: unknown) => {
      // DuckDB-WASM attaches read-only just a file it has opened already: it looks at it, then again
      if (!/does not exist/i.test(error instanceof Error ? error.message : '')) { throw error; }
      await engine.query(`SELECT size FROM read_blob('${file}')`);
      await attach();
    });
  } catch (error: unknown) {
    throw new Error(explainAttachError(basename(path), error instanceof Error ? error.message : String(error)));
  }
  return alias;
}

function explainAttachError(name: string, message: string): string {
  if (/lock/i.test(message)) {
    return `"${name}" is open for writing in another program. Close it there, then open the file again.\n${message}`;
  }
  if (/encrypt/i.test(message)) { return `"${name}" is encrypted: DuckCSV can't open encrypted databases.`; }
  return `"${name}" could not be opened: ${message}`;
}

/** The tables and views of an attached database, those of its main schema first. */
export async function databaseTables(engine: IQueryEngine, alias: string): Promise<DatabaseTable[]> {
  const db = `'${alias.replace(/'/g, "''")}'`;
  const found = await engine.query(
    `SELECT * FROM (SELECT schema_name, table_name AS name, 'table' AS kind, CAST(estimated_size AS VARCHAR) AS size ` +
    `FROM duckdb_tables() WHERE database_name = ${db} ` +
    `UNION ALL SELECT schema_name, view_name, 'view', NULL FROM duckdb_views() WHERE database_name = ${db} AND NOT internal) ` +
    `ORDER BY schema_name <> 'main', schema_name, kind, name`
  );
  const columns = await engine.query(
    `SELECT schema_name, table_name, column_name, data_type FROM duckdb_columns() WHERE database_name = ${db} AND NOT internal ORDER BY column_index`
  );
  const id = (schema: string, name: string) => JSON.stringify([schema, name]);
  const byTable = new Map<string, { name: string; type: string }[]>();
  for (const [schema, table, name, type] of columns.rows) {
    const key = id(schema, table);
    if (!byTable.has(key)) { byTable.set(key, []); }
    byTable.get(key)!.push({ name, type });
  }
  return found.rows.map(([schema, name, kind, size]) => ({
    schema, name,
    isView: kind === 'view',
    columns: byTable.get(id(schema, name)) ?? [],
    estimatedRows: kind === 'view' || !size ? undefined : Number(size),
  }));
}
