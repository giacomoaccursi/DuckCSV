/**
 * SQLite databases, read with the SQLite that comes with VS Code's Node.js
 * (DuckDB's own extension adds ~10 MB to each package, can't open files in
 * DuckDB-WASM, and fails on a column holding values of several types, which
 * SQLite allows).
 */

import { statSync } from 'fs';
import { Kind, ListedTable, TableWriter, typeOf, uniqueNames, WrittenTable } from './tableFile';

/** Counting rows reads the whole file: not done on larger ones. */
const COUNT_UP_TO_BYTES = 200 * 1024 * 1024;

function openDatabase(path: string): import('node:sqlite').DatabaseSync {
  let sqlite: typeof import('node:sqlite');
  try {
    sqlite = require('node:sqlite');
  } catch {
    throw new Error('SQLite files need a newer version of VS Code.');
  }
  return new sqlite.DatabaseSync(path, { readOnly: true });
}

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

interface Column { name: string; type: string }

/** The tables, then the views (SQLite's own tables and those behind a full-text index left out). */
export function listSqliteTables(path: string): ListedTable[] {
  const db = openDatabase(path);
  try {
    const found = db.prepare(
      `SELECT name, type FROM pragma_table_list WHERE schema = 'main' AND type IN ('table', 'virtual', 'view') ` +
      `AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY type = 'view', name`
    ).all() as unknown as { name: string; type: string }[];
    const count = statSync(path).size <= COUNT_UP_TO_BYTES;
    return found.map(({ name, type }) => {
      const table: ListedTable = { name, columns: [] };
      try {
        table.columns = columnsOf(db, name).map(c => c.name);
        if (count && type !== 'view') {
          table.rows = Number((db.prepare(`SELECT count(*) AS n FROM ${quote(name)}`).get() as { n: number }).n);
        }
      } catch { /* can't be read (a view of a missing table…): listed, opening it says why */ }
      return table;
    });
  } finally {
    db.close();
  }
}

function columnsOf(db: import('node:sqlite').DatabaseSync, table: string): Column[] {
  // Generated columns included, the hidden ones of virtual tables not
  return db.prepare('SELECT name, type FROM pragma_table_xinfo(?) WHERE hidden <> 1 ORDER BY cid').all(table) as unknown as Column[];
}

/** Text DuckDB writes the same way as a DATE or a TIMESTAMP: nothing is lost reading it as one. */
const DATE = /^(\d{4})-(\d\d)-(\d\d)$/;
const TIMESTAMP = /^(\d{4})-(\d\d)-(\d\d) ([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{0,5}[1-9])?$/;

function dateKind(text: string): number {
  const date = DATE.exec(text) ?? TIMESTAMP.exec(text);
  if (!date) { return Kind.TEXT; }
  const [year, month, day] = [Number(date[1]), Number(date[2]), Number(date[3])];
  if (year === 0 || month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(2000 + year % 400, month, 0)).getUTCDate()) { return Kind.TEXT; }
  return text.length === 10 ? Kind.DATE : Kind.TIMESTAMP;
}

export function readSqliteTable(path: string, table: string, out: string): WrittenTable {
  const db = openDatabase(path);
  try {
    const columns = columnsOf(db, table);
    // Named by position: an object a row, whatever the columns' names
    const statement = db.prepare(`SELECT ${columns.map((c, i) => `${quote(c.name)} AS c${i}`).join(', ') || '*'} FROM ${quote(table)}`);
    statement.setReadBigInts(true);
    const keys = columns.map((_, i) => `c${i}`);
    const dates = columns.map(c => /DATE|TIME/i.test(c.type));
    const writer = new TableWriter(out, columns.length);
    try {
      for (const row of statement.iterate() as Iterable<Record<string, unknown>>) {
        for (let i = 0; i < keys.length; i++) {
          const value = row[keys[i]];
          switch (typeof value) {
            case 'string':
              writer.add(dates[i] ? dateKind(value) : Kind.TEXT, value);
              break;
            case 'bigint':
              writer.add(value > 9007199254740991n || value < -9007199254740991n ? Kind.INTEGER | Kind.LARGE : Kind.INTEGER, String(value));
              break;
            case 'number':
              writer.add(Kind.REAL, Number.isInteger(value) && Math.abs(value) < 1e15 ? `${value}.0` : String(value));
              break;
            case 'object':
              if (value === null) { writer.add(0, ''); } else { writer.add(Kind.BLOB, Buffer.from(value as Uint8Array).toString('hex').toUpperCase()); }
              break;
            default:
              writer.add(0, '');
          }
        }
        writer.endRow();
      }
    } finally {
      writer.close();
    }
    const names = uniqueNames(columns.map(c => c.name));
    return {
      columns: names.map((name, i) => ({ name, type: typeOf(writer.kinds[i]) ?? declaredType(columns[i].type) })),
      rows: writer.rows, longestLine: writer.longestLine,
    };
  } finally {
    db.close();
  }
}

/** The type of a column without values, from its declaration. */
function declaredType(type: string): 'BIGINT' | 'DOUBLE' | 'VARCHAR' {
  return /INT/i.test(type) ? 'BIGINT' : /REAL|FLOA|DOUB/i.test(type) ? 'DOUBLE' : 'VARCHAR';
}
