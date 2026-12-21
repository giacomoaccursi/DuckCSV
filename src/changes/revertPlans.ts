/**
 * What putting one change of a file back takes (see ChangesPanel): a
 * table's, the rows it replaced and the file's rows to put in their place;
 * a JSON file's, the bytes of its text to make the file's again. Its
 * preview applies it (CsvPreviewPanel.revertChange) as one step to undo.
 */

import { LineChange } from './lineDiff';
import { LineIndex } from './lineIndex';
import { LineTexts } from './lineTexts';
import { parseRecords, recordOfLines } from './csvRecords';
import { IQueryEngine } from '../services/IQueryEngine';
import { NULL_CELL, TableFile } from './tableDiff';

export type RevertPlan = RowsPlan | TextPlan;

/** A JSON file's: bytes [start, end) of its text (as Save would write it) made `bytes` again, the file's. */
export interface TextPlan {
  kind: 'text';
  start: number;
  end: number;
  bytes: Buffer;
}

export interface RowsPlan {
  kind: 'rows';
  /** Rows [at, at + remove) of the table, in its order (as Save writes them), are replaced by `rows`. */
  at: number;
  remove: number;
  /** The file's rows: each cell's text to type, as the file has it (null: NULL, in a table's). */
  rows: (string | null)[][];
  /** The same cells as the table shows them, to leave alone those the same (`rows` if none). */
  shown?: string[][];
  /** The names of the file's columns those cells are of: the table's must be the same (none: by count only). */
  columns?: string[];
}

/** A change that can't be put back alone, and why. */
export class CannotRevert extends Error {}

/** Most rows a change put back has (past them: undo, or discard all changes). */
const MOST_ROWS = 5000;

/** A CSV file's dialect, to read its records. */
export interface CsvDialectOf {
  delimiter: string;
  quote: string;
  /** Its escape character inside quotes, when not the quote doubled. */
  escape?: string;
  header: boolean;
  /** Lines before the table (not records). */
  skip: number;
}

/**
 * Put back change `k` of two CSV texts (`a`: the file on disk, `b`: what
 * Save would write), compared line by line: its lines widened to whole
 * records (a value on several lines), those records the rows.
 */
export class CsvReverts {
  private records?: { a: Int32Array; b: Int32Array };

  constructor(
    private readonly texts: LineTexts,
    private readonly paths: { a: string; b: string },
    private readonly indexes: { a: LineIndex; b: LineIndex },
    private readonly changes: LineChange[],
    private readonly dialect: CsvDialectOf,
  ) {}

  async plan(k: number): Promise<RowsPlan> {
    const change = this.changes[k];
    if (!change) { throw new CannotRevert('This change is no longer there: compare again.'); }
    this.records ??= {
      // What Save would write has the quote doubled (DuckDB's COPY writes it so)
      a: await recordOfLines(this.paths.a, this.indexes.a, this.dialect.quote, this.dialect.skip, this.dialect.escape),
      b: await recordOfLines(this.paths.b, this.indexes.b, this.dialect.quote, 0),
    };
    const records = this.records;
    const count = { a: this.indexes.a.count, b: this.indexes.b.count };
    // A line where a record starts (or the end)
    const starts = (side: 'a' | 'b', line: number) =>
      line >= count[side] || line === 0 || records[side][line] !== records[side][line - 1];
    let [a0, a1, b0, b1] = change;
    const before = this.changes[k - 1];
    const after = this.changes[k + 1];
    // Widened over the lines the same around it, both sides alike, to whole records
    while (!(starts('a', a0) && starts('b', b0))) {
      a0--;
      b0--;
      if (a0 < 0 || b0 < 0 || (before && (a0 < before[1] || b0 < before[3]))) { throw this.together(); }
    }
    while (!(starts('a', a1) && starts('b', b1))) {
      a1++;
      b1++;
      if (a1 > count.a || b1 > count.b || (after && (a1 > after[0] || b1 > after[2]))) { throw this.together(); }
    }
    if (a0 < count.a && records.a[a0] < 0) { throw new CannotRevert('This change is in the lines before the table: discard all changes to put them back.'); }
    const recordAt = (side: 'a' | 'b', line: number) => {
      if (line < count[side]) { return records[side][line]; }
      const last = count[side] > 0 ? records[side][count[side] - 1] : -1;
      return last + 1;
    };
    const first = { a: recordAt('a', a0), b: recordAt('b', b0) };
    const header = this.dialect.header ? 1 : 0;
    if (header && (first.a === 0 || first.b === 0)) {
      throw new CannotRevert('The column names changed: undo the column changes, or discard all changes.');
    }
    const removed = recordAt('b', b1) - first.b;
    const rows = parseRecords(await this.texts.text('a', a0, a1), this.dialect.delimiter, this.dialect.quote, this.dialect.escape);
    if (rows.length > MOST_ROWS || removed > MOST_ROWS) { throw this.tooLarge(); }
    return { kind: 'rows', at: first.b - header, remove: removed, rows, columns: header ? await this.columns() : undefined };
  }

