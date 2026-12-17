/**
 * Which rows of two Parquet files differ — the file on disk and what Save
 * would write — read by DuckDB where they are, not loaded: each row's hash
 * (of its cells as text: a column whose type changed is not every row
 * changed), compared like lines (see lineDiff); then the rows shown, read
 * by their number in the file.
 */

import { IQueryEngine } from '../services/IQueryEngine';
import { Hashes, LineChange, diffLines } from './lineDiff';

export interface TableColumn {
  name: string;
  type: string;
}

/** A Parquet file compared: its columns, its number of rows. */
export interface TableFile {
  path: string;
  columns: TableColumn[];
  rows: number;
}

/** A cell's text, cut past this many characters. */
export const CELL_TEXT = 500;
/** A NULL, told from an empty text (DuckDB's results give both as ''). */
export const NULL_CELL = '';
/** Rows hashed per query. */
const HASH_ROWS = 1_000_000;
/** Most changes whose rows are compared cell by cell (the columns changed); past them, not told. */
const CHANGES_FOR_COLUMNS = 20_000;
/** Most changes told each its own columns changed (to go to them); past them, only all of them. */
const CHANGES_EACH = 2_000;

/** A file's path in DuckDB SQL (forward slashes: a backslash is read as an escape on Windows). */
function literal(path: string): string {
  return `'${path.replace(/\\/g, '/').replace(/'/g, "''")}'`;
}

