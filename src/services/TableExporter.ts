/**
 * TableExporter — writes a table back to disk as CSV or Parquet, atomically.
 * CSV: DuckDB's COPY TO writes the file directly (about 5x faster than
 * formatting rows in JavaScript, byte-for-byte the same output); the
 * JavaScript writer is kept for the one case where they differ.
 */

import { createReadStream, createWriteStream } from 'fs';
import { mkdtemp, open, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { pipeline } from 'stream/promises';
import { DuckDbEngine } from './DuckDbEngine';
import { CsvLayout, TableManager, TableMeta, uniqueTempName } from './TableManager';
import { replaceFileAtomic, writeFileAtomic, WriteChunk } from '../shared/atomicWrite';
import { quoteCsvField } from '../shared/csvUtils';
import { CsvFidelity } from './csvFidelity';
import { SqlBuilder } from './SqlBuilder';
import { TextEncoding, writeEncoded } from '../shared/textEncoding';

/** Rows per batch of the JavaScript writer (fallback, see copyWritesSameBytes). */
const JS_WRITER_BATCH_SIZE = 50_000;
/** Most rows written one by one between COPY's pieces (see specialRows): more, and all are written by the JavaScript writer. */
const MAX_OWN_ROWS = 200;

/** Tables taking this much (loaded, uncompressed) are sorted in pieces to save them (see inPositionOrder). */
export const SORT_IN_PIECES_FROM_BYTES = 256 * 1024 * 1024;
/** About how much of a table each piece sorts (or writes, see CSV_IN_PIECES_FROM_BYTES). */
const SORT_PIECE_BYTES = 64 * 1024 * 1024;
/** Tables taking this much are written to CSV in pieces even when in order (see inPositionOrder). */
export const CSV_IN_PIECES_FROM_BYTES = 256 * 1024 * 1024;

/** Files not loaded from a CSV (query results, Parquet) are written the usual way. */
const DEFAULT_LAYOUT: CsvLayout = { newline: '\n', bom: false, header: true };

const BOM = '\ufeff';

export class TableExporter {
  constructor(
    private readonly engine: DuckDbEngine,
    private readonly tableManager: TableManager
  ) {}

  /**
   * `encoding`: in place of the file's own (a file in Windows-1252 saved as
   * UTF-8, with the byte order mark Excel needs to read it). `like`: the file
   * a table with no layout of its own (a query's result) is of: its line
   * breaks, byte order mark and quoting are kept (not its encoding: the result
   * may hold what the encoding can't).
   */
  async exportTable(tableName: string, outputPath: string, options: { delimiter?: string; encoding?: TextEncoding; like?: CsvLayout } = {}): Promise<void> {
    const meta = this.tableManager.getTableMeta(tableName);
    if (!meta) { throw new Error(`Table "${tableName}" not found`); }
    const delimiter = options.delimiter ?? meta.delimiterChar;
    // Written back like the file was: line endings, BOM, header line
    const like = options.like;
    let layout = meta.layout ?? (like
      ? { ...DEFAULT_LAYOUT, newline: like.newline, bom: like.bom && !like.encoding, quote: like.quote, escape: like.escape }
      : DEFAULT_LAYOUT);
    if (options.encoding === 'utf-8' && layout.encoding) { layout = { ...layout, encoding: undefined, bom: true }; }

    // Not in UTF-8: written in UTF-8 first, then in its encoding over the file
    const encoding = options.encoding && options.encoding !== 'utf-8' ? options.encoding : layout.encoding;
    if (encoding) {
      const dir = await mkdtemp(join(tmpdir(), 'duckcsv-save-'));
      try {
        const utf8 = join(dir, 'table.csv');
        await this.writeCsv(meta, utf8, delimiter, { ...layout, bom: false });
        await writeFileAtomic(outputPath, write => writeEncoded(utf8, encoding, write));
      } finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => { /* best effort */ });
      }
      return;
    }
    await this.writeCsv(meta, outputPath, delimiter, layout);
  }

  private async writeCsv(meta: TableMeta, outputPath: string, delimiter: string, layout: CsvLayout): Promise<void> {
    let special: number[] | undefined;
    // What the file has that COPY can't write (blank lines): its own writer
    const fidelity = await this.fidelityToWrite(meta);
    // Atomic: a temporary file next to the target replaces it in one rename;
    // on any error the original stays untouched (see shared/atomicWrite.ts).
    if (layout.empty && meta.rowCount === 0 && meta.headers.length === 1) {
      // An empty file: DuckDB's "column0" isn't part of it
      await writeFileAtomic(outputPath, async () => { /* nothing to write */ });
    } else if (!fidelity && await this.copyWritesSameBytes(meta)) {
      await replaceFileAtomic(outputPath, async tmp => {
        await this.writeWithCopy(meta, tmp, delimiter, layout);
        if (layout.noFinalNewline) { await dropFinalNewline(tmp, layout.newline); }
      });
    } else if (fidelity && await this.copyWritesSameBytes(meta) && (special = await this.specialRows(meta, fidelity))) {
      // A few rows differ from what COPY writes (blank lines before them, quoting of their own): written by us,
      // all the rows between them by COPY
      const rows = special;
      await replaceFileAtomic(outputPath, async tmp => {
        await this.writeWithCopyAndRows(meta, tmp, delimiter, layout, fidelity, rows);
        if (layout.noFinalNewline && fidelity.trailing.length === 0) { await dropFinalNewline(tmp, layout.newline); }
      });
    } else {
      await writeFileAtomic(outputPath, write => this.writeWithJs(meta, write, delimiter, layout, fidelity));
    }
  }

  /**
   * The rows (ids, in order) that COPY can't write as the file had them, when they are few enough to write one
   * by one between its pieces; none when too many, or when the rows are not in order in the table.
   */
  private async specialRows(meta: TableMeta, fidelity: CsvFidelity): Promise<number[] | undefined> {
    if (!meta.rowIdColumn || !meta.rowPosColumn || meta.inOrder === false) { return undefined; }
    // Cells by column: a long list says at once that this is not "a few"
    let entries = 0;
    for (const rows of [...fidelity.quotedCells.values(), ...fidelity.plainCells.values()]) { entries += rows.length; }
    if (entries > MAX_OWN_ROWS * 10) { return undefined; }
    const ids = new Set<number>();
    for (const id of fidelity.before.keys()) { if (id >= 0) { ids.add(id); } }
    for (const rows of [...fidelity.quotedCells.values(), ...fidelity.plainCells.values()]) { for (const id of rows) { ids.add(id); } }
    if (ids.size > MAX_OWN_ROWS) { return undefined; }
    if (ids.size === 0) { return []; }
    // Those still in the table, in the order they are in
    const found = await this.engine.query(
      `SELECT ${SqlBuilder.quote(meta.rowIdColumn)} FROM ${SqlBuilder.quote(meta.name)} ` +
      `WHERE ${SqlBuilder.idsIn(SqlBuilder.quote(meta.rowIdColumn), [...ids])} ORDER BY ${SqlBuilder.quote(meta.rowPosColumn)}`
    );
    return found.rows.map(row => Number(row[0]));
  }

  /** What was read from the file besides its values (see csvFidelity), when something is left to write back. */
  private async fidelityToWrite(meta: TableMeta): Promise<CsvFidelity | undefined> {
    const found = await meta.fidelity;
    if (!found) { return undefined; }
    return found.before.size > 0 || found.trailing.length > 0 || found.quotedCells.size > 0 || found.plainCells.size > 0 ? found : undefined;
  }

  /**
   * The header line, when not as DuckDB writes it: other names than the
   * table's, or quoted as the file had it (DuckDB quotes a name whose column
   * it is told to quote).
   */
  private ownHeaderLine(delimiter: string, layout: CsvLayout, headers?: string[]): string {
    if (!layout.header || (!layout.headerNames && !layout.quoted)) { return ''; }
    const names = layout.headerNames ?? headers ?? [];
    const force = !!layout.quoted?.header;
    return names.map(h => quoteCsvField(h, delimiter, force, layout)).join(delimiter) + layout.newline;
  }

  /**
   * DuckDB's CSV writer quotes values that start with "#" (comment protection)
   * where the JavaScript writer does not; everything else is byte-for-byte the
   * same. Use COPY unless a header or a text value starts with "#".
   */
  private async copyWritesSameBytes(meta: TableMeta): Promise<boolean> {
    if (meta.headers.some(h => h.startsWith('#'))) { return false; }
    const text = meta.headers.filter((_, i) => meta.columnTypes[i] === 'VARCHAR');
    if (text.length === 0) { return true; }
    const check = text.map(h => `starts_with(${SqlBuilder.quote(h)}, '#')`).join(' OR ');
    const r = await this.engine.query(`SELECT count(*) FROM (SELECT 1 FROM ${SqlBuilder.quote(meta.name)} WHERE ${check} LIMIT 1)`);
    return Number(r.rows[0][0]) === 0;
  }

  /**
   * Fast path: DuckDB writes the file (values formatted like CAST AS VARCHAR).
   * A BOM or a header line of our own goes first: then COPY writes the rows
   * to a second temporary file, appended after them.
   */
  /** What COPY writes of the table: its columns as text (an empty one kept empty, quoted as the file had it), and its FORCE_QUOTE. */
  private copySelect(meta: TableMeta, layout: CsvLayout): { columns: string; forceQuote: string } {
    const q = SqlBuilder.quote;
    // COPY writes an empty string as "" (to tell it from NULL): NULLIF keeps it an empty field
    // A cell whose file text was kept ("1.50") is written with it (see TableManager.keepOriginalText)
    const textOf = this.tableManager.shownTextOf(meta);
    // A column quoted where it needn't be: forced (as text; its empty fields "" too, if they were)
    const quoted = (i: number) => layout.quoted?.columns[i];
    const columns = meta.headers
      .map((h, i) => {
        const text = meta.textColumns?.[i] && textOf ? textOf(i, '') : meta.columnTypes[i] === 'VARCHAR' ? q(h) : `CAST(${q(h)} AS VARCHAR)`;
        if (quoted(i) === 'all') { return `coalesce(${text}, '') AS ${q(h)}`; }
        if (quoted(i) === 'values') { return `NULLIF(${text}, '') AS ${q(h)}`; }
        return meta.columnTypes[i] === 'VARCHAR' ? `NULLIF(${q(h)}, '') AS ${q(h)}`
          : meta.textColumns?.[i] && textOf ? `${textOf(i, '')} AS ${q(h)}` : q(h);
      })
      .join(', ');
    const forced = meta.headers.filter((_, i) => quoted(i));
    return { columns, forceQuote: forced.length > 0 ? `, FORCE_QUOTE (${forced.map(q).join(', ')})` : '' };
  }

  private async writeWithCopy(meta: TableMeta, tmp: string, delimiter: string, layout: CsvLayout): Promise<void> {
    const literal = (v: string) => `'${v.replace(/'/g, "''")}'`;
    const { columns, forceQuote } = this.copySelect(meta, layout);
    const headerLine = this.ownHeaderLine(delimiter, layout, meta.headers);
    const prefix = (layout.bom ? BOM : '') + headerLine;
    const copyHeader = layout.header && !headerLine;
    const newline = { '\n': '\\n', '\r\n': '\\r\\n', '\r': '\\r' }[layout.newline];
    // The file's own quote character (none: DuckDB's)
    const quote = layout.quote || '"';
    const pieces = await this.inPositionOrder(meta, columns, CSV_IN_PIECES_FROM_BYTES);
    const copyTo = async (query: string, path: string, header: boolean) => this.engine.query(
      `COPY (${query}) TO ${literal(path.replace(/\\/g, '/'))} ` +
      `(FORMAT CSV, HEADER ${header}, DELIMITER ${literal(delimiter)}, QUOTE ${literal(quote)}, ESCAPE ${literal(layout.escape ?? quote)}, NEW_LINE ${literal(newline)}${forceQuote})`
    );
    if (!prefix && pieces.length === 1) { await copyTo(pieces[0], tmp, copyHeader); return; }

    // A prefix of our own and/or several pieces: written one after the other
    const parts = pieces.map((_, i) => `${tmp}-rows-${i}.part`);
    try {
      for (let i = 0; i < pieces.length; i++) { await copyTo(pieces[i], parts[i], copyHeader && i === 0); }
      await writeFile(tmp, prefix, { flag: 'wx' });
      for (const part of parts) { await pipeline(createReadStream(part), createWriteStream(tmp, { flags: 'a' })); }
    } finally {
      for (const part of parts) {
        await rm(part, { force: true }).catch(() => { /* best effort */ });
        // DuckDB writes through its own "tmp_" sibling first
        await rm(part.replace(/([^/\\]+)$/, 'tmp_$1'), { force: true }).catch(() => { /* best effort */ });
      }
    }
  }

  /**
   * The cells of a row written as the file had them: quoted when their column is (a style), or this cell was, and
   * not when this one was not (see CsvFidelity). `id`: the row's id.
   */
  private cellQuoter(meta: TableMeta, delimiter: string, layout: CsvLayout, fidelity?: CsvFidelity): (cell: string, i: number, id: number) => string {
    // The cells quoted (or not) unlike their column, by the column's id, as sets of row ids
    const cells = (found: Map<number, number[]>) => new Map([...found].map(([id, rows]) => [id, new Set(rows)]));
    const quotedCells = fidelity ? cells(fidelity.quotedCells) : new Map<number, Set<number>>();
    const plainCells = fidelity ? cells(fidelity.plainCells) : new Map<number, Set<number>>();
    const columnIds = meta.headers.map((_, i) => this.tableManager.columnId(meta.name, i));
    return (cell, i, id) => {
      const style = layout.quoted?.columns[i];
      let force = style === 'all' || (style === 'values' && cell !== '');
      // This cell, unlike the rest of its column
      if (quotedCells.get(columnIds[i])?.has(id)) {
        force = true;
      } else if (plainCells.get(columnIds[i])?.has(id)) {
        // As the file has it, unquoted — a quote inside it too, unless that would be read as the start of a quoted field
        const quote = layout.quote || '"';
        if (!cell.includes(delimiter) && !cell.includes('\n') && !cell.includes('\r') && !cell.startsWith(quote)) { return cell; }
        force = false;
      }
      return quoteCsvField(cell, delimiter, force, layout);
    };
  }

  /**
   * COPY writes the rows between `rows` (ids of the few that differ, in order), we write those: the lines
   * before each, the quoting of its cells. Everything else of the file (its byte order mark, the lines before
   * the header, the lines after the last row) as the JavaScript writer would.
   */
  private async writeWithCopyAndRows(
    meta: TableMeta, tmp: string, delimiter: string, layout: CsvLayout, fidelity: CsvFidelity, rows: number[]
  ): Promise<void> {
    const q = SqlBuilder.quote;
    const literal = (v: string) => `'${v.replace(/'/g, "''")}'`;
    const nl = layout.newline;
    const idColumn = q(meta.rowIdColumn!);
    const posColumn = q(meta.rowPosColumn!);
    const table = q(meta.name);
    const { columns, forceQuote } = this.copySelect(meta, layout);
    const around = (kept: string[] | undefined) => (kept ?? []).map(line => line + nl).join('');
    const header = !layout.header ? '' : this.ownHeaderLine(delimiter, layout, meta.headers)
      || meta.headers.map(h => quoteCsvField(h, delimiter, false, layout)).join(delimiter) + nl;
    const quote = layout.quote || '"';
    const newline = { '\n': '\\n', '\r\n': '\\r\\n', '\r': '\\r' }[layout.newline];
    const copyTo = (query: string, path: string) => this.engine.query(
      `COPY (${query}) TO ${literal(path.replace(/\\/g, '/'))} ` +
      `(FORMAT CSV, HEADER false, DELIMITER ${literal(delimiter)}, QUOTE ${literal(quote)}, ESCAPE ${literal(layout.escape ?? quote)}, NEW_LINE ${literal(newline)}${forceQuote})`
    );
    // The rows between two of ours, by position (the ids' own: exact)
    const after = (id: number) => `${posColumn} > (SELECT ${posColumn} FROM ${table} WHERE ${idColumn} = ${id})`;
    const before = (id: number) => `${posColumn} < (SELECT ${posColumn} FROM ${table} WHERE ${idColumn} = ${id})`;
    const between = (from: number | undefined, to: number | undefined) => {
      const where = [from === undefined ? '' : after(from), to === undefined ? '' : before(to)].filter(Boolean).join(' AND ');
      return `SELECT ${columns} FROM ${table}${where ? ` WHERE ${where}` : ''}`;
    };
    const quoteCell = this.cellQuoter(meta, delimiter, layout, fidelity);
    const selectOwn = SqlBuilder.selectAsText(meta.headers, undefined, undefined, this.tableManager.shownTextOf(meta));

    const parts: { file: string }[] = [];
    try {
      await writeFile(tmp, (layout.bom ? BOM : '') + around(fidelity.before.get(-1)) + header, { flag: 'wx' });
      const append = async (text: string) => { await writeFile(tmp, text, { flag: 'a' }); };
      for (let i = 0; i <= rows.length; i++) {
        const file = `${tmp}-rows-${i}.part`;
        parts.push({ file });
        await copyTo(between(rows[i - 1], rows[i]), file);
        await pipeline(createReadStream(file), createWriteStream(tmp, { flags: 'a' }));
        if (i < rows.length) {
          const id = rows[i];
          const result = await this.engine.query(`SELECT ${selectOwn} FROM ${table} WHERE ${idColumn} = ${id}`);
          await append(around(fidelity.before.get(id)) + result.rows[0].map((cell, c) => quoteCell(cell, c, id)).join(delimiter) + nl);
        }
      }
      await append(around(fidelity.trailing));
    } finally {
      for (const { file } of parts) {
        await rm(file, { force: true }).catch(() => { /* best effort */ });
        // DuckDB writes through its own "tmp_" sibling first
        await rm(file.replace(/([^/\\]+)$/, 'tmp_$1'), { force: true }).catch(() => { /* best effort */ });
      }
    }
  }

  /** Reference writer: rows read as text in batches and quoted in JavaScript. */
  private async writeWithJs(meta: TableMeta, write: WriteChunk, delimiter: string, layout: CsvLayout, fidelity?: CsvFidelity): Promise<void> {
    const nl = layout.newline;
    const header = !layout.header ? '' : this.ownHeaderLine(delimiter, layout, meta.headers)
      || meta.headers.map(h => quoteCsvField(h, delimiter, false, layout)).join(delimiter) + nl;
    // Each line break is written with what follows it: the last one only if the file had it
    let owed = '';
    const lines = async (text: string) => { await write(owed + text.slice(0, -nl.length)); owed = nl; };
    if (layout.bom) { await write(BOM); }
    // The lines that are no record, as the file has them: blank, comments, those skipped at the top
    const around = (kept: string[] | undefined) => (kept ?? []).map(line => line + nl).join('');
    const preamble = around(fidelity?.before.get(-1));
    if (preamble) { await lines(preamble); }
    if (header) { await lines(header); }
    // Each row's id comes with it: the blank lines before it, the way its fields are quoted, are the row's
    const rowId = fidelity && meta.rowIdColumn ? `, ${SqlBuilder.quote(meta.rowIdColumn)}` : '';
    const quote = this.cellQuoter(meta, delimiter, layout, fidelity);
    const columns = SqlBuilder.selectAsText(meta.headers, undefined, undefined, this.tableManager.shownTextOf(meta)) + rowId;
    // Batches must be read in the displayed (position) order
    const { source, cleanup } = await this.orderedSource(meta);
    try {
      for (let offset = 0; ; offset += JS_WRITER_BATCH_SIZE) {
        const result = await this.engine.query(`SELECT ${columns} FROM ${source} LIMIT ${JS_WRITER_BATCH_SIZE} OFFSET ${offset}`);
        if (result.rows.length === 0) { break; }
        const text = result.rows.map(row => {
          const id = rowId ? Number(row.pop()) : -1;
          return around(fidelity?.before.get(id)) + row.map((cell, i) => quote(cell, i, id)).join(delimiter) + nl;
        }).join('');
        await lines(text);
        if (result.rows.length < JS_WRITER_BATCH_SIZE) { break; }
      }
    } finally {
      await cleanup();
    }
    if (!layout.noFinalNewline) { await write(owed + around(fidelity?.trailing)); }
  }

  /** Table (or temp copy) whose physical order is the displayed row order. */
  private async orderedSource(meta: TableMeta): Promise<{ source: string; cleanup: () => Promise<void> }> {
    const quoted = SqlBuilder.quote(meta.name);
    if (!meta.rowPosColumn || meta.inOrder !== false) {
      return { source: quoted, cleanup: async () => {} };
    }
    const temp = SqlBuilder.quote(uniqueTempName('__export_'));
    await this.engine.query(`CREATE TEMP TABLE ${temp} AS SELECT * FROM ${quoted} ORDER BY ${SqlBuilder.quote(meta.rowPosColumn)}`);
    return {
      source: temp,
      cleanup: async () => { await this.engine.query(`DROP TABLE IF EXISTS ${temp}`).catch(() => { /* best effort */ }); },
    };
  }

  /**
   * Queries whose rows, one after the other, are the table's rows in their
   * displayed order (`columns` of each):
   *  - rows still in order (nothing inserted or moved since loading, the
   *    usual case): the table as stored — one query, no sort. With
   *    `splitFromBytes` (CSV), a table that large is written in ranges of
   *    rowids (the stored order): DuckDB-WASM holds a whole CSV file in
   *    memory while writing it, and the user's 1 GB Parquet file could not
   *    be saved as CSV ("failed to re-allocate block of 1073741824 bytes");
   *  - otherwise one sort by position, except for a very large table: there
   *    sorting copied every column (with the user's 1 GB Parquet file it ran
   *    out of memory), so each query sorts one range of positions of about
   *    SORT_PIECE_BYTES. Consecutive ranges, each sorted: in order.
   */
  private async inPositionOrder(meta: TableMeta, columns: string, splitFromBytes?: number): Promise<string[]> {
    const q = SqlBuilder.quote;
    const table = q(meta.name);
    // Native DuckDB sorts and writes any table in one go (spilling to disk): no pieces
    const bytes = await this.engine.engineKind() === 'native' ? 0 : this.tableManager.loadedBytes(meta.name);
    const rows = Math.max(1, meta.rowCount);
    if (!meta.rowPosColumn || meta.inOrder !== false) {
      if (splitFromBytes === undefined || bytes < splitFromBytes) { return [`SELECT ${columns} FROM ${table}`]; }
      const end = Number((await this.engine.query(`SELECT coalesce(max(rowid), -1) + 1 FROM ${table}`)).rows[0][0]);
      const perPiece = Math.max(1, Math.floor((end * SORT_PIECE_BYTES) / bytes));
      const pieces: string[] = [];
      for (let from = 0; from < end; from += perPiece) {
        pieces.push(`SELECT ${columns} FROM ${table} WHERE rowid >= ${from} AND rowid < ${from + perPiece}`);
      }
      return pieces.length > 0 ? pieces : [`SELECT ${columns} FROM ${table}`];
    }
    const pos = q(meta.rowPosColumn);
    const perPiece = Math.max(1, Math.floor((rows * SORT_PIECE_BYTES) / Math.max(1, bytes)));
    if (bytes < SORT_IN_PIECES_FROM_BYTES || perPiece >= rows) { return [`SELECT ${columns} FROM ${table} ORDER BY ${pos}`]; }
    const bounds = (await this.engine.query(
      `SELECT ${pos} FROM (SELECT ${pos}, row_number() OVER (ORDER BY ${pos}) - 1 AS rn FROM ${table}) ` +
      `WHERE rn > 0 AND rn % ${perPiece} = 0 ORDER BY 1`
    )).rows.map(r => Number(r[0])).filter(Number.isFinite);
    const edges: (number | undefined)[] = [undefined, ...bounds, undefined];
    const pieces: string[] = [];
    for (let i = 0; i < edges.length - 1; i++) {
      const lo = edges[i] === undefined ? 'true' : `${pos} >= ${edges[i]}`;
      const hi = edges[i + 1] === undefined ? 'true' : `${pos} < ${edges[i + 1]}`;
      pieces.push(`SELECT ${columns} FROM ${table} WHERE ${lo} AND ${hi} ORDER BY ${pos}`);
    }
    return pieces;
  }

  async exportAsParquet(tableName: string, outputPath: string, compression?: string): Promise<void> {
    const meta = this.tableManager.getTableMeta(tableName);
    if (!meta) { throw new Error(`Table "${tableName}" not found`); }

    // Only the visible columns, in the displayed order
    const columns = meta.headers.map(h => SqlBuilder.quote(h)).join(', ');
    const pieces = await this.inPositionOrder(meta, columns);
    // The same compression (unless one was chosen), row groups and key-value metadata as the file loaded (if it was a Parquet file)
    const options = { ...(meta.parquet ?? {}), ...(compression ? { compression } : {}) };
    await replaceFileAtomic(outputPath, tmp =>
      this.engine.writeParquet(pieces[0], tmp, { ...options, pieces: pieces.length > 1 ? pieces : undefined }));
  }

  /** Export a table to the given path, choosing format based on file extension. */
  async exportAuto(
    tableName: string, outputPath: string, options: { delimiter?: string; compression?: string; encoding?: TextEncoding; like?: CsvLayout } = {}
  ): Promise<void> {
    // A query of the user's may have read the file itself (SELECT * FROM
    // 'data.parquet'): DuckDB then has it open — on Windows the file could not
    // be replaced ("in use by another program": DuckCSV itself), and a later
    // read could see what DuckDB kept of the old file. Released first.
    await this.engine.dropFile?.(outputPath).catch(() => { /* best effort */ });
    // Any case, like when it was opened (DATA.PARQUET is a Parquet file)
    if (outputPath.toLowerCase().endsWith('.parquet')) {
      return this.exportAsParquet(tableName, outputPath, options.compression);
    }
    return this.exportTable(tableName, outputPath, options);
  }

  /**
   * Delimiter to use when saving a copy at `outputPath`: .tsv means tabs, and
   * a tab-separated table saved as .csv uses commas; otherwise keep the table's.
   */
  static delimiterFor(outputPath: string, current: string): string {
    const lower = outputPath.toLowerCase();
    if (lower.endsWith('.tsv')) { return '\t'; }
    if (lower.endsWith('.csv') && current === '\t') { return ','; }
    return current;
  }
}

/** Remove the line break the file ends with, if it does (COPY always writes one). */
async function dropFinalNewline(path: string, newline: string): Promise<void> {
  const handle = await open(path, 'r+');
  try {
    const size = (await handle.stat()).size;
    const length = Buffer.byteLength(newline);
    if (size < length) { return; }
    const end = Buffer.alloc(length);
    await handle.read(end, 0, length, size - length);
    if (end.toString('latin1') === newline) { await handle.truncate(size - length); }
  } finally {
    await handle.close();
  }
}