  /** The file's column names (its first record). */
  private async columns(): Promise<string[]> {
    const records = this.records!.a;
    let end = this.dialect.skip;
    while (end < records.length && records[end] <= 0) { end++; }
    return parseRecords(await this.texts.text('a', this.dialect.skip, end), this.dialect.delimiter, this.dialect.quote, this.dialect.escape)[0] ?? [];
  }

  private together(): CannotRevert {
    return new CannotRevert('This change shares a record with the one next to it: undo, or discard all changes.');
  }

  private tooLarge(): CannotRevert {
    return new CannotRevert(`This change has more than ${MOST_ROWS.toLocaleString('en-US')} rows: undo, or discard all changes.`);
  }
}

/**
 * Put back change `k` of two Parquet files (`a`: the file on disk, as a
 * copy), compared row by row: the file's rows read whole, each cell as text
 * to type (a nested value as JSON), and as the table shows it.
 */
export async function tablePlan(engine: IQueryEngine, a: TableFile, change: LineChange | undefined): Promise<RowsPlan> {
  if (!change) { throw new CannotRevert('This change is no longer there: compare again.'); }
  const [a0, a1, b0, b1] = change;
  if (a1 - a0 > MOST_ROWS || b1 - b0 > MOST_ROWS) {
    throw new CannotRevert(`This change has more than ${MOST_ROWS.toLocaleString('en-US')} rows: undo, or discard all changes.`);
  }
  const rows: (string | null)[][] = [];
  const shown: string[][] = [];
  if (a1 > a0) {
    const q = (name: string) => `"${name.replace(/"/g, '""')}"`;
    const nested = (type: string) => /STRUCT\(|\[\]|^MAP\(|^UNION\(/.test(type);
    // A NULL told from an empty text (see NULL_CELL)
    const typed = a.columns.map(c => `CASE WHEN ${q(c.name)} IS NULL THEN '${NULL_CELL}' ELSE ${nested(c.type) ? `CAST(to_json(${q(c.name)}) AS VARCHAR)` : `CAST(${q(c.name)} AS VARCHAR)`} END`);
    const asShown = a.columns.map(c => `CAST(${q(c.name)} AS VARCHAR)`);
    const path = `'${a.path.replace(/\\/g, '/').replace(/'/g, "''")}'`;
    const result = await engine.query(
      `SELECT ${[...typed, ...asShown].join(', ')} FROM read_parquet(${path}, file_row_number=true) ` +
      `WHERE file_row_number >= ${a0} AND file_row_number < ${a1} ORDER BY file_row_number`
    );
    for (const row of result.rows) {
      rows.push(row.slice(0, a.columns.length).map(v => (v === NULL_CELL ? null : v)));
      shown.push(row.slice(a.columns.length));
    }
  }
  return { kind: 'rows', at: b0, remove: b1 - b0, rows, shown, columns: a.columns.map(c => c.name) };
}

/** Most bytes of a JSON file's text a change put back has. */
const MOST_BYTES = 16 << 20;

/**
 * Put back change `k` of two JSON texts (`a`: the file on disk, `b`: what
 * Save would write, the file's text now): its lines' bytes in `b` made
 * those of `a` again.
 */
export async function textPlan(texts: LineTexts, indexes: { a: LineIndex; b: LineIndex }, change: LineChange | undefined): Promise<TextPlan> {
  if (!change) { throw new CannotRevert('This change is no longer there: compare again.'); }
  const [a0, a1, b0, b1] = change;
  const start = indexes.b.starts[b0];
  const end = indexes.b.starts[b1];
  if (end - start > MOST_BYTES || indexes.a.starts[a1] - indexes.a.starts[a0] > MOST_BYTES) {
    throw new CannotRevert('This change is too large to put back alone: undo, or discard all changes.');
  }
  return { kind: 'text', start, end, bytes: await texts.bytes('a', a0, a1) };
}
