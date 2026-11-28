/**
 * TableExporter — writes a table back to disk as CSV or Parquet, atomically.
 * CSV: DuckDB's COPY TO writes the file directly (about 5x faster than
 * formatting rows in JavaScript, byte-for-byte the same output); the
 * JavaScript writer is kept for the one case where they differ.
 */

import { createReadStream, createWriteStream } from 'fs';
import { rm, writeFile } from 'fs/promises';
import { pipeline } from 'stream/promises';
import { DuckDbEngine } from './DuckDbEngine';
import { CsvLayout, TableManager, TableMeta, uniqueTempName } from './TableManager';
import { replaceFileAtomic, writeFileAtomic, WriteChunk } from '../shared/atomicWrite';
import { quoteCsvField } from '../shared/csvUtils';
import { SqlBuilder } from './SqlBuilder';

/** Rows per batch of the JavaScript writer (fallback, see copyWritesSameBytes). */
const JS_WRITER_BATCH_SIZE = 50_000;

/** Files not loaded from a CSV (query results, Parquet) are written the usual way. */
const DEFAULT_LAYOUT: CsvLayout = { newline: '\n', bom: false, header: true };

const BOM = '\ufeff';

export class TableExporter {
  constructor(
    private readonly engine: DuckDbEngine,
    private readonly tableManager: TableManager
  ) {}

  async exportTable(tableName: string, outputPath: string, options: { delimiter?: string } = {}): Promise<void> {
    const meta = this.tableManager.getTableMeta(tableName);
    if (!meta) { throw new Error(`Table "${tableName}" not found`); }
    const delimiter = options.delimiter ?? meta.delimiterChar;
    // Written back like the file was: line endings, BOM, header line
    const layout = meta.layout ?? DEFAULT_LAYOUT;

    // Atomic: a temporary file next to the target replaces it in one rename;
    // on any error the original stays untouched (see shared/atomicWrite.ts).
    if (layout.empty && meta.rowCount === 0 && meta.headers.length === 1) {
      // An empty file: DuckDB's "column0" isn't part of it
      await writeFileAtomic(outputPath, async () => { /* nothing to write */ });
    } else if (await this.copyWritesSameBytes(meta)) {
      await replaceFileAtomic(outputPath, tmp => this.writeWithCopy(meta, tmp, delimiter, layout));
    } else {
      await writeFileAtomic(outputPath, write => this.writeWithJs(meta, write, delimiter, layout));
    }
  }

  /** The header line we write ourselves (names as in the file), or '' when COPY writes it. */
  private ownHeaderLine(delimiter: string, layout: CsvLayout): string {
    if (!layout.header || !layout.headerNames) { return ''; }
    return layout.headerNames.map(h => quoteCsvField(h, delimiter)).join(delimiter) + layout.newline;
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
  private async writeWithCopy(meta: TableMeta, tmp: string, delimiter: string, layout: CsvLayout): Promise<void> {
    const q = SqlBuilder.quote;
    const literal = (v: string) => `'${v.replace(/'/g, "''")}'`;
    // COPY writes an empty string as "" (to tell it from NULL): NULLIF keeps it an empty field
    const columns = meta.headers
      .map((h, i) => (meta.columnTypes[i] === 'VARCHAR' ? `NULLIF(${q(h)}, '') AS ${q(h)}` : q(h)))
      .join(', ');
    const order = meta.rowPosColumn ? ` ORDER BY ${q(meta.rowPosColumn)}` : '';
    const headerLine = this.ownHeaderLine(delimiter, layout);
    const prefix = (layout.bom ? BOM : '') + headerLine;
    const copyHeader = layout.header && !headerLine;
    const newline = { '\n': '\\n', '\r\n': '\\r\\n', '\r': '\\r' }[layout.newline];
    const copyTo = async (path: string) => this.engine.query(
      `COPY (SELECT ${columns} FROM ${q(meta.name)}${order}) TO ${literal(path.replace(/\\/g, '/'))} ` +
      `(FORMAT CSV, HEADER ${copyHeader}, DELIMITER ${literal(delimiter)}, QUOTE '"', ESCAPE '"', NEW_LINE ${literal(newline)})`
    );
    if (!prefix) { await copyTo(tmp); return; }

    const rows = `${tmp}-rows.part`;
    try {
      await copyTo(rows);
      await writeFile(tmp, prefix, { flag: 'wx' });
      await pipeline(createReadStream(rows), createWriteStream(tmp, { flags: 'a' }));
    } finally {
      await rm(rows, { force: true }).catch(() => { /* best effort */ });
      // DuckDB writes through its own "tmp_" sibling first
      await rm(rows.replace(/([^/\\]+)$/, 'tmp_$1'), { force: true }).catch(() => { /* best effort */ });
    }
  }

  /** Reference writer: rows read as text in batches and quoted in JavaScript. */
  private async writeWithJs(meta: TableMeta, write: WriteChunk, delimiter: string, layout: CsvLayout): Promise<void> {
    const nl = layout.newline;
    const header = !layout.header ? '' : this.ownHeaderLine(delimiter, layout)
      || meta.headers.map(h => quoteCsvField(h, delimiter)).join(delimiter) + nl;
    await write((layout.bom ? BOM : '') + header);
    const columns = SqlBuilder.selectAsText(meta.headers);
    // Batches must be read in the displayed (position) order
    const { source, cleanup } = await this.orderedSource(meta);
    try {
      for (let offset = 0; ; offset += JS_WRITER_BATCH_SIZE) {
        const result = await this.engine.query(`SELECT ${columns} FROM ${source} LIMIT ${JS_WRITER_BATCH_SIZE} OFFSET ${offset}`);
        if (result.rows.length === 0) { break; }
        await write(result.rows.map(row => row.map(cell => quoteCsvField(cell, delimiter)).join(delimiter)).join(nl) + nl);
        if (result.rows.length < JS_WRITER_BATCH_SIZE) { break; }
      }
    } finally {
      await cleanup();
    }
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

  async exportAsParquet(tableName: string, outputPath: string): Promise<void> {
    const meta = this.tableManager.getTableMeta(tableName);
    if (!meta) { throw new Error(`Table "${tableName}" not found`); }

    // Only the visible columns, in the displayed order
    const { headers } = meta;
    const columns = headers.map(h => SqlBuilder.quote(h)).join(', ');
    // Rows still in their displayed order (nothing inserted or moved since
    // loading) are written as they are stored. Sorting copies every column:
    // a Parquet file of large values (1 GB in memory) could not be saved at
    // all ("Out of Memory", and the engine restart lost the edits).
    const sort = !!meta.rowPosColumn && meta.inOrder === false;
    if (sort) {
      // Compacting the stored table first leaves room for the sort (972 → 511 MB for that file)
      await this.engine.query('CHECKPOINT').catch(() => { /* only an optimization */ });
    }
    const order = sort ? ` ORDER BY ${SqlBuilder.quote(meta.rowPosColumn!)}` : '';
    // The same compression, row groups and key-value metadata as the file loaded (if it was a Parquet file)
    const buffer = await this.engine.exportParquet(`SELECT ${columns} FROM ${SqlBuilder.quote(tableName)}${order}`, meta.parquet ?? {});
    await writeFileAtomic(outputPath, write => write(buffer));
  }

  /** Export a table to the given path, choosing format based on file extension. */
  async exportAuto(tableName: string, outputPath: string, options: { delimiter?: string } = {}): Promise<void> {
    if (outputPath.endsWith('.parquet')) {
      return this.exportAsParquet(tableName, outputPath);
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