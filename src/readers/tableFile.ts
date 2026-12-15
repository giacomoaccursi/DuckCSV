/**
 * The tables of files DuckDB doesn't read (SQLite databases, Excel
 * workbooks), read by us and written as CSV for DuckDB to load. The type of
 * each column is found from its values, all of them: it holds every one
 * exactly as it was, or it is text.
 */

import { closeSync, openSync, writeSync } from 'fs';

/** A table as listed, before it is read. */
export interface ListedTable {
  name: string;
  /** As far as known without reading it all */
  columns: string[];
  rows?: number;
}

/** A table written to a CSV file (see columnSql for how to read it). */
export interface WrittenTable {
  columns: { name: string; type: ColumnType }[];
  rows: number;
  /** Bytes of the longest line */
  longestLine: number;
  /** Rows above the table (a title, notes) left out */
  skippedRows?: number;
}

export type ColumnType = 'BIGINT' | 'DOUBLE' | 'VARCHAR' | 'BOOLEAN' | 'BLOB' | 'DATE' | 'TIMESTAMP' | 'TIME';

/** What a value is; a column's are or'ed together (see typeOf). */
export const Kind = {
  INTEGER: 1, REAL: 2, TEXT: 4, BOOLEAN: 8, BLOB: 16, DATE: 32, TIMESTAMP: 64, TIME: 128,
  /** With INTEGER: beyond what a DOUBLE holds exactly */
  LARGE: 256,
} as const;

/** The type holding every value of a column, or undefined when it has none. */
export function typeOf(kinds: number): ColumnType | undefined {
  switch (kinds) {
    case 0: return undefined;
    case Kind.INTEGER: case Kind.INTEGER | Kind.LARGE: return 'BIGINT';
    case Kind.REAL: case Kind.REAL | Kind.INTEGER: return 'DOUBLE';
    case Kind.BOOLEAN: return 'BOOLEAN';
    case Kind.BLOB: return 'BLOB';
    case Kind.DATE: return 'DATE';
    case Kind.TIMESTAMP: case Kind.TIMESTAMP | Kind.DATE: return 'TIMESTAMP';
    case Kind.TIME: return 'TIME';
    default: return 'VARCHAR';
  }
}

const CHUNK = 1 << 20;

/**
 * Writes a table's rows as CSV: every value quoted, NULL an empty field, a
 * constant first (a row of one NULL would be an empty line, which DuckDB
 * skips). Bytes as hexadecimal.
 */
export class TableWriter {
  readonly kinds: number[];
  rows = 0;
  longestLine = 0;
  private line = '1';
  private column = 0;
  private chunk: string[] = [];
  private chunkLength = 0;
  private readonly fd: number;

  constructor(path: string, private readonly columnCount: number) {
    this.kinds = new Array<number>(columnCount).fill(0);
    this.fd = openSync(path, 'w');
  }

  /** The next value of the row (kind 0: NULL). */
  add(kind: number, text: string): void {
    if (kind === 0) {
      this.line += ',';
    } else {
      this.kinds[this.column] |= kind;
      this.line += `,"${text.includes('"') ? text.replace(/"/g, '""') : text}"`;
    }
    this.column++;
  }

  endRow(): void {
    this.line += ','.repeat(this.columnCount - this.column) + '\n';
    // At most 3 bytes a character: measured only when it could matter
    if (this.line.length * 3 > this.longestLine) { this.longestLine = Math.max(this.longestLine, Buffer.byteLength(this.line)); }
    this.chunk.push(this.line);
    this.chunkLength += this.line.length;
    if (this.chunkLength >= CHUNK) { this.flush(); }
    this.rows++;
    this.line = '1';
    this.column = 0;
  }

  close(): void {
    this.flush();
    closeSync(this.fd);
  }

  private flush(): void {
    const bytes = Buffer.from(this.chunk.join(''));
    for (let at = 0; at < bytes.length;) { at += writeSync(this.fd, bytes, at); }
    this.chunk = [];
    this.chunkLength = 0;
  }
}

/** Column names DuckDB accepts together: unique whatever their case ("x", "X" → "x", "X_1"), none empty. */
export function uniqueNames(names: string[]): string[] {
  const used = new Set<string>();
  return names.map((name, i) => {
    const base = name || `column${i}`;
    let unique = base;
    for (let n = 1; used.has(unique.toLowerCase()); n++) { unique = `${base}_${n}`; }
    used.add(unique.toLowerCase());
    return unique;
  });
}
