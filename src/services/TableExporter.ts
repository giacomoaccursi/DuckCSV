/**
 * TableExporter — writes a table back to disk as CSV or Parquet, atomically.
 * Uses batched SELECT queries and writes from the main thread
 * (DuckDB WASM COPY TO does not write to real filesystem from worker threads).
 */

import { DuckDbEngine } from './DuckDbEngine';
import { TableManager, uniqueTempName } from './TableManager';
import { writeFileAtomic } from '../shared/atomicWrite';
import { quoteCsvField } from '../shared/csvUtils';
import { SqlBuilder } from './SqlBuilder';
import { EXPORT_BATCH_SIZE } from '../shared/constants';

export class TableExporter {
  constructor(
    private readonly engine: DuckDbEngine,
    private readonly tableManager: TableManager
  ) {}

  async exportTable(tableName: string, outputPath: string, options: { delimiter?: string } = {}): Promise<void> {
    const meta = this.tableManager.getTableMeta(tableName);
    if (!meta) { throw new Error(`Table "${tableName}" not found`); }

    const { headers } = meta;
    const delimiterChar = options.delimiter ?? meta.delimiterChar;
    // Read values as DuckDB-formatted text so Save doesn't alter them
    const columns = SqlBuilder.selectAsText(headers);

    const headerLine = headers.map(h => quoteCsvField(h, delimiterChar)).join(delimiterChar);

    // Atomic: the original file is replaced only once the new content is
    // complete; on any error it stays untouched (see shared/atomicWrite.ts).
    await writeFileAtomic(outputPath, async write => {
      await write(headerLine + '\n');

      // Rows in their displayed (position) order. If inserts/undo changed the
      // order, materialize it once so batches can be read in insertion order.
      const { source, cleanup } = await this.orderedSource(tableName);
      try {
        let offset = 0;
        while (true) {
          const result = await this.engine.query(
            `SELECT ${columns} FROM ${source} LIMIT ${EXPORT_BATCH_SIZE} OFFSET ${offset}`
          );
          if (result.rows.length === 0) { break; }

          const lines: string[] = [];
          for (const row of result.rows) {
            lines.push(row.map(cell => quoteCsvField(cell, delimiterChar)).join(delimiterChar));
          }
          await write(lines.join('\n') + '\n');

          if (result.rows.length < EXPORT_BATCH_SIZE) { break; }
          offset += EXPORT_BATCH_SIZE;
        }
      } finally {
        await cleanup();
      }
    });
  }

  async exportAsParquet(tableName: string, outputPath: string): Promise<void> {
    const meta = this.tableManager.getTableMeta(tableName);
    if (!meta) { throw new Error(`Table "${tableName}" not found`); }

    // Only the visible columns, in the displayed order
    const { headers } = meta;
    const columns = headers.map(h => SqlBuilder.quote(h)).join(', ');
    const order = meta.rowPosColumn ? ` ORDER BY ${SqlBuilder.quote(meta.rowPosColumn)}` : '';
    const buffer = await this.engine.exportParquet(`SELECT ${columns} FROM ${SqlBuilder.quote(tableName)}${order}`, 'ZSTD');
    await writeFileAtomic(outputPath, write => write(buffer));
  }

  /** Table (or temp copy) whose physical order is the displayed row order. */
  private async orderedSource(tableName: string): Promise<{ source: string; cleanup: () => Promise<void> }> {
    const meta = this.tableManager.getTableMeta(tableName);
    const quoted = SqlBuilder.quote(tableName);
    if (!meta?.rowPosColumn || meta.inOrder !== false) {
      return { source: quoted, cleanup: async () => {} };
    }
    const temp = SqlBuilder.quote(uniqueTempName('__export_'));
    await this.engine.query(`CREATE TEMP TABLE ${temp} AS SELECT * FROM ${quoted} ORDER BY ${SqlBuilder.quote(meta.rowPosColumn)}`);
    return {
      source: temp,
      cleanup: async () => { await this.engine.query(`DROP TABLE IF EXISTS ${temp}`).catch(() => { /* best effort */ }); },
    };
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