function quote(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

const source = (file: TableFile | string) => `read_parquet(${literal(typeof file === 'string' ? file : file.path)}, file_row_number=true)`;

/** A Parquet file's columns and number of rows. */
export async function describeParquet(engine: IQueryEngine, path: string): Promise<TableFile> {
  const described = await engine.query(`DESCRIBE SELECT * EXCLUDE (file_row_number) FROM ${source(path)}`);
  const counted = await engine.query(`SELECT count(*) FROM ${source(path)}`);
  return {
    path,
    columns: described.rows.map(row => ({ name: row[0], type: row[1] })),
    rows: Number(counted.rows[0][0]),
  };
}

/**
 * The rows changed from `a` to `b`, compared by the columns of both (by
 * name); the columns of both whose cells differ in a row changed
 * (undefined: too many changes to tell).
 */
export async function compareTables(engine: IQueryEngine, a: TableFile, b: TableFile): Promise<{
  changes: LineChange[];
  changedColumns?: string[];
  /** Each change's columns changed, by its index (when there are not too many changes) */
  changedIn?: Record<number, string[]>;
}> {
  const types = new Map(a.columns.map(c => [c.name, c.type]));
  // By value; a column whose type changed by its text (5 and '5' are the same cell to see)
  const common = b.columns.filter(c => types.has(c.name)).map(c => ({ name: c.name, asText: types.get(c.name) !== c.type }));
  const hashesA = await rowHashes(engine, a, common);
  const hashesB = await rowHashes(engine, b, common);
  const changes = diffLines(hashesA, hashesB);
  return { changes, ...await changedColumns(engine, a, b, common, changes) };
}

interface Compared {
  name: string;
  asText: boolean;
}

const value = (column: Compared) => column.asText ? `CAST(${quote(column.name)} AS VARCHAR)` : quote(column.name);

/** Each row's hash, by its cells in `columns`. */
async function rowHashes(engine: IQueryEngine, file: TableFile, columns: Compared[]): Promise<Hashes> {
  const h1 = new Uint32Array(file.rows);
  const h2 = new Uint32Array(file.rows);
  const cells = columns.length > 0 ? columns.map(value).join(', ') : `''`;
  for (let from = 0; from < file.rows; from += HASH_ROWS) {
    const to = Math.min(file.rows, from + HASH_ROWS);
    const result = await engine.query(
      `SELECT (h & 4294967295)::UINTEGER, (h >> 32)::UINTEGER FROM (` +
      `SELECT file_row_number AS n, hash(${cells}) AS h FROM ${source(file)} ` +
      `WHERE file_row_number >= ${from} AND file_row_number < ${to}) ORDER BY n`
    );
    result.rows.forEach((row, i) => {
      h1[from + i] = Number(row[0]);
      h2[from + i] = Number(row[1]);
    });
  }
  return { count: file.rows, h1, h2 };
}

/**
 * The columns whose cells differ in the rows changed (each removed row with
 * the one added facing it): all of them, and each change's.
 */
async function changedColumns(
  engine: IQueryEngine, a: TableFile, b: TableFile, common: Compared[], changes: LineChange[]
): Promise<{ changedColumns?: string[]; changedIn?: Record<number, string[]> }> {
  // Rows facing each other: [change, first in a, first in b, how many]
  const runs = changes
    .map(([a0, a1, b0, b1], k) => [k, a0, b0, Math.min(a1 - a0, b1 - b0)])
    .filter(([, , , count]) => count > 0);
  if (runs.length === 0 || common.length === 0) { return { changedColumns: [], changedIn: {} }; }
  if (runs.length > CHANGES_FOR_COLUMNS) { return {}; }
  const each = runs.length <= CHANGES_EACH;
  const cells = common.map((column, i) => `${value(column)} AS c${i}`).join(', ') + `, file_row_number AS n`;
  const result = await engine.query(
    `WITH runs(k, a0, b0, count) AS (VALUES ${runs.map(run => `(${run.join(', ')})`).join(', ')}), ` +
    `a AS (SELECT ${cells} FROM ${source(a)} WHERE ${inRanges(runs.map(run => [run[1], run[1] + run[3]]))}), ` +
    `b AS (SELECT ${cells} FROM ${source(b)} WHERE ${inRanges(runs.map(run => [run[2], run[2] + run[3]]))}) ` +
    `SELECT ${each ? 'runs.k, ' : ''}${common.map((_, i) => `bool_or(a.c${i} IS DISTINCT FROM b.c${i})`).join(', ')} ` +
    `FROM runs JOIN a ON a.n >= runs.a0 AND a.n < runs.a0 + runs.count JOIN b ON b.n = a.n - runs.a0 + runs.b0` +
    (each ? ' GROUP BY runs.k' : '')
  );
  const all = new Set<string>();
  const changedIn: Record<number, string[]> = {};
  for (const row of result.rows) {
    const flags = each ? row.slice(1) : row;
    const names = common.filter((_, i) => flags[i] === 'true').map(column => column.name);
    names.forEach(name => all.add(name));
    if (each) { changedIn[Number(row[0])] = names; }
  }
  return { changedColumns: common.map(c => c.name).filter(name => all.has(name)), changedIn: each ? changedIn : undefined };
}

/** Rows whose number is in one of `ranges` ([from, to) each). */
function inRanges(ranges: number[][]): string {
  return ranges.map(([from, to]) => `(file_row_number >= ${from} AND file_row_number < ${to})`).join(' OR ');
}

/**
 * Rows in `ranges` ([from, to) each) of a file, in one read: for each
 * range its rows, each the text of the cells of `columns` (indexes in the
 * file's columns; all if none), cut past CELL_TEXT characters, a NULL as
 * NULL_CELL.
 */
export async function tableRows(engine: IQueryEngine, file: TableFile, ranges: number[][], columns?: number[]): Promise<string[][][]> {
  const wanted = ranges.map(([from, to]) => [Math.max(0, from), Math.min(file.rows, to)]).filter(([from, to]) => to > from);
  const shown = (columns ?? file.columns.map((_, i) => i)).filter(i => i >= 0 && i < file.columns.length);
  const out = ranges.map(([from, to]) => Array.from({ length: Math.max(0, Math.min(file.rows, to) - Math.max(0, from)) }, () => [] as string[]));
  if (wanted.length === 0 || shown.length === 0) { return out; }
  const cells = shown.map(i => `coalesce(left(CAST(${quote(file.columns[i].name)} AS VARCHAR), ${CELL_TEXT + 1}), chr(57344))`).join(', ');
  const result = await engine.query(
    `SELECT file_row_number, ${cells} FROM ${source(file)} WHERE ${inRanges(wanted)} ORDER BY file_row_number`
  );
  const byNumber = new Map(result.rows.map(row => [Number(row[0]), row.slice(1)]));
  ranges.forEach(([from], k) => {
    out[k].forEach((_, i) => { out[k][i] = byNumber.get(Math.max(0, from) + i) ?? []; });
  });
  return out;
}
