/**
 * TableManager — manages loading/dropping tables, metadata, data pages, and mutations.
 *
 * Sorted / filtered / searched grids (and the file order after positional
 * inserts) are read through a "view": a temp table mapping each displayed
 * position to a row (__pos → __key = the table's rowid). Values are always
 * read from the table itself; pages are read by position range. The view is
 * rebuilt only when the sort / filter / search changes or rows come back.
 *
 * Row identity: tables loaded from files get two internal columns (see
 * shared/internalColumns.ts): a stable row id, used by every mutation and sent
 * to the webview as "rowid", and a logical position defining the row order.
 * The table is never rebuilt, so ids never change.
 *
 * Mutation strategy:
 * - updateCell: UPDATE in the table (the view is untouched: rows stay where they are)
 * - addRow (append): INSERT at the last position + append to the view
 * - addRowAt (positional): INSERT at the midpoint position + view rebuilt on next read
 * - deleteRows: DELETE from the table and the view (the view keeps a gap, see viewGaps)
 * - restoreRows (redo of insert): INSERT with the same id and position
 * - stashRows / restoreStash (delete and its undo): the rows kept in a temporary table, put back as they were
 */

import { IQueryEngine } from './IQueryEngine';
import { SqlBuilder, TextOf } from './SqlBuilder';
import { attachDatabase, databaseKind, databaseTables } from './databaseSource';
import { listTables, readTable } from './tableFileSource';
import type { TableFileKind } from '../workers/table-reader';
import { readJsonFile } from './jsonSource';
import { NotObjects, eachObjectTexts } from '../json/objectTexts';
import { detectEncoding, encodingLabel, TextEncoding, utf8Copy } from '../shared/textEncoding';
import { mergeStructures, safeStructure } from '../shared/jsonStructure';
import { FileFormat, fileFormat } from '../shared/fileFormat';
import { OWN_CATALOGS } from '../shared/internalColumns';
import { SortState, ColumnFilters, ColumnProfile, SelectionStatsPayload, NestedValues, FileInfo } from '../types';
import * as vscode from 'vscode';
import { basename, extname, join } from 'path';
import { mkdtemp, open, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { needsSafeAlias, withSafeSourcePath } from '../shared/safeSourcePath';
import { BLOCK_SIZE, CELL_TEXT_LIMIT, NESTED_JSON_LIMIT } from '../shared/constants';
import { isInternalColumn, INTERNAL_PREFIX, ROW_ID_COLUMN, ROW_POS_COLUMN } from '../shared/internalColumns';
import { log } from '../shared/log';
import { QuotedColumn, quoteCsvField, quotedFields } from '../shared/csvUtils';
import { CsvFidelity, scanCsvFidelity } from './csvFidelity';

/** Where a database's table comes from, and whether the grid can show it yet (see openDatabaseTable). */
export interface DatabaseTableSource {
  schema: string;
  table: string;
  isView: boolean;
  opened: boolean;
  /** Read by us, not DuckDB (a SQLite file): not in DuckDB until opened, then in memory. */
  reader?: TableFileKind;
  /** Its number of rows is known before it is opened. */
  counted?: boolean;
}

export interface TableMeta {
  name: string;
  filePath: string;
  delimiter: string;
  delimiterChar: string;
  headers: string[];
  columnTypes: string[];
  originalTypes: string[]; // Types assigned by DuckDB at load time
  rowCount: number;
  useOrigRid?: boolean; // Use __orig_rid column as rowid in view (for query results)
  mtime?: number; // mtime of the file when it was loaded into DuckDB
  /** A table of a database file (filePath), read from it: read-only, see loadDatabase. */
  database?: DatabaseTableSource;
  /** Column addressing its rows where DuckDB's own rowid can't (a view over a database's table). */
  keyColumn?: string;
  /** Internal stable row id column (tables loaded from files). */
  rowIdColumn?: string;
  /** Internal row position column (tables loaded from files). */
  rowPosColumn?: string;
  /** Next id for a new row. */
  nextRowId?: number;
  /** True while the physical scan order equals the position order (fast pagination). */
  inOrder?: boolean;
  /** Rows of the file that could not be read (not loaded: saving over the file removes them). */
  rejectedRows?: number;
  /** A few examples of rejected rows, for messages. */
  rejectedSamples?: { line: number; error: string }[];
  /**
   * The file's quoting could not be read reliably (e.g. an unterminated
   * quote made DuckDB read it without quote handling): number of fields that
   * start with a quote character, shown literally and rewritten by a save.
   */
  quoteSuspectCells?: number;
  /** Line of the first quoting problem, when it could be located. */
  quoteIssueLine?: number;
  /**
   * CSV only: columns whose cells are kept as the file writes them where
   * DuckDB's form differs ("1.50", not 1.5), by column index: the hidden
   * column holding that text (NULL where DuckDB's form is the same). See
   * keepOriginalText.
   */
  textColumns?: Record<number, string>;
  /** CSV only: how the file is laid out, kept when saving. */
  layout?: CsvLayout;
  /**
   * CSV only: what reading the file forgot and saving writes back — blank
   * lines, fields quoted unlike their column (see csvFidelity) — read in the
   * background after the file loads (undefined: nothing to keep).
   */
  fidelity?: Promise<CsvFidelity | undefined>;
  /** Excel: rows above the sheet's table (a title, notes), not shown. */
  skippedRows?: number;
  /**
   * Each column's id, by position: it stays the same when columns are
   * inserted, moved or deleted (and deleted ones come back with it), so the
   * undo history's commands find their column (see columnId).
   */
  columnIds?: number[];
  nextColumnId?: number;
  /**
   * CSV only: columns holding JSON (objects or lists in every cell), read
   * as nested values to query (payload.customer.name), by column id: the
   * structure each is read with (see openJsonColumns). Their cells' text is
   * kept (textColumns): shown and saved as written.
   */
  jsonColumns?: Record<number, string>;
  /** Each column of JSON as a table of its own (a view, see makeJsonTables), by column id. */
  jsonTables?: Record<number, string>;
  /** The file's format (files only). */
  format?: FileFormat;
  /** Parquet only: how it was written, kept when saving. */
  parquet?: ParquetWriteOptions;
}

/** A CSV file's dialect as DuckDB sniffed it. */
interface CsvDialect {
  delimiter: string;
  quote: string;
  escape: string;
  /** Lines before the table, and the character starting a comment line ('' for none). */
  skipRows: number;
  comment: string;
  newline?: CsvLayout['newline'];
  header?: boolean;
  /** The line limit it was sniffed with, when its lines are longer than DuckDB reads by default. */
  lineLimit?: number;
  /** Numbers written with a decimal comma and dots between thousands (1.234,56): see usesDecimalComma. */
  decimalComma?: boolean;
}

/**
 * How a CSV file is laid out, so that saving writes it back the same way
 * (see TableExporter): only the edited values change.
 */
export interface CsvLayout {
  /** Line ending between records (a line break inside a quoted value is kept as it is). */
  newline: '\n' | '\r\n' | '\r';
  /** The file starts with a UTF-8 byte order mark (Excel needs it to read accents). */
  bom: boolean;
  /** Its numbers are written 1.234,56 (read so; numbers typed so too). */
  decimalComma?: boolean;
  /** Not UTF-8: the encoding it is read from and saved in (see shared/textEncoding). */
  encoding?: Exclude<TextEncoding, 'utf-8'>;
  /** The first line holds the column names. */
  header: boolean;
  /**
   * Column names exactly as in the file, when they differ from the table's
   * (DuckDB makes them unique and non-empty: "a,a," is read as a, a_1, column2).
   */
  headerNames?: string[];
  /** The file was empty (DuckDB still makes one column, "column0"). */
  empty?: boolean;
  /** The last line has no line break after it (written back the same way). */
  noFinalNewline?: boolean;
  /**
   * Fields written between quotes though they needn't be ("Ann"): the
   * header's names, and by column (see quotedFields). Written back so.
   */
  quoted?: { header: boolean; columns: QuotedColumn[] };
  /** Its quote character, when not ": none ('') when it was read without quotes. */
  quote?: string;
  /** Its escape character inside quotes, when not the quote doubled (\"). */
  escape?: string;
  /** Lines before the table (a title, notes), not read. */
  skipRows?: number;
}

/** How a Parquet file was written: saving writes it the same way. */
export interface ParquetWriteOptions {
  /** The codec most of its column chunks use (SNAPPY, ZSTD, GZIP…). */
  compression: string;
  /** Rows per row group (the largest one). */
  rowGroupSize?: number;
  /** Key-value metadata (pandas / Arrow schema, user tags…). */
  keyValue: [string, string][];
}

/** A row captured for undo: its id, position and cell values (null = SQL NULL). */
export interface RowSnapshot {
  id: number;
  pos: number;
  values: (string | null)[];
}

/** A cell as it was, to put it back (see TableManager.cellSnapshot). */
export interface CellSnapshot {
  /** Its value in DuckDB's form; null = NULL */
  text: string | null;
  /** The file's own text kept for it, if any */
  kept: string | null;
}

/** Deleted rows kept with their types, to undo their delete (see TableManager.stashRows). */
export interface RowStash {
  /** The temporary table holding them */
  table: string;
  count: number;
}

/**
 * Whether the caller still needs the result. Requests for an older sort /
 * filter / search answer false: they must not rebuild the shared view (that
 * would drop the view of the newer request), their result is discarded.
 */
export type StillWanted = () => boolean;

export interface DataPage {
  rows: string[][];
  rowids: number[];
  filteredCount: number;
  /** JSON of the nested columns' values (lists, structs, maps), for display. */
  nested?: NestedValues;
}

/**
 * DuckDB updates a value holding a list (or a map, which is a list) by
 * deleting and re-inserting the row: it gets a new rowid and moves to the
 * end of the table. Struct of plain values and every other type update in place.
 */
export function movesRowsOnUpdate(type: string | undefined): boolean {
  return !!type && /\[|MAP\(/.test(type);
}

/** Lists, arrays, structs, maps and unions: shown from their JSON. */
export function isNestedType(type: string | undefined): boolean {
  return !!type && (/\[\d*\]$/.test(type) || /^(STRUCT|MAP|UNION)\(/.test(type));
}

/**
 * Make a unique name for an internal temp table. Date.now() alone is not
 * enough: two panels can create one in the same millisecond on the same engine.
 */
let tempNameCounter = 0;
export function uniqueTempName(prefix: string): string {
  return `${prefix}${Date.now()}_${++tempNameCounter}`;
}

/** The file can't be opened as asked (permissions, or another program holds it). */
function isAccessError(err: unknown): boolean {
  return err instanceof Error && /EACCES|EPERM|EBUSY|permission denied|operation not permitted|resource busy/i.test(err.message);
}

/** A name for a sheet's table that queries can use without quotes: "Sales 2024" → sales_2024. */
function sheetTableName(sheet: string): string {
  const name = sheet.toLowerCase().replace(/[^\p{L}\p{N}_]+/gu, '_').replace(/^_+|_+$/g, '') || 'sheet';
  return /^\p{N}/u.test(name) ? `_${name}` : name;
}

/** Beyond this many rows deleted from a view, its positions are rebuilt. */
const MAX_VIEW_GAPS = 10_000;

/** A view kept for going back to it (see TableManager.viewCache). */
interface CachedView {
  name: string;
  fingerprint: string;
  totalRows: number;
  gaps: number[];
  search: ViewSearch | null;
}

/** Values of a column the filter dropdown gets at a time (it asks for more after a full page). */
const UNIQUE_VALUES_PAGE = 100;

/** How long a CSV line DuckDB reads by default (max_line_size). */
const DEFAULT_LINE_LIMIT = 2_000_000;
/** The longest CSV lines read (longer: the error is shown). */
const MAX_LINE_LIMIT = 1 << 30;

/**
 * How long a line of a CSV file DuckDB found too long (its error, or a row it
 * skipped, says so): a Parquet file saved as CSV has rows of megabytes (its
 * nested values as text), and could not be opened. Undefined for other errors.
 */
function tooLongLine(message: string): number | undefined {
  const m = /Maximum line size of \d+ bytes exceeded\. Actual Size:\s*(\d+) bytes/.exec(message);
  return m ? Number(m[1]) : undefined;
}

/** The line limit to read a file again with: twice its longest line found, so that a little longer ones further down need no other read. */
function lineLimitFor(longest: number, current: number | undefined): number | undefined {
  const limit = Math.max(2 * longest, 2 * (current ?? DEFAULT_LINE_LIMIT));
  return limit <= MAX_LINE_LIMIT ? limit : undefined;
}

/** read_csv's option for a line limit (none: DuckDB's default). */
function lineOption(limit: number | undefined): string {
  return limit ? `, max_line_size=${limit}` : '';
}

/** Views kept at most (see TableManager.viewCache). */
const VIEW_CACHE_SIZE = 4;
/** Rows of the views kept, at most in all: ~24 bytes a row (3M: ~72 MB). */
const VIEW_CACHE_ROWS = 3_000_000;

/** A search a view was built for (see TableManager.canNarrow). */
interface ViewSearch {
  table: string;
  term: string;
  /** The filters' WHERE clause (no search) */
  filters: string;
  order: string;
  /** The columns searched */
  columns: string[];
  /** The search (no filters) on the table aliased `t`, see SqlBuilder.searchMatch */
  match: string;
}

/** A column deleted, kept aside to be put back (see TableManager.deleteColumn). */
export interface ColumnStash {
  /** The temporary table holding its values (and its kept text), by row id. */
  table: string;
  name: string;
  id: number;
  type: string;
  originalType: string;
  headerName?: string;
  kept?: string;
  /** How its fields were quoted (see CsvLayout.quoted). */
  quoted?: QuotedColumn;
}

/** Where a column at `index` is after the one at `from` moved to `to`. */
export function movedIndex(index: number, from: number, to: number): number {
  if (index === from) { return to; }
  if (from < to && index > from && index <= to) { return index - 1; }
  if (to < from && index >= to && index < from) { return index + 1; }
  return index;
}

/** A number written with a decimal comma (3,75 — 1.234,5 — -12) as DuckDB reads it (3.75); undefined: not one. */
export function decimalCommaNumber(text: string): string | undefined {
  const t = text.trim();
  if (!/^[-+]?(\d{1,3}(\.\d{3})+|\d+)(,\d+)?$/.test(t)) { return undefined; }
  return t.replace(/\./g, '').replace(',', '.');
}

export class TableManager {
  private tables = new Map<string, TableMeta>();

  // ─── View State ──────────────────────────────────────────────────────────

  private viewTable: string | null = null;
  private viewFingerprint: string = '';
  private viewTotalRows: number = 0;
  /**
   * Stored positions (__pos) of the rows deleted from the view, ascending: a
   * delete leaves a gap instead of renumbering millions of positions, and
   * page ranges are mapped past the gaps (see viewRange).
   */
  private viewGaps: number[] = [];
  private viewBuildPromise: Promise<{ viewName: string; totalRows: number }> | null = null;
  /**
   * The search the current view holds the result of, while its rows are
   * still exactly that result (no edit since): a longer term then only
   * searches these rows (see narrowView).
   */
  private viewSearch: ViewSearch | null = null;
  /**
   * Views replaced by another sort / filter / search, most recent last: going
   * back to one (asc ↔ desc, a column sorted before, a search term shortened
   * again) takes it instead of building it again (300–400 ms on 1M rows).
   * Emptied by any change of the data (see clearViewCache).
   */
  private viewCache: CachedView[] = [];
  /**
   * The current view is still exactly what it was built for (no data change
   * since): only then is it kept when replaced. An edit leaves it as it is,
   * rows in place — kept anyway, going back to it showed a stale result.
   */
  private viewCacheable = false;

  /**
   * Table names in use on each engine, across every TableManager (i.e. every
   * panel). All panels share one DuckDB database, so a name owned by one panel
   * must never be dropped or replaced by another.
   */
  private static namesByEngine = new WeakMap<object, Set<string>>();

  constructor(private readonly engine: IQueryEngine) {}

  private get usedNames(): Set<string> {
    let names = TableManager.namesByEngine.get(this.engine);
    if (!names) {
      names = new Set();
      TableManager.namesByEngine.set(this.engine, names);
    }
    return names;
  }

  /**
   * Pick a table name: keep `base` if this manager already owns it (reload),
   * otherwise the first of base, base_2, base_3… not used by any manager.
   */
  private allocateName(base: string, fresh = false): string {
    // Loaded again under its name; never over a database's table, which another file can't replace
    const own = this.tables.get(base);
    if ((own && !own.database && !fresh) || !this.usedNames.has(base)) { return base; }
    let counter = 2;
    while (this.usedNames.has(`${base}_${counter}`)) { counter++; }
    return `${base}_${counter}`;
  }

  private ownTable(meta: TableMeta): void {
    // (re)loaded: its rows may be different
    this.pageChunk.delete(meta.name);
    this.pageSizes.delete(meta.name);
    this.tables.set(meta.name, meta);
    this.usedNames.add(meta.name);
  }

  private releaseTable(name: string): void {
    if (this.tables.delete(name)) { this.usedNames.delete(name); }
    LOADED_TABLE_BYTES.delete(name);
    this.pageChunk.delete(name);
    this.pageSizes.delete(name);
  }

  // ─── Table Lifecycle ─────────────────────────────────────────────────────

  /**
   * Load (or reload) a file as a table.
   * @param customName preferred name; if another panel owns it a suffix is added.
   *   Pass the name returned by a previous load to reload the same table.
   */
  async loadTable(uri: vscode.Uri, customName?: string, knownMtime?: number): Promise<TableMeta> {
    const tableName = this.allocateName(customName ?? TableManager.baseTableName(uri));

    // Reserve the name before the first await so concurrent loads can't take it
    this.usedNames.add(tableName);
    // A CSV file not in UTF-8 (Windows-1252, UTF-16): read through a UTF-8 copy
    let text: { encoding: Exclude<TextEncoding, 'utf-8'>; path: string; dir: string } | undefined;
    try {
      const encoding = fileFormat(uri.fsPath) === 'csv' ? await detectEncoding(uri.fsPath).catch(() => 'utf-8' as const) : 'utf-8';
      if (encoding !== 'utf-8') { text = { encoding, ...(await utf8Copy(uri.fsPath, encoding)) }; }
      return await this.loadTableFrom(uri, tableName, text?.path ?? uri.fsPath, text?.encoding, knownMtime);
    } catch (err) {
      // Not even read (its copy failed): free the name
      if (!this.tables.has(tableName)) { this.usedNames.delete(tableName); }
      throw err;
    } finally {
      if (text) { await rm(text.dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => { /* best effort */ }); }
    }
  }

  /** loadTable, reading the file's text from `textPath` (in `encoding`, when not UTF-8). */
  private async loadTableFrom(
    uri: vscode.Uri, tableName: string, textPath: string, encoding: Exclude<TextEncoding, 'utf-8'> | undefined, knownMtime?: number
  ): Promise<TableMeta> {
    // Paths DuckDB could read as glob patterns ({a,b}, *, [1], (1)…) are read
    // through a plain-named temporary alias (see shared/safeSourcePath.ts)
    const load = (copy: boolean) => withSafeSourcePath(textPath, async (readPath) => {
      const rawPath = readPath.replace(/\\/g, '/');
      const literal = rawPath.replace(/'/g, "''");
      // Only if even the alias isn't plain (unusual temp folder): escape as before
      const sqlPath = needsSafeAlias(rawPath) ? this.escapeGlobChars(literal) : literal;
      try {
        return await this.createTableFromFile(uri, tableName, rawPath, sqlPath, knownMtime, textPath, encoding);
      } finally {
        // Release DuckDB's handle on the file (opened for reading AND writing):
        // on Windows a file left open can't be removed with its folder, and
        // other programs (Excel) see it as in use; an alias must be released
        // before it is removed
        await this.engine.dropFile?.(rawPath).catch(() => { /* best effort */ });
      }
    }, undefined, { copy });
    try {
      try {
        return await load(false);
      } catch (err) {
        if (!isAccessError(err)) { throw err; }
        // DuckDB-WASM opens files for writing too: a read-only file (or, on
        // Windows, one open in Excel) is read through a private copy
        try {
          return await load(true);
        } catch (copyErr) {
          if (!isAccessError(copyErr)) { throw copyErr; }
          throw new Error(`Cannot read "${basename(uri.fsPath)}": permission denied.`);
        }
      }
    } catch (err) {
      // The table is gone or was never created: free the name
      this.tables.delete(tableName);
      this.usedNames.delete(tableName);
      throw err;
    }
  }

  private async createTableFromFile(
    uri: vscode.Uri, tableName: string, rawPath: string, safeFilePath: string, knownMtime?: number,
    textPath = uri.fsPath, encoding?: Exclude<TextEncoding, 'utf-8'>
  ): Promise<TableMeta> {
    const format = fileFormat(uri.fsPath);
    const isCsv = format === 'csv';
    const mtime = knownMtime ?? (await vscode.workspace.fs.stat(uri)).mtime;
    let rejected: { count: number; samples: { line: number; error: string }[]; lineLimit?: number } = { count: 0, samples: [] };
    // Dialect as detected by DuckDB (quotes taken into account), CSV only
    const dialect = !isCsv ? undefined : await this.sniffDialect(safeFilePath);
    if (dialect && dialect.delimiter !== ',') { dialect.decimalComma = await this.usesDecimalComma(safeFilePath, dialect); }

    // Drop only this table (and its view) — never anything owned by other panels
    this.dropViewFor(tableName);
    const before = this.tables.get(tableName);
    if (before) { await this.dropJsonTables(before); }
    await this.engine.query(`DROP TABLE IF EXISTS ${this.q(tableName)}`);

    // DuckDB caches file contents: forget them so we read the file as it is now
    await this.engine.dropFile?.(rawPath);

    // What the table takes in memory (uncompressed), see compactMemory
    const memoryBefore = await this.memoryBytes();
    // A file column named like one of ours is renamed by DuckDB and caught
    // by the schema check below (an error message can't tell: it repeats the SQL)
    if (format === 'json') {
      await readJsonFile(uri.fsPath, safeFilePath, source => this.engine.query(
        `CREATE TABLE ${this.q(tableName)} AS SELECT *, ${this.internalColumnsSelect()} FROM ${source}`
      ));
    } else if (format === 'parquet') {
      await this.engine.query(
        `CREATE TABLE ${this.q(tableName)} AS SELECT *, ${this.internalColumnsSelect()} FROM read_parquet('${safeFilePath}')`
      );
    } else {
      // Same parsing as before (unreadable rows are skipped), but DuckDB also
      // records which rows it skipped, so the user can be told about them.
      rejected = await this.loadCsvRecordingRejects(tableName, safeFilePath, dialect);
    }
    // The line limit the file was read with (its lines can be longer than DuckDB reads by default)
    const lineLimit = rejected.lineLimit;
    LOADED_TABLE_BYTES.set(tableName, Math.max(0, (await this.memoryBytes()) - memoryBefore));

    // Get schema + row count in minimal queries
    const escaped = tableName.replace(/'/g, "''");
    const schemaResult = await this.engine.query(
      `SELECT column_name, data_type FROM information_schema.columns WHERE table_name = '${escaped}' AND ${OWN_CATALOGS} ORDER BY ordinal_position`
    );
    const fileColumns = schemaResult.rows.filter(row => row[0] !== ROW_ID_COLUMN && row[0] !== ROW_POS_COLUMN);
    const headers = fileColumns.map(row => row[0]);
    const columnTypes = fileColumns.map(row => row[1]);

    const reserved = headers.find(h => isInternalColumn(h));
    if (reserved) {
      await this.engine.query(`DROP TABLE IF EXISTS ${this.q(tableName)}`);
      throw this.reservedColumnError(reserved);
    }

    // Stable row identity + logical position: assigned while reading (one
    // pass), which must be the file order. Checked; if it ever weren't, they
    // are reassigned from the physical order.
    const quoted = this.q(tableName);
    const misordered = await this.engine.query(`SELECT count(*) FILTER (WHERE ${this.q(ROW_ID_COLUMN)} <> rowid) FROM ${quoted}`);
    if (Number(misordered.rows[0][0]) !== 0) {
      await this.engine.query(`UPDATE ${quoted} SET ${this.q(ROW_ID_COLUMN)} = rowid, ${this.q(ROW_POS_COLUMN)} = rowid`);
    }
    const nextIdResult = await this.engine.query(`SELECT COALESCE(MAX(${this.q(ROW_ID_COLUMN)}), -1) + 1 FROM ${quoted}`);

    // Get row count from DuckDB table statistics (avoids full scan)
    const countResult = await this.engine.query(
      `SELECT estimated_size FROM duckdb_tables() WHERE table_name = '${escaped}' AND database_name = current_database()`
    );
    let rowCount: number;
    if (countResult.rows.length > 0 && countResult.rows[0][0]) {
      rowCount = Number(countResult.rows[0][0]);
    } else {
      rowCount = await this.getRowCount(tableName);
    }

    // Delimiter for saving (CSV/TSV — others use Comma as default for export):
    // the one DuckDB parsed with; the first-line count is only a fallback.
    let delimiterName = 'Comma';
    let delimiterChar = ',';
    if (isCsv) {
      const detectedDelimiter = dialect?.delimiter ?? await this.detectDelimiterFast(textPath);
      ({ name: delimiterName, char: delimiterChar } = this.delimiterInfo(detectedDelimiter));
    }

    // Quoting read without quote handling (unterminated quote?): fields that
    // start with a quote are shown literally and would be rewritten by a save
    let quoteSuspectCells = 0;
    let quoteIssueLine: number | undefined;
    if (dialect && dialect.quote === '') {
      quoteSuspectCells = await this.countQuoteStartingCells(tableName, headers, columnTypes);
      if (quoteSuspectCells > 0) {
        quoteIssueLine = await this.locateQuoteProblem(safeFilePath, headers, delimiterChar, lineLimit);
      }
    }

    const layout = !isCsv ? undefined : await this.readLayout(textPath, safeFilePath, headers, dialect, lineLimit);
    if (layout && encoding) { layout.encoding = encoding; }
    if (layout && dialect?.decimalComma) { layout.decimalComma = true; }
    const parquet = format === 'parquet' ? await this.readParquetWriteOptions(safeFilePath) : undefined;

    const meta: TableMeta = {
      name: tableName, filePath: uri.fsPath,
      delimiter: delimiterName, delimiterChar,
      headers, columnTypes, originalTypes: [...columnTypes], rowCount,
      mtime,
      rowIdColumn: ROW_ID_COLUMN,
      rowPosColumn: ROW_POS_COLUMN,
      nextRowId: Number(nextIdResult.rows[0][0]),
      inOrder: true,
      rejectedRows: rejected.count,
      rejectedSamples: rejected.samples,
      quoteSuspectCells,
      quoteIssueLine,
      layout,
      format,
      parquet,
    };
    // The file's own text of the cells DuckDB would rewrite (rows read one to one only)
    if (isCsv && rejected.count === 0 && quoteSuspectCells === 0) {
      await this.keepOriginalText(meta, safeFilePath, dialect, lineLimit);
      // Columns of JSON: nested values, to query as such, and tables of their own
      if (await this.jsonUsable()) {
        await this.openJsonColumns(meta);
        await this.makeJsonTables(meta);
      }
      if (meta.textColumns) { LOADED_TABLE_BYTES.set(tableName, Math.max(0, (await this.memoryBytes()) - memoryBefore)); }
    }
    // A JSON file's objects: each cell's own JSON (DuckDB's has every key of its column, null where none)
    if (format === 'json' && await this.jsonUsable()) {
      await this.keepJsonValues(meta, uri.fsPath);
      if (meta.textColumns) { LOADED_TABLE_BYTES.set(tableName, Math.max(0, (await this.memoryBytes()) - memoryBefore)); }
    }
    // Blank lines and quoting unlike the rest of a column: found in the file, in the background
    if (isCsv && layout && dialect && rejected.count === 0 && quoteSuspectCells === 0) {
      // The columns as they are now: the scan ends later, maybe after one was deleted or moved
      const columnIds = [...this.columnIdsOf(meta)];
      meta.fidelity = scanCsvFidelity(uri.fsPath, {
        delimiter: delimiterChar, quote: dialect.quote, escape: layout.escape ?? dialect.quote, header: layout.header, skip: layout.skipRows ?? 0,
        comment: dialect.comment, encoding, styles: headers.map((_, i) => layout.quoted?.columns[i]), records: meta.nextRowId ?? 0,
      }).then(found => this.withColumnIds(columnIds, found), () => undefined);
    }
    this.ownTable(meta);
    return meta;
  }

  /** What the scan found, its columns by id (`ids`: those of the columns when the scan began; columns inserted, moved or deleted since keep theirs). */
  private withColumnIds(ids: number[], found: CsvFidelity | undefined): CsvFidelity | undefined {
    if (!found) { return undefined; }
    const byId = (cells: Map<number, number[]>) => new Map([...cells].map(([column, rows]) => [ids[column], rows]));
    return { ...found, quotedCells: byId(found.quotedCells), plainCells: byId(found.plainCells) };
  }

  /**
   * A JSON file's columns of objects (STRUCT): DuckDB gives every row every
   * key found in any of them, null where an object hasn't got it — a key
   * that isn't there can't be told from one that is null — and writes them
   * its own way. Each cell's own text is kept (textColumns), exactly as the
   * file has it: shown, inspected, searched, copied and saved as a CSV so.
   * Read from the file's objects, in their order (the rows' ids).
   */
  private async keepJsonValues(meta: TableMeta, filePath: string): Promise<void> {
    const columns = meta.headers.map((_, i) => i).filter(i => /STRUCT\(/.test(meta.columnTypes[i]));
    if (columns.length === 0) { return; }
    const keys = new Set(columns.map(i => meta.headers[i]));
    const dir = await mkdtemp(join(tmpdir(), 'duckcsv-json-text-'));
    const texts = join(dir, 'texts.ndjson');
    const items = this.q(`${INTERNAL_PREFIX}items_${meta.name}`);
    const literal = `'${texts.replace(/\\/g, '/').replace(/'/g, "''")}'`;
    try {
      // A line per object: its number, then the text of each of those columns' values
      let largest = 0;
      const out = await open(texts, 'w');
      try {
        let n = 0;
        let pending: string[] = [];
        await eachObjectTexts(filePath, keys, async found => {
          const line = JSON.stringify({ n: n++, ...Object.fromEntries(columns.map((i, k) => [`v${k}`, found[meta.headers[i]] ?? null])) });
          largest = Math.max(largest, line.length);
          pending.push(line + '\n');
          if (pending.length >= 1000) { await out.write(pending.join('')); pending = []; }
        });
        if (pending.length > 0) { await out.write(pending.join('')); }
      } catch (error) {
        // Not a list of objects only: DuckDB's form (kept nothing)
        if (error instanceof NotObjects) { return; }
        throw error;
      } finally {
        await out.close();
      }
      const types = ['n: \'BIGINT\'', ...columns.map((_, k) => `v${k}: 'VARCHAR'`)].join(', ');
      await this.engine.query(
        `CREATE OR REPLACE TEMP TABLE ${items} AS SELECT * FROM read_json(${literal}, format='newline_delimited', ` +
        `columns={${types}}, maximum_object_size=${Math.max(16 << 20, largest * 4 + 1)})`
      );
      const kept = columns.map(i => this.keptTextColumn(i, meta));
      for (const name of kept) { await this.engine.query(`ALTER TABLE ${this.q(meta.name)} ADD COLUMN ${this.q(name)} VARCHAR`); }
      await this.engine.query(
        `UPDATE ${this.q(meta.name)} SET ${kept.map((name, k) => `${this.q(name)} = i.v${k}`).join(', ')} ` +
        `FROM ${items} i WHERE ${this.q(meta.name)}.${this.q(ROW_ID_COLUMN)} = i.n`
      );
      meta.textColumns = { ...meta.textColumns, ...Object.fromEntries(columns.map((i, k) => [i, kept[k]])) };
    } finally {
      await this.engine.query(`DROP TABLE IF EXISTS ${items}`).catch(() => undefined);
      await this.engine.dropFile?.(texts).catch(() => undefined);
      await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
    }
  }


  /**
   * The text shown of each column, for queries: the file's own text where it
   * is kept (see keepOriginalText), DuckDB's form elsewhere. Undefined when
   * no column keeps text (CAST AS VARCHAR everywhere, as before).
   */
  shownTextOf(meta: TableMeta | undefined): TextOf | undefined {
    if (!meta?.textColumns || Object.keys(meta.textColumns).length === 0) { return undefined; }
    return (index, prefix) => {
      const cast = `CAST(${prefix}${this.q(meta.headers[index])} AS VARCHAR)`;
      const kept = meta.textColumns?.[index];
      return kept ? `coalesce(${prefix}${this.q(kept)}, ${cast})` : cast;
    };
  }

  /** The text shown of one column (see shownTextOf). */
  private cellTextSql(meta: TableMeta | undefined, headers: string[], index: number): string {
    return this.shownTextOf(meta)?.(index, '') ?? `CAST(${this.q(headers[index])} AS VARCHAR)`;
  }

  /** The hidden column keeping the file's text of column `index`. */
  private keptTextColumn(index: number, meta?: TableMeta): string {
    return `${INTERNAL_PREFIX}text_${meta ? this.columnIdsOf(meta)[index] : index}`;
  }

  // ─── Columns: their ids, and changes to them ─────────────────────────────

  /** The columns' ids (made the first time: their positions then). */
  private columnIdsOf(meta: TableMeta): number[] {
    if (!meta.columnIds || meta.columnIds.length !== meta.headers.length) {
      meta.columnIds = meta.headers.map((_, i) => i);
      meta.nextColumnId = meta.headers.length;
    }
    return meta.columnIds;
  }

  /** The id of the column at `index` (see TableMeta.columnIds). */
  columnId(tableName: string, index: number): number {
    const meta = this.tables.get(tableName);
    return meta ? this.columnIdsOf(meta)[index] ?? index : index;
  }

  /** Where the column with id `id` is now (-1: not in the table). */
  columnIndexOf(tableName: string, id: number): number {
    const meta = this.tables.get(tableName);
    return meta ? this.columnIdsOf(meta).indexOf(id) : id;
  }

  /** A table whose columns can change: loaded from a file, not a database's. */
  private columnsTable(tableName: string): TableMeta {
    const meta = this.tables.get(tableName);
    if (!meta) { throw new Error(`Table "${tableName}" not found`); }
    if (meta.database || !meta.rowIdColumn) { throw new Error("This table's columns can't be changed."); }
    this.columnIdsOf(meta);
    return meta;
  }

  // ─── CSV columns of JSON ─────────────────────────────────────────────────

  /** Whether the column at `index` is a CSV's column of JSON (see openJsonColumns). */
  isJsonColumn(meta: TableMeta, index: number): boolean {
    return !!meta.jsonColumns && meta.jsonColumns[this.columnIdsOf(meta)[index]] !== undefined;
  }

  /**
   * Text columns whose every cell holds a JSON object or list (empty cells
   * aside) become nested values (STRUCT, LIST), read with the structure of
   * all their cells together: queried like a JSON file's (payload.customer.name),
   * shown and opened like nested values. Their text is kept as written, to
   * show and save. A column with anything else in it stays text.
   */
  private async openJsonColumns(meta: TableMeta): Promise<void> {
    const table = this.q(meta.name);
    const text = meta.headers.map((_, i) => i).filter(i => meta.columnTypes[i] === 'VARCHAR');
    if (text.length === 0) { return; }
    // A first look at a few rows: only columns starting so are checked through
    const starts = (i: number) => `count(*) FILTER (WHERE trim(${this.q(meta.headers[i])}) <> '' AND left(ltrim(${this.q(meta.headers[i])}), 1) NOT IN ('{', '['))`;
    const sample = (await this.engine.query(`SELECT ${text.map(starts).join(', ')} FROM (SELECT * FROM ${table} LIMIT 1000)`)).rows[0];
    const candidates = text.filter((_, k) => sample[k] === '0');
    if (candidates.length === 0) { return; }
    const checks = candidates.map(i => {
      const c = this.q(meta.headers[i]);
      return `count(*) FILTER (WHERE trim(${c}) <> ''), count(*) FILTER (WHERE left(ltrim(${c}), 1) IN ('{', '[') AND json_valid(${c}))`;
    });
    const counts = (await this.engine.query(`SELECT ${checks.join(', ')} FROM ${table}`)).rows[0];
    for (let k = 0; k < candidates.length; k++) {
      if (Number(counts[2 * k]) === 0 || counts[2 * k] !== counts[2 * k + 1]) { continue; }
      try {
        await this.makeJsonColumn(meta, candidates[k]);
      } catch (error) {
        log(`${meta.name}.${meta.headers[candidates[k]]} kept as text: ${error instanceof Error ? error.message.split('\n')[0] : error}`);
      }
    }
  }

  private async makeJsonColumn(meta: TableMeta, index: number): Promise<void> {
    const table = this.q(meta.name);
    const column = this.q(meta.headers[index]);
    const lit = (v: string) => `'${v.replace(/'/g, "''")}'`;
    const found = await this.engine.query(`SELECT CAST(json_group_structure(CAST(NULLIF(trim(${column}), '') AS JSON)) AS VARCHAR) FROM ${table}`);
    const structure = safeStructure(found.rows[0][0]);
    const type = (await this.engine.query(`SELECT typeof(from_json('null', ${lit(structure)}))`)).rows[0][0];
    const kept = this.keptTextColumn(index, meta);
    await this.engine.query(`ALTER TABLE ${table} ADD COLUMN ${this.q(kept)} VARCHAR`);
    await this.engine.query(`UPDATE ${table} SET ${this.q(kept)} = ${column}`);
    await this.engine.query(`ALTER TABLE ${table} ALTER COLUMN ${column} TYPE ${type} USING from_json(NULLIF(trim(${column}), ''), ${lit(structure)})`);
    meta.columnTypes[index] = type;
    meta.originalTypes[index] = type;
    meta.textColumns = { ...meta.textColumns, [index]: kept };
    meta.jsonColumns = { ...meta.jsonColumns, [this.columnIdsOf(meta)[index]]: structure };
  }

  /**
   * A cell of a column of JSON: its text must be a JSON object or list; keys
   * (or types) the column hasn't got widen it first, so nothing typed is
   * dropped. The text typed is kept: shown and saved as typed.
   */
  private async updateJsonCell(meta: TableMeta, index: number, rowid: number, value: string): Promise<void> {
    const table = this.q(meta.name);
    const column = this.q(meta.headers[index]);
    const kept = this.q(meta.textColumns![index]);
    const where = `WHERE ${this.idColumn(meta)} = ${rowid}`;
    if (value.trim() === '') {
      await this.engine.query(`UPDATE ${table} SET ${column} = NULL, ${kept} = NULL ${where}`);
      return;
    }
    const lit = (v: string) => `'${v.replace(/'/g, "''")}'`;
    const valid = await this.engine.query(`SELECT json_valid(${lit(value)}) AND left(ltrim(${lit(value)}), 1) IN ('{', '[')`);
    if (valid.rows[0][0] !== 'true') {
      throw new Error(
        `"${value.length > 60 ? value.slice(0, 60) + '…' : value}" is not a JSON object or list: column "${meta.headers[index]}" holds JSON. ` +
        'Write it like {"key": "value"} or [1, 2].'
      );
    }
    const id = this.columnIdsOf(meta)[index];
    const own = (await this.engine.query(`SELECT CAST(json_structure(CAST(${lit(value)} AS JSON)) AS VARCHAR)`)).rows[0][0];
    const structure = mergeStructures(meta.jsonColumns![id], own);
    if (structure !== meta.jsonColumns![id]) {
      const type = (await this.engine.query(`SELECT typeof(from_json('null', ${lit(structure)}))`)).rows[0][0];
      this.dropViewFor(meta.name);
      await this.engine.query(`ALTER TABLE ${table} ALTER COLUMN ${column} TYPE ${type} USING from_json(to_json(${column}), ${lit(structure)})`);
      meta.columnTypes[index] = type;
      meta.originalTypes[index] = type;
      meta.jsonColumns![id] = structure;
      this.invalidateView();
      // Its table: of the column as it is now (a column of lists may have become one of JSON)
      await this.makeJsonTables(meta);
    }
    await this.engine.query(`UPDATE ${table} SET ${column} = from_json(${lit(value)}, ${lit(structure)}), ${kept} = ${lit(value)} ${where}`);
  }

  /**
   * Each column of JSON as a table of its own, `<table>_<column>`, as if it
   * were a JSON file: a row per row of the table (per item, for a column of
   * lists), the keys as columns, and row_number: its row in the table (the
   * grid's #). Views: they follow the table's changes.
   */
  private async makeJsonTables(meta: TableMeta): Promise<void> {
    await this.dropJsonTables(meta);
    const ids = this.columnIdsOf(meta);
    const order = meta.rowPosColumn ? `${this.q(meta.rowPosColumn)}, ${this.idColumn(meta)}` : this.idColumn(meta);
    for (let i = 0; i < meta.headers.length; i++) {
      if (!this.isJsonColumn(meta, i)) { continue; }
      const base = `${meta.name}_${meta.headers[i].toLowerCase().replace(/[^\p{L}\p{N}_]/gu, '_')}`;
      let name = base;
      for (let n = 2; this.usedNames.has(name) || this.tables.has(name); n++) { name = `${base}_${n}`; }
      const type = meta.columnTypes[i];
      const rows = `SELECT row_number() OVER (ORDER BY ${order}) AS row_number, ${this.q(meta.headers[i])} AS v FROM ${this.q(meta.name)}`;
      const select = type.startsWith('STRUCT(') && !type.endsWith(']')
        ? `SELECT row_number, unnest(v) FROM (${rows}) WHERE v IS NOT NULL`
        : /^STRUCT\(.*\)\[\]$/.test(type)
          ? `SELECT row_number, unnest(item) FROM (SELECT row_number, unnest(v) AS item FROM (${rows}))`
          : type.endsWith('[]')
            ? `SELECT row_number, unnest(v) AS value FROM (${rows})`
            : `SELECT row_number, v AS value FROM (${rows}) WHERE v IS NOT NULL`;
      try {
        await this.engine.query(`CREATE OR REPLACE VIEW ${this.q(name)} AS ${select}`);
        this.usedNames.add(name);
        meta.jsonTables = { ...meta.jsonTables, [ids[i]]: name };
      } catch (error) {
        log(`${meta.name}.${meta.headers[i]}: no table of its own: ${error instanceof Error ? error.message.split('\n')[0] : error}`);
      }
    }
  }

  private async dropJsonTables(meta: TableMeta): Promise<void> {
    for (const name of Object.values(meta.jsonTables ?? {})) {
      await this.engine.query(`DROP VIEW IF EXISTS ${this.q(name)}`).catch(() => { /* best effort */ });
      this.usedNames.delete(name);
    }
    meta.jsonTables = undefined;
  }

  /**
   * The cells of a column of JSON as one JSON list, in the table's order: a
   * cell's text as written, null for an empty one (see CsvPreviewPanel's
   * "Open column as JSON").
   */
  async writeJsonColumn(tableName: string, columnIndex: number, write: (text: string) => Promise<void>): Promise<number> {
    const meta = this.tables.get(tableName);
    if (!meta || !this.isJsonColumn(meta, columnIndex)) { throw new Error('Not a column of JSON.'); }
    const column = this.q(meta.headers[columnIndex]);
    const kept = this.q(meta.textColumns![columnIndex]);
    const order = meta.rowPosColumn ? `${this.q(meta.rowPosColumn)}, ${this.idColumn(meta)}` : this.idColumn(meta);
    const BATCH = 20_000;
    let written = 0;
    for (;; ) {
      const rows = (await this.engine.query(
        `SELECT coalesce(${kept}, CAST(to_json(${column}) AS VARCHAR), 'null') FROM ${this.q(tableName)} ORDER BY ${order} LIMIT ${BATCH} OFFSET ${written}`
      )).rows;
      if (rows.length === 0) { break; }
      await write((written === 0 ? '[\n' : ',\n') + rows.map(r => r[0]).join(',\n'));
      written += rows.length;
      if (rows.length < BATCH) { break; }
    }
    await write(written === 0 ? '[]\n' : '\n]\n');
    return written;
  }

  /** The tables of a table's columns of JSON (see makeJsonTables): column name, table name. */
  jsonTablesOf(tableName: string): { column: string; table: string }[] {
    const meta = this.tables.get(tableName);
    if (!meta?.jsonTables) { return []; }
    const ids = this.columnIdsOf(meta);
    return meta.headers.flatMap((column, i) => (meta.jsonTables![ids[i]] ? [{ column, table: meta.jsonTables![ids[i]] }] : []));
  }

  /** A column name that can be used: not empty, not taken (in any case), not one of ours. */
  checkColumnName(tableName: string, name: string, except?: number): string | undefined {
    const meta = this.tables.get(tableName);
    if (!name.trim()) { return 'Write a name.'; }
    if (isInternalColumn(name)) { return `Names starting with "${INTERNAL_PREFIX}" are reserved by DuckCSV.`; }
    const taken = meta?.headers.findIndex((h, i) => i !== except && h.toLowerCase() === name.toLowerCase());
    return taken !== undefined && taken >= 0 ? `There is a column "${meta!.headers[taken]}" already.` : undefined;
  }

  /** After a column change: the hidden text columns follow their columns, the views are built again. */
  private columnsChanged(meta: TableMeta, position: (old: number) => number | undefined): void {
    if (meta.textColumns) {
      const moved: Record<number, string> = {};
      for (const [index, kept] of Object.entries(meta.textColumns)) {
        const to = position(Number(index));
        if (to !== undefined) { moved[to] = kept; }
      }
      meta.textColumns = Object.keys(moved).length > 0 ? moved : undefined;
    }
    this.dropViewFor(meta.name);
    this.invalidateView();
    this.pageChunk.delete(meta.name);
    // The tables of its columns of JSON: named and built after them
    if (meta.jsonColumns) { this.jsonTablesChanged = this.makeJsonTables(meta); }
  }

  /** The tables of columns of JSON being made again after a column change (awaited by the change). */
  private jsonTablesChanged: Promise<void> | undefined;

  /** Wait for the tables of columns of JSON after a column change. */
  private async settleJsonTables(): Promise<void> {
    const pending = this.jsonTablesChanged;
    this.jsonTablesChanged = undefined;
    await pending;
  }

  /** Insert an empty text column `name` at `index` (`id`: the one it had, put back). */
  async insertColumn(tableName: string, index: number, name: string, id?: number): Promise<number> {
    const meta = this.columnsTable(tableName);
    const problem = this.checkColumnName(tableName, name);
    if (problem) { throw new Error(problem); }
    await this.engine.query(`ALTER TABLE ${this.q(tableName)} ADD COLUMN ${this.q(name)} VARCHAR`);
    const columnId = id ?? meta.nextColumnId!++;
    meta.headers.splice(index, 0, name);
    meta.columnTypes.splice(index, 0, 'VARCHAR');
    meta.originalTypes.splice(index, 0, 'VARCHAR');
    meta.columnIds!.splice(index, 0, columnId);
    meta.layout?.headerNames?.splice(index, 0, name);
    // In a file quoting every field, quoted too (its empty fields "" as well)
    const quoted = meta.layout?.quoted?.columns;
    quoted?.splice(index, 0, quoted.every(style => style) ? 'all' : undefined);
    this.columnsChanged(meta, old => (old >= index ? old + 1 : old));
    await this.settleJsonTables();
    return columnId;
  }

  async renameColumn(tableName: string, index: number, name: string): Promise<void> {
    const meta = this.columnsTable(tableName);
    if (meta.headers[index] === name) { return; }
    const problem = this.checkColumnName(tableName, name, index);
    if (problem) { throw new Error(problem); }
    await this.engine.query(`ALTER TABLE ${this.q(tableName)} RENAME COLUMN ${this.q(meta.headers[index])} TO ${this.q(name)}`);
    meta.headers[index] = name;
    if (meta.layout?.headerNames) { meta.layout.headerNames[index] = name; }
    this.columnsChanged(meta, old => old);
    await this.settleJsonTables();
  }

  /** Move the column at `from` to `to`. */
  moveColumn(tableName: string, from: number, to: number): void {
    const meta = this.columnsTable(tableName);
    if (from === to) { return; }
    const move = <T>(list: T[] | undefined) => { if (list) { list.splice(to, 0, ...list.splice(from, 1)); } };
    move(meta.headers);
    move(meta.columnTypes);
    move(meta.originalTypes);
    move(meta.columnIds);
    move(meta.layout?.headerNames);
    move(meta.layout?.quoted?.columns);
    this.columnsChanged(meta, old => movedIndex(old, from, to));
  }

  /** Delete the column at `index`: its values kept aside, to put it back (restoreColumn, dropColumnStash). */
  async deleteColumn(tableName: string, index: number): Promise<ColumnStash> {
    const meta = this.columnsTable(tableName);
    if (meta.headers.length === 1) { throw new Error("A table's only column can't be deleted."); }
    const quoted = this.q(tableName);
    const name = meta.headers[index];
    const kept = meta.textColumns?.[index];
    const stash = uniqueTempName('__duckcsv_column_');
    await this.engine.query(
      `CREATE TEMP TABLE ${this.q(stash)} AS SELECT ${this.idColumn(meta)} AS id, ${this.q(name)} AS v${kept ? `, ${this.q(kept)} AS k` : ''} FROM ${quoted}`
    );
    await this.engine.query(`ALTER TABLE ${quoted} DROP COLUMN ${this.q(name)}`);
    if (kept) { await this.engine.query(`ALTER TABLE ${quoted} DROP COLUMN ${this.q(kept)}`); }
    const removed: ColumnStash = {
      table: stash, name, id: meta.columnIds![index], type: meta.columnTypes[index], originalType: meta.originalTypes[index],
      headerName: meta.layout?.headerNames?.[index], kept, quoted: meta.layout?.quoted?.columns[index],
    };
    for (const list of [meta.headers, meta.columnTypes, meta.originalTypes, meta.columnIds!]) { list.splice(index, 1); }
    meta.layout?.headerNames?.splice(index, 1);
    meta.layout?.quoted?.columns.splice(index, 1);
    this.columnsChanged(meta, old => (old === index ? undefined : old > index ? old - 1 : old));
    await this.settleJsonTables();
    return removed;
  }

  /** Put back a column deleted (deleteColumn), at `index`, with its values and id. */
  async restoreColumn(tableName: string, index: number, stash: ColumnStash): Promise<void> {
    const meta = this.columnsTable(tableName);
    const quoted = this.q(tableName);
    await this.engine.query(`ALTER TABLE ${quoted} ADD COLUMN ${this.q(stash.name)} ${stash.type}`);
    if (stash.kept) { await this.engine.query(`ALTER TABLE ${quoted} ADD COLUMN ${this.q(stash.kept)} VARCHAR`); }
    await this.engine.query(
      `UPDATE ${quoted} SET ${this.q(stash.name)} = s.v${stash.kept ? `, ${this.q(stash.kept)} = s.k` : ''} ` +
      `FROM ${this.q(stash.table)} s WHERE ${quoted}.${this.idColumn(meta)} = s.id`
    );
    meta.headers.splice(index, 0, stash.name);
    meta.columnTypes.splice(index, 0, stash.type);
    meta.originalTypes.splice(index, 0, stash.originalType);
    meta.columnIds!.splice(index, 0, stash.id);
    if (meta.layout?.headerNames) { meta.layout.headerNames.splice(index, 0, stash.headerName ?? stash.name); }
    meta.layout?.quoted?.columns.splice(index, 0, stash.quoted);
    this.columnsChanged(meta, old => (old >= index ? old + 1 : old));
    if (stash.kept) { meta.textColumns = { ...meta.textColumns, [index]: stash.kept }; }
    await this.settleJsonTables();
  }

  async dropColumnStash(stash: ColumnStash): Promise<void> {
    await this.engine.query(`DROP TABLE IF EXISTS ${this.q(stash.table)}`).catch(() => { /* best effort */ });
  }

  /**
   * Keep the text of the cells DuckDB would write differently: it reads
   * "1.50" as 1.5 and writes "1.5", and some values don't even survive (a
   * 20-digit id becomes 1.2345678901234567e+19, 0x1F becomes 31). Saving
   * after a single edit rewrote every such cell. The typed columns are read
   * again as text; where a cell's text differs from DuckDB's form, it is kept
   * in a hidden column (only for those cells), shown, searched, filtered,
   * copied and saved; the typed value still sorts, sums and answers queries.
   * Only when the file's rows can be matched one to one (none skipped, quotes
   * read as usual); otherwise cells are shown in DuckDB's form, as before.
   */
  private async keepOriginalText(
    meta: TableMeta, safeFilePath: string, dialect: { delimiter: string; quote: string } | undefined, lineLimit?: number
  ): Promise<void> {
    const typed = meta.headers.map((_, i) => i).filter(i => meta.columnTypes[i] !== 'VARCHAR' && !isNestedType(meta.columnTypes[i]));
    if (typed.length === 0) { return; }
    const textual = meta.headers.findIndex((_, i) => meta.columnTypes[i] === 'VARCHAR');
    const read = uniqueTempName('__duckcsv_text_read_');
    const lit = (v: string) => `'${v.replace(/'/g, "''")}'`;
    const options = ['all_varchar = true', 'ignore_errors = true', `header = ${meta.layout?.header ?? true}`];
    if (dialect?.delimiter) { options.push(`delim = ${lit(dialect.delimiter)}`); }
    if (dialect) { options.push(`quote = ${lit(dialect.quote)}`); }
    const table = this.q(meta.name);
    const readQ = this.q(read);
    const added: string[] = [];
    try {
      const columns = [...typed, ...(textual >= 0 ? [textual] : [])].map(i => this.q(meta.headers[i]));
      // Only the typed columns (and one text column, to check the rows match): about half a full read
      await this.engine.query(
        `CREATE TEMP TABLE ${readQ} AS SELECT ${columns.join(', ')}, 1 AS __m FROM read_csv('${safeFilePath}', ${options.join(', ')}${lineOption(lineLimit)})`
      );
      // One pass, row by row in file order: the same rows (as many, the text
      // column read alike), and how many cells of each typed column differ
      const differs = (i: number) => `CAST(t.${this.q(meta.headers[i])} AS VARCHAR) IS DISTINCT FROM r.${this.q(meta.headers[i])}`;
      const sameRows = [`count(r.__m) = count(t.${this.q(ROW_ID_COLUMN)})`];
      if (textual >= 0) {
        const c = this.q(meta.headers[textual]);
        sameRows.push(`count(*) FILTER (WHERE t.${c} IS DISTINCT FROM r.${c}) = 0`);
      }
      const check = await this.engine.query(
        `SELECT ${sameRows.join(' AND ')}, ${typed.map(i => `count(*) FILTER (WHERE ${differs(i)})`).join(', ')} ` +
        `FROM ${table} t POSITIONAL JOIN ${readQ} r`
      );
      const row = check.rows[0] ?? [];
      if (row[0] !== 'true') { return; }
      const keep = typed.filter((_, k) => Number(row[k + 1]) > 0);
      if (keep.length === 0) { return; }
      for (const i of keep) {
        await this.engine.query(`ALTER TABLE ${table} ADD COLUMN ${this.q(this.keptTextColumn(i, meta))} VARCHAR`);
        added.push(this.keptTextColumn(i, meta));
      }
      await this.engine.query(
        `UPDATE ${table} t SET ${keep.map(i => `${this.q(this.keptTextColumn(i, meta))} = CASE WHEN ${differs(i)} THEN r.${this.q(meta.headers[i])} END`).join(', ')} ` +
        `FROM ${readQ} r WHERE t.rowid = r.rowid AND (${keep.map(differs).join(' OR ')})`
      );
      meta.textColumns = Object.fromEntries(keep.map(i => [i, this.keptTextColumn(i, meta)]));
    } catch {
      // Can't be read alike: cells in DuckDB's form, as before (none half kept)
      for (const kept of added) {
        await this.engine.query(`ALTER TABLE ${table} DROP COLUMN IF EXISTS ${this.q(kept)}`).catch(() => { /* best effort */ });
      }
      meta.textColumns = undefined;
    } finally {
      await this.engine.query(`DROP TABLE IF EXISTS ${this.q(read)}`).catch(() => { /* best effort */ });
    }
  }

  /**
   * The internal columns of a CSV file being read. Numbered while reading
   * (row_number() OVER ()), native DuckDB read the file on one thread: 1M
   * rows took 1.08 s, 0.43 s without. There they are filled in after, from
   * the row ids (in file order alike); DuckDB-WASM reads on one thread anyway
   * (numbering after was slower there).
   */
  private async csvInternalColumns(): Promise<{ select: string; after: boolean }> {
    const native = await this.engine.engineKind?.().catch(() => undefined) === 'native';
    return native
      ? { select: `CAST(NULL AS BIGINT) AS ${this.q(ROW_ID_COLUMN)}, CAST(NULL AS DOUBLE) AS ${this.q(ROW_POS_COLUMN)}`, after: true }
      : { select: this.internalColumnsSelect(), after: false };
  }

  /** Internal columns created while reading a file: id and position in read order. */
  private internalColumnsSelect(): string {
    return `CAST(row_number() OVER () - 1 AS BIGINT) AS ${this.q(ROW_ID_COLUMN)}, ` +
      `CAST(row_number() OVER () - 1 AS DOUBLE) AS ${this.q(ROW_POS_COLUMN)}`;
  }

  private reservedColumnError(column: string): Error {
    return new Error(
      `Column "${column}" cannot be opened: names starting with "${INTERNAL_PREFIX}" are reserved by DuckCSV. Rename the column and try again.`
    );
  }

  /**
   * Whether the file writes its numbers with a decimal comma (1.234,56, as
   * Excel does in Italy, Germany, France…): some column holds only such
   * numbers, one at least with a comma; and no column holds numbers with a
   * decimal point (1.5 — "1.234" may be either: a thousand, here). Read from
   * the first rows.
   */
  private async usesDecimalComma(safeFilePath: string, dialect: CsvDialect): Promise<boolean> {
    const lit = (v: string) => `'${v.replace(/'/g, "''")}'`;
    const quoting = dialect.quote ? `quote=${lit(dialect.quote)}, escape=${lit(dialect.escape || dialect.quote)}` : `quote=''`;
    let rows: (string | null)[][];
    try {
      rows = (await this.engine.query(
        `SELECT * FROM read_csv('${safeFilePath}', header=false, all_varchar=true, delim=${lit(dialect.delimiter)}, ${quoting}, ` +
        `skip=${dialect.skipRows}, null_padding=true, ignore_errors=true${dialect.comment ? `, comment=${lit(dialect.comment)}` : ''}` +
        `${lineOption(dialect.lineLimit)}) LIMIT 2001`
      )).rows;
    } catch {
      return false;
    }
    if (dialect.header !== false) { rows = rows.slice(1); }
    const comma = /^[-+]?(\d{1,3}(\.\d{3})+|\d+)(,\d+)?$/;
    const point = /^[-+]?\d*\.\d+$/;
    const thousands = /^[-+]?\d{1,3}(\.\d{3})+$/;
    let commaColumn = false;
    const width = Math.max(0, ...rows.map(r => r.length));
    for (let c = 0; c < width; c++) {
      const values = rows.map(r => (r[c] ?? '').trim()).filter(v => v !== '');
      if (values.length === 0) { continue; }
      // A column of numbers with a decimal point: not a file of decimal commas
      if (values.every(v => /^[-+]?\d+(\.\d+)?$/.test(v)) && values.some(v => point.test(v) && !thousands.test(v))) { return false; }
      if (values.every(v => comma.test(v)) && values.some(v => v.includes(','))) { commaColumn = true; }
    }
    return commaColumn;
  }

  /** Delimiter and quote character DuckDB detects for the file ('' = no quoting). */
  private async sniffDialect(safeFilePath: string): Promise<CsvDialect | undefined> {
    // Lines longer than DuckDB reads by default: sniffed again with a limit as long as they are
    for (let lineLimit: number | undefined; ;) {
      try {
        const r = await this.engine.query(
          `SELECT Delimiter, Quote, NewLineDelimiter, CAST(HasHeader AS VARCHAR), Escape, CAST(SkipRows AS VARCHAR), Comment ` +
          `FROM sniff_csv('${safeFilePath}', ignore_errors=true${lineOption(lineLimit)})`
        );
        const [delimiter, quote, newline, header, escape, skipRows, comment] = r.rows[0] ?? [];
        if (!delimiter || delimiter.length !== 1) { return undefined; }
        const char = (v: string | undefined) => (v && v !== '(empty)' ? v : '');
        // NewLineDelimiter is written with backslashes: "\r\n"
        const newlines: Record<string, CsvLayout['newline']> = { '\\n': '\n', '\\r\\n': '\r\n', '\\r': '\r' };
        return {
          delimiter,
          quote: char(quote),
          escape: char(escape),
          skipRows: Number(skipRows) || 0,
          comment: char(comment),
          newline: newlines[newline],
          header: header === undefined || header === null || header === '' ? undefined : header === 'true',
          lineLimit,
        };
      } catch (error) {
        const longest = tooLongLine(error instanceof Error ? error.message : String(error));
        lineLimit = longest === undefined ? undefined : lineLimitFor(longest, lineLimit);
        if (lineLimit === undefined) { return undefined; }
      }
    }
  }

  /**
   * What the file info panel shows. Parquet: file, compression, schema and
   * key-value metadata, read from the file; CSV: how it is written.
   */
  async getFileInfo(tableName: string): Promise<FileInfo> {
    const meta = this.tables.get(tableName);
    if (!meta) { throw new Error(`Table "${tableName}" not found`); }
    const name = basename(meta.filePath);
    const yesNo = (b: boolean | undefined) => (b ? 'yes' : 'no');
    const columns = { title: 'Columns', rows: meta.headers.map((h, i) => [h, meta.columnTypes[i]] as [string, string]) };
    if (meta.format === 'json') {
      const rows: [string, string][] = [
        ['Format', 'JSON'],
        ['Rows', meta.rowCount.toLocaleString('en-US')],
        ['Columns', String(meta.headers.length)],
      ];
      return { title: name, sections: [{ title: 'File', rows }, columns] };
    }
    if (meta.format !== 'parquet') {
      const layout = meta.layout;
      const newline = { '\n': 'LF (\\n)', '\r\n': 'CRLF (\\r\\n, Windows)', '\r': 'CR (\\r)' }[layout?.newline ?? '\n'];
      const rows: [string, string][] = [
        ['Rows', meta.rowCount.toLocaleString('en-US')],
        ['Columns', String(meta.headers.length)],
        ['Delimiter', `${meta.delimiter} (${JSON.stringify(meta.delimiterChar)})`],
        ['Line endings', newline],
        ['Encoding', encodingLabel(layout?.encoding ?? 'utf-8')],
        ['Numbers', layout?.decimalComma ? 'decimal comma: 1.234,56' : 'decimal point: 1234.56'],
        ['Byte order mark (BOM)', yesNo(layout?.bom || layout?.encoding?.startsWith('utf-16'))],
        ['Header row', yesNo(layout?.header ?? true)],
      ];
      if (layout?.headerNames) { rows.push(['Column names in the file', layout.headerNames.map(h => JSON.stringify(h)).join(', ')]); }
      if (meta.rejectedRows) { rows.push(['Rows that could not be read', meta.rejectedRows.toLocaleString('en-US')]); }
      if (meta.quoteSuspectCells) { rows.push(['Quoting', 'could not be read reliably (see the warning)']); }
      const json = meta.headers.filter((_, i) => this.isJsonColumn(meta, i));
      if (json.length > 0) { rows.push(['Columns of JSON', `${json.join(', ')} (query them as nested values: ${json[0]}.key)`]); }
      return {
        title: name,
        sections: [
          { title: 'File', rows },
          columns,
        ],
      };
    }
    // The file may need an alias, or a copy when it can't be opened for writing (see loadTable)
    const read = (copy: boolean) => withSafeSourcePath(meta.filePath, async (readPath) => {
      const path = readPath.replace(/\\/g, '/').replace(/'/g, "''");
      try {
        const file = (await this.engine.query(
          `SELECT created_by, CAST(num_rows AS VARCHAR), CAST(num_row_groups AS VARCHAR), CAST(format_version AS VARCHAR), ` +
          `CAST(file_size_bytes AS VARCHAR), encryption_algorithm FROM parquet_file_metadata('${path}')`
        )).rows[0] ?? [];
        const codecs = (await this.engine.query(
          `SELECT compression, count(*) FROM parquet_metadata('${path}') GROUP BY compression ORDER BY count(*) DESC`
        )).rows.map(r => r[0]);
        const schema = (await this.engine.query(
          // The first row is the schema's root (its name depends on the writer)
          // The short annotation (UTF8, INT_32, DECIMAL(10,2)); the long logical type only if there is none
          `SELECT name, type, CASE WHEN converted_type = 'DECIMAL' THEN 'DECIMAL(' || precision || ',' || scale || ')' ` +
          `ELSE coalesce(converted_type, logical_type) END, repetition_type ` +
          `FROM (SELECT *, row_number() OVER () AS n FROM parquet_schema('${path}')) WHERE n > 1 ORDER BY n`
        )).rows;
        const kv = await this.engine.query(`SELECT decode(key), decode(value) FROM parquet_kv_metadata('${path}')`)
          .then(r => r.rows as [string, string][], () => [['(binary)', 'key-value metadata that is not text'] as [string, string]]);
        return { file, codecs, schema, kv };
      } finally {
        await this.engine.dropFile?.(readPath.replace(/\\/g, '/')).catch(() => { /* best effort */ });
      }
    }, undefined, { copy });
    const info = await read(false).catch(err => (isAccessError(err) ? read(true) : Promise.reject(err)));
    const [createdBy, numRows, numRowGroups, version, size, encryption] = info.file;
    const fileRows: [string, string][] = [
      ['Rows', Number(numRows).toLocaleString('en-US')],
      ['Row groups', `${numRowGroups}${meta.parquet?.rowGroupSize ? ` (up to ${meta.parquet.rowGroupSize.toLocaleString('en-US')} rows each)` : ''}`],
      ['Compression', info.codecs.join(', ') || 'none'],
      ['Created by', createdBy || 'unknown'],
      ['Format version', version || 'unknown'],
      ['Size', `${Number(size).toLocaleString('en-US')} bytes`],
    ];
    if (encryption) { fileRows.push(['Encryption', encryption]); }
    return {
      title: name,
      sections: [
        { title: 'File', rows: fileRows },
        {
          title: 'Schema (as stored in the file)',
          rows: info.schema.map(([col, type, logical, repetition]) =>
            [col, [type, logical, repetition && repetition !== 'REQUIRED' ? repetition.toLowerCase() : ''].filter(Boolean).join(' · ')] as [string, string]),
        },
        { title: 'Columns (as DuckDB reads them)', rows: meta.headers.map((h, i) => [h, meta.columnTypes[i]] as [string, string]) },
        { title: 'Key-value metadata', rows: info.kv.length > 0 ? info.kv : [['(none)', '']] },
      ],
    };
  }

  /** How a Parquet file was written (compression, row groups, key-value metadata). Best effort. */
  private async readParquetWriteOptions(safeFilePath: string): Promise<ParquetWriteOptions> {
    const options: ParquetWriteOptions = { compression: 'ZSTD', keyValue: [] };
    try {
      const codec = await this.engine.query(
        `SELECT compression FROM parquet_metadata('${safeFilePath}') GROUP BY compression ORDER BY count(*) DESC LIMIT 1`
      );
      if (codec.rows[0]?.[0]) { options.compression = codec.rows[0][0]; }
      const groups = await this.engine.query(`SELECT max(row_group_num_rows) FROM parquet_metadata('${safeFilePath}')`);
      const size = Number(groups.rows[0]?.[0]);
      if (Number.isInteger(size) && size > 0) { options.rowGroupSize = size; }
    } catch { /* keep the defaults */ }
    try {
      const kv = await this.engine.query(`SELECT decode(key), decode(value) FROM parquet_kv_metadata('${safeFilePath}')`);
      options.keyValue = kv.rows.map(r => [r[0], r[1]] as [string, string]);
    } catch { /* not text (binary metadata): not kept */ }
    return options;
  }

  /**
   * How the file is laid out (line endings, BOM, header line), to save it the
   * same way. Best effort: anything unknown falls back to the usual layout.
   */
  private async readLayout(
    filePath: string, safeFilePath: string, headers: string[], dialect: CsvDialect | undefined, lineLimit?: number
  ): Promise<CsvLayout> {
    let start = Buffer.alloc(0);
    let size = 0;
    let last = -1;
    try {
      const fh = await open(filePath, 'r');
      try {
        size = (await fh.stat()).size;
        const buf = Buffer.alloc(Math.min(size, 65536));
        const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
        start = buf.subarray(0, bytesRead);
        if (size > 0) {
          const end = Buffer.alloc(1);
          await fh.read(end, 0, 1, size - 1);
          last = end[0];
        }
      } finally { await fh.close(); }
    } catch { /* unreadable here: DuckDB read it, keep the defaults */ }

    const bom = start.length >= 3 && start[0] === 0xef && start[1] === 0xbb && start[2] === 0xbf;
    const text = start.toString('utf8');
    const lf = text.indexOf('\n');
    const newline: CsvLayout['newline'] = dialect?.newline
      ?? (lf > 0 && text[lf - 1] === '\r' ? '\r\n' : lf < 0 && text.includes('\r') ? '\r' : '\n');
    const layout: CsvLayout = { newline, bom, header: dialect?.header ?? true, empty: size === 0 || undefined };
    if (size > 0 && last !== 0x0a && last !== 0x0d) { layout.noFinalNewline = true; }
    // Quotes where none are needed ("1","Ann"): kept (the whole file, if it is all in the sample)
    const sample = start.length === size ? text + (layout.noFinalNewline ? '\n' : '') : text;
    const quoted = dialect && quotedFields(sample, dialect.delimiter, dialect.quote, headers.length, layout.header, dialect.skipRows, dialect.comment);
    if (quoted) { layout.quoted = quoted; }
    if (dialect && dialect.quote !== '"') { layout.quote = dialect.quote; }
    if (dialect?.quote && dialect.escape && dialect.escape !== dialect.quote) { layout.escape = dialect.escape; }
    if (dialect?.skipRows) { layout.skipRows = dialect.skipRows; }
    if (!layout.header || layout.empty || !dialect) { return layout; }

    // The first record as written (quotes resolved): DuckDB renames duplicate and empty names
    const str = (v: string) => `'${v.replace(/'/g, "''")}'`;
    try {
      const quoting = dialect.quote ? `quote=${str(dialect.quote)}, escape=${str(dialect.escape || dialect.quote)}` : `quote=''`;
      // Past the lines skipped and the comments: the first record is the header (not a title, a comment)
      const before = (dialect.skipRows > 0 ? `, skip=${dialect.skipRows}` : '') + (dialect.comment ? `, comment=${str(dialect.comment)}` : '');
      const r = await this.engine.query(
        `SELECT * FROM read_csv('${safeFilePath}', header=false, all_varchar=true, delim=${str(dialect.delimiter)}, ${quoting}${before}, ` +
        `null_padding=true, ignore_errors=true${lineOption(lineLimit)}) LIMIT 1`
      );
      const names = (r.rows[0] ?? []).map((v, i) => (i === 0 ? (v ?? '').replace(/^\ufeff/, '') : v ?? ''));
      if (names.length === headers.length && names.some((n, i) => n !== headers[i])) { layout.headerNames = names; }
    } catch { /* keep the table's names */ }
    return layout;
  }

  private async countQuoteStartingCells(tableName: string, headers: string[], types: string[]): Promise<number> {
    const text = headers.filter((_, i) => types[i] === 'VARCHAR');
    if (text.length === 0) { return 0; }
    const checks = text.map(h => `count(*) FILTER (WHERE starts_with(${this.q(h)}, '"'))`).join(' + ');
    const r = await this.engine.query(`SELECT ${checks} FROM ${this.q(tableName)}`);
    return Number(r.rows[0][0]);
  }

  /**
   * Best effort: read the file with standard quoting to find the first line
   * that breaks it (typically an unterminated quote).
   */
  private async locateQuoteProblem(safeFilePath: string, headers: string[], delimiter: string, lineLimit?: number): Promise<number | undefined> {
    const rejectsTable = uniqueTempName('__duckcsv_quote_rejects_');
    const rejectsScan = uniqueTempName('__duckcsv_quote_scan_');
    const str = (v: string) => `'${v.replace(/'/g, "''")}'`;
    try {
      const columns = `{${headers.map(h => `${str(h)}: 'VARCHAR'`).join(', ')}}`;
      await this.engine.query(
        `SELECT count(*) FROM read_csv('${safeFilePath}', auto_detect=false, header=true, columns=${columns}, ` +
        `delim=${str(delimiter)}, quote='"', escape='"', ignore_errors=true, store_rejects=true, ` +
        `rejects_table='${rejectsTable}', rejects_scan='${rejectsScan}'${lineOption(lineLimit)})`
      );
      const r = await this.engine.query(`SELECT min(line) FROM ${this.q(rejectsTable)}`);
      const line = Number(r.rows[0]?.[0]);
      return Number.isFinite(line) && line > 0 ? line : undefined;
    } catch {
      return undefined;
    } finally {
      await this.engine.query(`DROP TABLE IF EXISTS ${this.q(rejectsTable)}`).catch(() => { /* best effort */ });
      await this.engine.query(`DROP TABLE IF EXISTS ${this.q(rejectsScan)}`).catch(() => { /* best effort */ });
    }
  }

  /** After saving the table to `filePath`: the file now holds exactly the table. */
  markSavedTo(tableName: string, filePath: string, mtime: number, delimiterChar?: string, encoding?: TextEncoding): void {
    const meta = this.tables.get(tableName);
    if (!meta) { return; }
    meta.filePath = filePath;
    // Saved in another encoding (UTF-8, with its byte order mark): saved so from now on
    if (encoding && meta.layout) {
      meta.layout.encoding = encoding === 'utf-8' ? undefined : encoding;
      if (encoding === 'utf-8') { meta.layout.bom = true; }
    }
    if (delimiterChar !== undefined) {
      ({ name: meta.delimiter, char: meta.delimiterChar } = this.delimiterInfo(delimiterChar));
    }
    meta.mtime = mtime;
    meta.rejectedRows = 0;
    meta.rejectedSamples = [];
    meta.quoteSuspectCells = 0;
    meta.quoteIssueLine = undefined;
  }

  /**
   * read_csv with ignore_errors + store_rejects: loads exactly the rows the
   * lenient parser accepts and returns how many (and which) were skipped.
   */
  private async loadCsvRecordingRejects(
    tableName: string, safeFilePath: string, dialect?: CsvDialect
  ): Promise<{ count: number; samples: { line: number; error: string }[]; lineLimit?: number }> {
    // The dialect just sniffed: read_csv_auto would look for it again, its
    // longest step (a Parquet file saved as CSV, 2.5 MB lines: 40 s, 4 s so)
    const lit = (v: string) => `'${v.replace(/'/g, "''")}'`;
    const sniffed = !dialect ? '' : `, delim=${lit(dialect.delimiter)}, quote=${lit(dialect.quote)}, escape=${lit(dialect.escape)}` +
      (dialect.header === undefined ? '' : `, header=${dialect.header}`) +
      (dialect.skipRows > 0 ? `, skip=${dialect.skipRows}` : '') +
      (dialect.comment ? `, comment=${lit(dialect.comment)}` : '') +
      (dialect.decimalComma ? `, decimal_separator=',', thousands='.'` : '');
    // DuckDB guesses each column's type from a sample: a row whose value
    // doesn't fit it (text far down a column of numbers) was skipped — and
    // lost on save. Such columns are read as text instead (their text is what
    // the grid shows anyway), and the file read again: only rows that can't
    // be read at all (a wrong number of fields…) are skipped.
    let asText: string[] = [];
    // A line longer than DuckDB read (an error, or a row skipped: lost on save)
    // means reading the file again with a limit as long as it
    let lineLimit = dialect?.lineLimit;
    const longer = (longest: number | undefined): boolean => {
      const limit = longest === undefined ? undefined : lineLimitFor(longest, lineLimit);
      if (limit !== undefined) { lineLimit = limit; }
      return limit !== undefined;
    };
    const internal = await this.csvInternalColumns();
    for (let attempt = 0; ; attempt++) {
      const rejectsTable = uniqueTempName('__duckcsv_rejects_');
      const rejectsScan = uniqueTempName('__duckcsv_rejects_scan_');
      const types = asText.length > 0 ? `, types={${asText.map(c => `'${c.replace(/'/g, "''")}': 'VARCHAR'`).join(', ')}}` : '';
      try {
        await this.engine.query(`DROP TABLE IF EXISTS ${this.q(tableName)}`);
        try {
          await this.engine.query(
            `CREATE TABLE ${this.q(tableName)} AS SELECT *, ${internal.select} FROM read_csv_auto('${safeFilePath}', ignore_errors=true, ` +
            `store_rejects=true, rejects_table='${rejectsTable}', rejects_scan='${rejectsScan}'${sniffed}${types}${lineOption(lineLimit)})`
          );
        } catch (error) {
          if (longer(tooLongLine(error instanceof Error ? error.message : String(error)))) { attempt--; continue; }
          if (asText.length === 0) { throw error; }
          // Never worse than before: read it as DuckDB guessed (those rows reported)
          asText = [];
          attempt = 3;
          continue;
        }
        const skipped = (await this.engine.query(
          `SELECT max(TRY_CAST(regexp_extract(error_message, 'Actual Size:\\s*(\\d+)', 1) AS BIGINT)) ` +
          `FROM ${this.q(rejectsTable)} WHERE error_type = 'LINE SIZE OVER MAXIMUM'`
        )).rows[0]?.[0];
        if (skipped && longer(Number(skipped))) { attempt--; continue; }
        const casts = (await this.engine.query(
          `SELECT DISTINCT column_name FROM ${this.q(rejectsTable)} WHERE error_type = 'CAST' AND column_name IS NOT NULL`
        )).rows.map(r => r[0]).filter(c => !asText.includes(c));
        if (casts.length > 0 && attempt < 3) {
          asText.push(...casts);
          continue;
        }
        if (internal.after) {
          // In file order, as row_number() numbered them
          await this.engine.query(
            `UPDATE ${this.q(tableName)} SET ${this.q(ROW_ID_COLUMN)} = rowid, ${this.q(ROW_POS_COLUMN)} = rowid`
          );
        }
        const count = await this.engine.query(`SELECT count(DISTINCT line) FROM ${this.q(rejectsTable)}`);
        const samples = await this.engine.query(
          `SELECT line, first(error_message) FROM ${this.q(rejectsTable)} GROUP BY line ORDER BY line LIMIT 3`
        );
        return {
          count: Number(count.rows[0][0]),
          samples: samples.rows.map(r => ({ line: Number(r[0]), error: r[1] })),
          lineLimit,
        };
      } finally {
        await this.engine.query(`DROP TABLE IF EXISTS ${this.q(rejectsTable)}`).catch(() => { /* best effort */ });
        await this.engine.query(`DROP TABLE IF EXISTS ${this.q(rejectsScan)}`).catch(() => { /* best effort */ });
      }
    }
  }

  /**
   * Call after the engine restarted (every table is gone): reload every
   * file-backed table under its current name, forget the others.
   * Returns the tables that could not be reloaded.
   */
  async reloadAfterRestart(): Promise<TableMeta[]> {
    this.resetViewState();
    const failed: TableMeta[] = [];
    const databases = [...this.databases.keys()];
    this.databases.clear(); // detached with the engine
    for (const path of databases) {
      const tables = [...this.tables.values()].filter(t => t.database && t.filePath === path);
      const opened = tables.filter(t => t.database!.opened).map(t => t.name);
      try {
        await this.loadDatabase(vscode.Uri.file(path));
        for (const name of opened) { await this.openDatabaseTable(name); }
      } catch {
        for (const meta of tables) { this.releaseTable(meta.name); }
        failed.push(...tables.slice(0, 1));
      }
    }
    for (const meta of [...this.tables.values()].filter(t => !t.database)) {
      if (!meta.filePath) {
        this.releaseTable(meta.name);
        continue;
      }
      try {
        await this.loadTable(vscode.Uri.file(meta.filePath), meta.name);
      } catch {
        this.releaseTable(meta.name);
        failed.push(meta);
      }
    }
    return failed;
  }

  /** Forget the materialized view (e.g. after an engine restart). */
  resetViewState(): void {
    this.viewTable = null;
    this.viewFingerprint = '';
    this.viewSearch = null;
    this.viewCache = []; // the engine restarted: its tables are gone
    this.viewTotalRows = 0;
    this.viewGaps = [];
    this.viewBuildPromise = null;
    this.jsonUsableResult = undefined; // a new worker: check the extensions again
  }

  async dropTable(name: string): Promise<void> {
    // Only drop tables this manager owns: another panel may use the same name
    if (!this.tables.has(name)) { return; }
    this.dropViewFor(name);
    await this.dropJsonTables(this.tables.get(name)!);
    const database = this.tables.get(name)?.database;
    const isDatabaseView = !!database && !(database.isView && database.opened); // see loadDatabase
    this.releaseTable(name);
    await this.engine.query(`DROP ${isDatabaseView ? 'VIEW' : 'TABLE'} IF EXISTS ${this.q(name)}`);
  }

  async dropAllTables(): Promise<void> {
    for (const name of [...this.tables.keys()]) {
      await this.dropTable(name);
    }
    for (const path of [...this.databases.keys()]) { await this.detachDatabase(path); }
  }

  // ─── Databases ───────────────────────────────────────────────────────────

  /** Databases attached, by file: the name DuckDB knows each by. */
  private databases = new Map<string, string>();

  /**
   * Open a database file (or read it again): each of its tables gets a name
   * here, and is read from the file — a view over it, nothing copied in
   * memory. They can be queried at once; showing one needs openDatabaseTable.
   * Returns the names, those of the main schema first.
   */
  async loadDatabase(uri: vscode.Uri): Promise<string[]> {
    const path = uri.fsPath;
    const mtime = (await vscode.workspace.fs.stat(uri)).mtime;
    const kind = await databaseKind(path);
    const id = (schema: string, table: string) => JSON.stringify([schema, table]);
    const before = new Map<string, string>(); // read again: the same names for the same tables
    const close = async () => {
      for (const meta of [...this.tables.values()]) {
        if (!meta.database || meta.filePath !== path) { continue; }
        before.set(id(meta.database.schema, meta.database.table), meta.name);
        await this.dropTable(meta.name).catch(() => this.releaseTable(meta.name)); // gone with a restarted engine
      }
      await this.detachDatabase(path);
    };
    if (kind && kind !== 'duckdb') {
      const listed = await listTables(this.engine, kind, path);
      await close();
      this.databases.set(path, ''); // nothing attached
      return listed.map(table => {
        const name = this.allocateName(before.get(id('main', table.name)) ?? (kind === 'excel' ? sheetTableName(table.name) : table.name), true);
        this.ownTable({
          name, filePath: path, mtime,
          delimiter: 'Comma', delimiterChar: ',',
          headers: table.columns, columnTypes: table.columns.map(() => 'VARCHAR'), originalTypes: [],
          rowCount: table.rows ?? 0,
          database: { schema: 'main', table: table.name, isView: true, opened: false, reader: kind, counted: table.rows !== undefined },
        });
        return name;
      });
    }
    // Closed once the file could be opened again — DuckDB-WASM would see its old content: before
    const native = await this.engine.engineKind?.().catch(() => undefined) === 'native';
    if (!native) { await close(); }
    const alias = await attachDatabase(this.engine, path);
    const tables = await databaseTables(this.engine, alias).catch(async (error: unknown) => {
      await this.engine.query(`DETACH ${this.q(alias)}`).catch(() => { /* best effort */ });
      throw error;
    });
    if (native) { await close(); }
    this.databases.set(path, alias);

    const names: string[] = [];
    for (const table of tables) {
      if (table.columns.length === 0) { continue; }
      const name = this.allocateName(
        before.get(id(table.schema, table.name)) ?? (table.schema === 'main' ? table.name : `${table.schema}_${table.name}`),
        true
      );
      const source = [alias, table.schema, table.name].map(part => this.q(part)).join('.');
      // The rows of a table are known by DuckDB's row id; a database's view has none (see openDatabaseTable)
      await this.engine.query(
        `CREATE VIEW ${this.q(name)} AS SELECT ${table.isView ? '' : `rowid AS ${this.q(ROW_ID_COLUMN)}, `}* FROM ${source}`
      );
      const columnTypes = table.columns.map(c => c.type);
      this.ownTable({
        name, filePath: path, mtime,
        delimiter: 'Comma', delimiterChar: ',',
        headers: table.columns.map(c => c.name), columnTypes, originalTypes: [...columnTypes],
        rowCount: table.estimatedRows ?? 0,
        database: { schema: table.schema, table: table.name, isView: table.isView, opened: false },
        ...(table.isView ? {} : { rowIdColumn: ROW_ID_COLUMN, rowPosColumn: ROW_ID_COLUMN, keyColumn: ROW_ID_COLUMN }),
      });
      names.push(name);
    }
    return names;
  }

  /**
   * Make a database's table ready for the grid: its exact number of rows; a
   * view of the database is run once, its rows kept in memory (they have no
   * id, and each page would run it again). Nothing to do for other tables.
   */
  async openDatabaseTable(name: string): Promise<void> {
    const meta = this.tables.get(name);
    if (!meta?.database || meta.database.opened) { return; }
    const { schema, table, isView, reader } = meta.database;
    if (reader) {
      const written = await readTable(this.engine, reader, meta.filePath, table, (columns, source) => this.engine.query(
        `CREATE OR REPLACE TABLE ${this.q(name)} AS SELECT ${columns}, ${this.internalColumnsSelect()} FROM ${source}`
      ));
      meta.skippedRows = written.skippedRows;
      meta.headers = written.columns.map(c => c.name);
      meta.columnTypes = written.columns.map(c => c.type);
      meta.originalTypes = [...meta.columnTypes];
      meta.rowIdColumn = ROW_ID_COLUMN;
      meta.rowPosColumn = ROW_POS_COLUMN;
    } else if (isView) {
      const source = [this.databases.get(meta.filePath)!, schema, table].map(part => this.q(part)).join('.');
      // Run before the name changes hands: a view that fails stays as it is
      const rows = this.q(uniqueTempName('__duckcsv_view_'));
      await this.engine.query(`CREATE TABLE ${rows} AS SELECT *, ${this.internalColumnsSelect()} FROM ${source}`);
      await this.engine.query(`DROP VIEW IF EXISTS ${this.q(name)}`);
      await this.engine.query(`ALTER TABLE ${rows} RENAME TO ${this.q(name)}`);
      meta.rowIdColumn = ROW_ID_COLUMN;
      meta.rowPosColumn = ROW_POS_COLUMN;
    }
    meta.rowCount = await this.getRowCount(name);
    meta.database.opened = true;
  }

  /** Open the tables a query names that DuckDB doesn't have yet (see DatabaseTableSource.reader). */
  async openTablesNamedIn(sql: string): Promise<void> {
    const text = sql.toLowerCase();
    for (const { name, database } of [...this.tables.values()]) {
      if (!database?.reader || database.opened) { continue; }
      const plain = name.toLowerCase();
      if (text.includes(plain) || text.includes(plain.replace(/"/g, '""'))) { await this.openDatabaseTable(name); }
    }
  }

  private async detachDatabase(path: string): Promise<void> {
    const alias = this.databases.get(path);
    this.databases.delete(path);
    if (!alias) { return; }
    await this.engine.query(`DETACH DATABASE IF EXISTS ${this.q(alias)}`).catch(() => { /* gone with a restarted engine */ });
    await this.engine.dropFile?.(path.replace(/\\/g, '/')).catch(() => { /* best effort */ });
  }

  /** The loaded tables of CSV and TSV files that a query names (as whole words). */
  csvTablesNamedIn(sql: string): TableMeta[] {
    const text = sql.toLowerCase();
    const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return [...this.tables.values()].filter(meta => meta.format === 'csv' && meta.filePath !== '' &&
      new RegExp(`(?<![\\w])${escape(meta.name.toLowerCase())}(?![\\w])`).test(text));
  }

  getLoadedTables(): TableMeta[] {
    return Array.from(this.tables.values());
  }

  getTableMeta(name: string): TableMeta | undefined {
    return this.tables.get(name);
  }

  /** Register an existing table (e.g. from a query result) without loading from file. */
  registerTable(meta: TableMeta): void {
    this.ownTable(meta);
  }

  /** Remove a table from the registry without dropping it from DuckDB. */
  unregisterTable(name: string): void {
    this.dropViewFor(name);
    this.releaseTable(name);
  }

  // ─── Schema Queries ──────────────────────────────────────────────────────

  async getHeaders(tableName: string): Promise<string[]> {
    const escaped = tableName.replace(/'/g, "''");
    const result = await this.engine.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = '${escaped}' AND ${OWN_CATALOGS} ORDER BY ordinal_position`
    );
    return result.rows.map(row => row[0]).filter(h => !isInternalColumn(h));
  }

  /**
   * Current types of the given columns, read from DuckDB (not from TableMeta,
   * so a type changed by an edit can never make the search skip a column).
   */
  private async currentTypes(tableName: string, headers: string[]): Promise<(string | undefined)[]> {
    const escaped = tableName.replace(/'/g, "''");
    const result = await this.engine.query(
      `SELECT column_name, data_type FROM information_schema.columns WHERE table_name = '${escaped}' AND ${OWN_CATALOGS}`
    );
    const byName = new Map(result.rows.map(row => [row[0], row[1]]));
    return headers.map(h => byName.get(h));
  }

  /** Column types for SqlBuilder.buildWhere, only needed with a filter or a search. */
  private async whereTypes(
    tableName: string, filters: ColumnFilters, searchTerm: string, headers: string[]
  ): Promise<(string | undefined)[] | undefined> {
    const filtering = Object.values(filters).some(values => values.length > 0);
    if (!searchTerm && !filtering) { return undefined; }
    const types = await this.currentTypes(tableName, headers);
    // A column showing the file's text is filtered and searched as that text
    const kept = this.tables.get(tableName)?.textColumns;
    return kept ? types.map((t, i) => (kept[i] ? 'VARCHAR' : t)) : types;
  }

  async getColumnTypes(tableName: string): Promise<string[]> {
    const escaped = tableName.replace(/'/g, "''");
    const result = await this.engine.query(
      `SELECT column_name, data_type FROM information_schema.columns WHERE table_name = '${escaped}' AND ${OWN_CATALOGS} ORDER BY ordinal_position`
    );
    return result.rows.filter(row => !isInternalColumn(row[0])).map(row => row[1]);
  }

  // ─── Row Identity Helpers ────────────────────────────────────────────────

  /** Expression finding a row fast in its table (`prefix`: the table's alias and a dot): DuckDB's rowid. */
  private keyExpr(meta: TableMeta | undefined, prefix = ''): string {
    return `${prefix}${meta?.keyColumn ? this.q(meta.keyColumn) : 'rowid'}`;
  }

  /** Expression giving the id sent to the webview as "rowid". */
  private ridExpr(meta: TableMeta | undefined): string {
    if (meta?.useOrigRid) { return '"__orig_rid"'; }
    return meta?.rowIdColumn ? this.q(meta.rowIdColumn) : 'rowid';
  }

  /** Column addressing a row in mutations (stable id when available). */
  private idColumn(meta: TableMeta | undefined): string {
    return meta?.rowIdColumn ? this.q(meta.rowIdColumn) : 'rowid';
  }

  /** Expression giving the logical row order (also the tie-breaker for sorts). */
  private positionExpr(meta: TableMeta | undefined): string {
    return meta?.rowPosColumn ? this.q(meta.rowPosColumn) : 'rowid';
  }

  /** Number of rows matching the current filters/search (for row-count updates). */
  async getFilteredCount(
    tableName: string, params: { filters: ColumnFilters; sort: SortState; searchTerm: string }
  ): Promise<number> {
    const meta = this.tables.get(tableName);
    const headers = meta ? meta.headers : await this.getHeaders(tableName);
    const whereStr = SqlBuilder.buildWhere(params.filters, params.searchTerm, headers, await this.whereTypes(tableName, params.filters, params.searchTerm, headers), undefined, this.shownTextOf(meta));
    if (!whereStr) { return meta ? meta.rowCount : this.getRowCount(tableName); }
    const result = await this.engine.query(`SELECT COUNT(*) FROM ${this.q(tableName)} ${whereStr}`);
    return Number(result.rows[0][0]);
  }

  async getRowCount(tableName: string): Promise<number> {
    const result = await this.engine.query(`SELECT COUNT(*) FROM ${this.q(tableName)}`);
    return Number(result.rows[0][0]);
  }

  // ─── Data Page (Pagination) ──────────────────────────────────────────────

  async getDataPage(
    tableName: string,
    params: { filters: ColumnFilters; sort: SortState; searchTerm: string; offset: number; limit: number },
    stillWanted?: StillWanted
  ): Promise<DataPage> {
    // The rows just read to size the pages (see getPageSize): taken now, before anything else can change the table
    const sample = this.pageSample?.tableName === tableName ? this.pageSample : undefined;
    this.pageSample = undefined;
    const meta = this.tables.get(tableName);
    const headers = meta ? meta.headers : await this.getHeaders(tableName);
    const whereTypes = await this.whereTypes(tableName, params.filters, params.searchTerm, headers);
    const textOf = this.shownTextOf(meta);
    const whereStr = SqlBuilder.buildWhere(params.filters, params.searchTerm, headers, whereTypes, undefined, textOf);
    const orderClause = SqlBuilder.buildOrderBy(params.sort, headers);
    // What the view is a search for: a longer term can then search the previous result only
    const search: ViewSearch | undefined = params.searchTerm ? {
      table: tableName,
      term: params.searchTerm,
      filters: SqlBuilder.buildWhere(params.filters, '', headers, whereTypes, undefined, textOf),
      order: orderClause,
      columns: SqlBuilder.searchedColumns(headers, whereTypes, params.searchTerm),
      match: SqlBuilder.searchMatch(params.searchTerm, headers, whereTypes, 't', textOf),
    } : undefined;
    const types = meta ? meta.columnTypes : await this.getColumnTypes(tableName);
    const nested = headers.map((_, i) => i).filter(i => isNestedType(types[i]));
    const nestedColumns = nested.length > 0 && await this.jsonUsable() ? nested : [];
    // Cell values are always read as DuckDB-formatted text (see SqlBuilder.selectAsText)
    const select = SqlBuilder.selectAsText(headers, 't', CELL_TEXT_LIMIT, this.shownTextOf(meta));
    // Fast path: no sort/filter/search and rows physically in position order
    // → read directly from table (skip view creation)
    if (!whereStr && !orderClause && meta?.inOrder !== false) {
      const read = (offset: number, limit: number) =>
        this.readStored(tableName, meta, headers, select, nested.length > 0, nestedColumns, offset, limit);
      const result = sample && params.offset === 0
        ? await this.afterSample(sample, params.limit, read)
        : await read(params.offset, params.limit);
      const totalRows = meta ? meta.rowCount : await this.getRowCount(tableName);

      if (result.rows.length === 0) {
        return { rows: [], rowids: [], filteredCount: totalRows };
      }
      return { ...this.splitPage(result.rows, headers.length, result.nestedColumns), filteredCount: totalRows };
    }

    let view = await this.ensureView(tableName, whereStr, orderClause, stillWanted, search);
    // Guard: if the view was replaced by a concurrent buildView, retry once
    if (view && this.viewTable !== view.viewName) {
      view = await this.ensureView(tableName, whereStr, orderClause, stillWanted, search);
    }
    if (!view) { return { rows: [], rowids: [], filteredCount: 0 }; } // superseded

    const viewName = view.viewName;
    // Joined to the view, the table is scanned from the page's lowest rowid to
    // its highest: next to a row put back by undo or inserted (stored last),
    // every page scanned the whole table (75 ms a page on 1M rows, against
    // 9). A page that is a few runs of rowids is read by those ranges; one
    // spread over the table (sorted, searched) is joined: thousands of rowids
    // in an IN list took DuckDB seconds.
    const keys = (await this.engine.query(
      `SELECT v.__rid, v.__key FROM ${this.viewRange(viewName, params.offset, params.offset + params.limit)} ORDER BY v.__pos`
    )).rows;
    const copied = nested.length > 0; // see readByKeys
    if (runsOf(keys.map(k => Number(k[1]))) > PAGE_RANGES_MAX) {
      const result = await this.queryPage(tableName, nestedColumns, params.limit, (json, from, count) => {
        const range = this.viewRange(viewName, params.offset + from, params.offset + from + count);
        return copied
          ? `WITH ${PAGE_ROWS} AS MATERIALIZED (SELECT v.__rid AS ${PAGE_RID}, v.__pos AS ${PAGE_POS}, t.* ` +
            `FROM ${range} JOIN ${this.q(tableName)} t ON ${this.keyExpr(meta, 't.')} = v.__key) ` +
            `SELECT t.${PAGE_RID}, ${select}${json(headers, 't')} FROM ${PAGE_ROWS} t ORDER BY t.${PAGE_POS}`
          : `SELECT v.__rid, ${select}${json(headers, 't')} FROM ${range} JOIN ${this.q(tableName)} t ON ${this.keyExpr(meta, 't.')} = v.__key ORDER BY v.__pos`;
      });
      return { ...this.splitPage(result.rows, headers.length, result.nestedColumns), filteredCount: view.totalRows };
    }
    const result = await this.readByKeys(tableName, headers, select, nestedColumns, copied, keys);
    return { ...this.splitPage(result.rows, headers.length, result.nestedColumns), filteredCount: view.totalRows };
  }

  /**
   * Rows [offset, offset + limit) of a table as stored (no view):
   * [rid, ...cells, ...json of the nested columns]. With nested columns,
   * their ids first, then the rows by id from a copy (see readByKeys): read
   * and converted at once took 20–50% longer (0.12–0.45 s against 0.09–0.14
   * for the first 50 rows of the user's Parquet file).
   */
  private async readStored(
    tableName: string, meta: TableMeta | undefined, headers: string[], select: string,
    hasNested: boolean, nestedColumns: number[], offset: number, limit: number
  ): Promise<{ rows: string[][]; nestedColumns: number[] }> {
    const rid = this.ridExpr(meta);
    if (hasNested) {
      const keys = (await this.engine.query(`SELECT ${rid}, ${this.keyExpr(meta)} FROM ${this.q(tableName)} LIMIT ${limit} OFFSET ${offset}`)).rows;
      if (runsOf(keys.map(k => Number(k[1]))) <= PAGE_RANGES_MAX) {
        return this.readByKeys(tableName, headers, select, nestedColumns, true, keys);
      }
    }
    return this.queryPage(tableName, nestedColumns, limit, (json, from, count) =>
      `SELECT ${rid} as __rid, ${select}${json(headers, 't')} FROM ${this.q(tableName)} t LIMIT ${count} OFFSET ${offset + from}`
    );
  }

  /**
   * Rows of a table by rowid, in the order of `keys` ([rid, rowid] each):
   * [rid, ...cells, ...json of the nested columns]. Rows picked out by id
   * stay tied to the block of 2048 rows they were read with, and converting
   * nested values went through the whole block's values (to_json too, even
   * where no value needed it): 0.3–0.9 s for 50 rows of the user's Parquet
   * file. With `copied` they are converted from a copy of the rows instead
   * (~0.1 s). Flat values don't need it.
   */
  private async readByKeys(
    tableName: string, headers: string[], select: string, nestedColumns: number[], copied: boolean, keys: string[][]
  ): Promise<{ rows: string[][]; nestedColumns: number[] }> {
    const key = this.keyExpr(this.tables.get(tableName), 't.');
    const result = await this.queryPage(tableName, nestedColumns, keys.length, (json, from, count) => {
      const ids = SqlBuilder.idsIn(key, keys.slice(from, from + count).map(k => Number(k[1])));
      return copied
        ? `WITH ${PAGE_ROWS} AS MATERIALIZED (SELECT ${key} AS ${PAGE_RID}, t.* FROM ${this.q(tableName)} t WHERE ${ids}) ` +
          `SELECT t.${PAGE_RID}, ${select}${json(headers, 't')} FROM ${PAGE_ROWS} t`
        : `SELECT ${key}, ${select}${json(headers, 't')} FROM ${this.q(tableName)} t WHERE ${ids}`;
    });
    // In the order of the keys, each with its row id
    const byKey = new Map(result.rows.map(r => [Number(r[0]), r]));
    const rows = keys.flatMap(([rid, key]) => {
      const row = byKey.get(Number(key));
      return row ? [[rid, ...row.slice(1)]] : [];
    });
    return { rows, nestedColumns: result.nestedColumns };
  }

  /** Whether to_json can be used (json extension bundled); pages are text only otherwise. */
  private jsonUsableResult: boolean | undefined;

  /**
   * Without the json extension, to_json makes DuckDB try to download it, which
   * never returns offline: only use it when the extension is bundled.
   */
  private async jsonUsable(): Promise<boolean> {
    if (this.jsonUsableResult === undefined) {
      this.jsonUsableResult = await this.engine.hasBundledExtension?.('json').catch(() => false) ?? false;
    }
    return this.jsonUsableResult;
  }

  /**
   * Compact the tables in memory once DuckDB holds COMPACT_FROM_BYTES or
   * more (after loading a file). A table loaded from a file is kept
   * uncompressed until a CHECKPOINT: the user's 117 MB Parquet file took
   * 971 MB (510 MB compacted, in 0.7 s), a 1M-row CSV 246 MB (74 MB).
   * Reading it is no slower. Without it, two such panels left so little of
   * DuckDB-WASM's ~3 GB that pages ran out of memory and had to be re-read.
   * Skipped while any table has deleted rows (compacting renumbers rowids),
   * and when an insert would then decompress more than MAX_REGROUP_BYTES
   * (a file of few, very large rows: one row group, the whole table).
   */
  async compactMemory(minBytes = COMPACT_FROM_BYTES): Promise<boolean> {
    if (!this.engine.compact) { return false; }
    const started = Date.now();
    const { before, after, reason } = await this.engine.compact(minBytes, {
      tableBytes: Object.fromEntries(LOADED_TABLE_BYTES),
      maxRegroupBytes: MAX_REGROUP_BYTES,
    });
    if (after !== undefined) {
      log(`compacted tables in memory: ${Math.round(before / 1e6)} → ${Math.round(after / 1e6)} MB in ${Date.now() - started} ms`);
    } else if (reason && reason !== 'small') {
      log(`tables in memory not compacted (${reason})`);
    }
    return after !== undefined;
  }

  /** Bytes the table took in memory when loaded (uncompressed); 0 if unknown. */
  loadedBytes(tableName: string): number {
    return LOADED_TABLE_BYTES.get(tableName) ?? 0;
  }

  private async memoryBytes(): Promise<number> {
    const result = await this.engine.query('SELECT sum(memory_usage_bytes) FROM duckdb_memory()');
    return Number(result.rows[0]?.[0] ?? 0) || 0;
  }

  /** Rows per page query of tables whose pages didn't fit in memory at once. */
  private readonly pageChunk = new Map<string, number>();

  /** Rows per page (block) of each table, see getPageSize. */
  private readonly pageSizes = new Map<string, number>();

  /**
   * Rows per page for a table: BLOCK_SIZE, unless its rows are slow to read.
   * Rows with large values (whole API payloads in Parquet structs: 160 KB of
   * text a cell) took ~1.7 ms each, so a 2,000-row page took 3-4 s before
   * anything showed — after opening, sorting, searching, a query. Such
   * tables get pages that take at most about PAGE_TARGET_MS (at least
   * MIN_PAGE_SIZE rows: more than a screen). Measured on a sample, once.
   */
  async getPageSize(tableName: string): Promise<number> {
    const known = this.pageSizes.get(tableName);
    if (known) { return known; }
    const meta = this.tables.get(tableName);
    // A few rows (e.g. a query's result) are one small page whatever they hold
    if (meta && meta.rowCount <= 2 * PAGE_SAMPLE_ROWS) { return BLOCK_SIZE; }
    const headers = meta ? meta.headers : await this.getHeaders(tableName);
    const types = meta ? meta.columnTypes : await this.getColumnTypes(tableName);
    const nested = headers.map((_, i) => i).filter(i => isNestedType(types[i]));
    const nestedColumns = nested.length > 0 && await this.jsonUsable() ? nested : [];
    const started = Date.now();
    // Read as a page is (see getDataPage)
    const select = SqlBuilder.selectAsText(headers, 't', CELL_TEXT_LIMIT, this.shownTextOf(meta));
    const sample = await this.readStored(tableName, meta, headers, select, nested.length > 0, nestedColumns, 0, PAGE_SAMPLE_ROWS);
    const size = pageSizeFor(Date.now() - started, sample.rows.length);
    this.pageSizes.set(tableName, size);
    this.pageSample = { tableName, ...sample };
    return size;
  }

  /**
   * The rows read to size a table's pages, for the first page read right
   * after (opening a file, a query's result): they were read twice, ~0.1 s
   * of a large Parquet file's opening.
   */
  private pageSample?: { tableName: string; rows: string[][]; nestedColumns: number[] };

  /** The first `limit` rows as stored: the sample's, then the rest read. */
  private async afterSample(
    sample: { rows: string[][]; nestedColumns: number[] }, limit: number,
    read: (offset: number, limit: number) => Promise<{ rows: string[][]; nestedColumns: number[] }>
  ): Promise<{ rows: string[][]; nestedColumns: number[] }> {
    if (sample.rows.length >= limit || sample.rows.length < PAGE_SAMPLE_ROWS) { // or the whole table
      return { rows: sample.rows.slice(0, limit), nestedColumns: sample.nestedColumns };
    }
    const rest = await read(sample.rows.length, limit - sample.rows.length);
    // The JSON of nested columns no longer readable since (no json extension): all of it read alike
    if (rest.nestedColumns.length !== sample.nestedColumns.length) { return read(0, limit); }
    return { rows: [...sample.rows, ...rest.rows], nestedColumns: rest.nestedColumns };
  }

  /**
   * Run a page query (`limit` rows), with the JSON of the nested columns
   * appended when there are any; without them if the json extension can't be
   * used. `build` gives the query for `count` rows from `from` in the page.
   *
   * Rows with very large values (whole API payloads) take GBs to read even
   * shortened: when a page runs DuckDB out of memory it is read in halves,
   * down to single rows, and the size that worked is used for the next pages.
   */
  private async queryPage(
    tableName: string, nestedColumns: number[], limit: number,
    build: (json: (headers: string[], qualifier: string) => string, from: number, count: number) => string
  ): Promise<{ rows: string[][]; nestedColumns: number[] }> {
    const rows: string[][] = [];
    let chunk = Math.min(limit, this.pageChunk.get(tableName) ?? limit);
    let columns = nestedColumns;
    for (let from = 0; from < limit;) {
      const count = Math.min(chunk, limit - from);
      let result: { rows: string[][]; nestedColumns: number[] };
      try {
        result = await this.queryPageRows(columns, json => build(json, from, count), this.keptJsonOf(this.tables.get(tableName)));
      } catch (err: unknown) {
        const first = err instanceof Error ? err.message.split('\n')[0] : '';
        if (!/out of memory/i.test(first) || count === 1) { throw err; }
        chunk = Math.max(1, Math.floor(count / 2));
        this.pageChunk.set(tableName, chunk);
        continue;
      }
      columns = result.nestedColumns;
      rows.push(...result.rows);
      if (result.rows.length < count) { break; } // end of the table
      from += count;
    }
    return { rows, nestedColumns: columns };
  }

  private async queryPageRows(
    nestedColumns: number[], build: (json: (headers: string[], qualifier: string) => string) => string,
    keptJson: (index: number) => string | undefined = () => undefined
  ): Promise<{ rows: string[][]; nestedColumns: number[] }> {
    const json = (columns: number[]) => (headers: string[], qualifier: string) =>
      columns.map(i => {
        const at = qualifier ? qualifier + '.' : '';
        // A CSV's column of JSON: each cell's own JSON, as written
        const kept = keptJson(i);
        if (kept) { return `, CASE WHEN length(${at}${this.q(kept)}) <= ${NESTED_JSON_LIMIT} THEN NULLIF(trim(${at}${this.q(kept)}), '') END`; }
        // Only small values: a large one is read on demand (getCellValue). Its
        // text length decides — to_json of a large value takes GBs (a page of
        // whole API payloads ran DuckDB out of memory), its text doesn't
        const column = `${at}${this.q(headers[i])}`;
        return `, CASE WHEN length(CAST(${column} AS VARCHAR)) <= ${NESTED_JSON_LIMIT} THEN CAST(to_json(${column}) AS VARCHAR) END`;
      }).join('');
    if (nestedColumns.length === 0) { return { rows: (await this.engine.query(build(json([])))).rows, nestedColumns }; }
    try {
      return { rows: (await this.engine.query(build(json(nestedColumns)))).rows, nestedColumns };
    } catch (err: unknown) {
      // Only "to_json doesn't exist" (no json extension); the message repeats the SQL, so only its first line counts
      const first = err instanceof Error ? err.message.split('\n')[0] : '';
      if (!/function[^\n]*to_json|to_json[^\n]*(function|extension)/i.test(first)) { throw err; }
      this.jsonUsableResult = false;
      return { rows: (await this.engine.query(build(json([])))).rows, nestedColumns: [] };
    }
  }

  /** Rows of a page query: [rid, ...cells, ...json of the nested columns]. */
  private splitPage(rows: string[][], columnCount: number, nestedColumns: number[]): Omit<DataPage, 'filteredCount'> {
    const page: Omit<DataPage, 'filteredCount'> = {
      rows: rows.map(row => row.slice(1, 1 + columnCount)),
      rowids: rows.map(row => parseInt(row[0], 10)),
    };
    if (nestedColumns.length > 0) {
      page.nested = {};
      nestedColumns.forEach((column, k) => { page.nested![column] = rows.map(row => row[1 + columnCount + k]); });
    }
    return page;
  }

  /**
   * Rows of the view at displayed positions [from, to). Stored positions are
   * 0..n-1 except for the gaps left by deletes, so a range filter on them
   * replaces ORDER BY + OFFSET, which had to sort the whole view for every
   * page (~100x slower deep down).
   */
  private viewRange(viewName: string, from: number, to: number): string {
    const gaps = viewName === this.viewTable ? this.viewGaps : [];
    const range = to > from
      ? `__pos >= ${this.storedPosition(gaps, from)} AND __pos < ${this.storedPosition(gaps, to - 1) + 1}`
      : 'false';
    return `(SELECT __pos, __rid, __key FROM ${this.q(viewName)} WHERE ${range}) v`;
  }

  /** Stored position of the row displayed at `position` (skipping the gaps). */
  private storedPosition(gaps: number[], position: number): number {
    let stored = position;
    for (const gap of gaps) {
      if (gap > stored) { break; }
      stored++;
    }
    return stored;
  }

  async getUniqueValues(tableName: string, columnIndex: number, filters: ColumnFilters = {}, searchTerm: string = '', afterValue?: string): Promise<string[]> {
    const meta = this.tables.get(tableName);
    const headers = meta ? meta.headers : await this.getHeaders(tableName);
    if (columnIndex < 0 || columnIndex >= headers.length) { return []; }

    const colName = this.q(headers[columnIndex]);

    // Build WHERE from active filters (excluding the column being queried)
    const otherFilters: ColumnFilters = {};
    for (const [idx, values] of Object.entries(filters)) {
      const colIdx = parseInt(idx, 10);
      if (colIdx !== columnIndex) { otherFilters[colIdx] = values; }
    }
    const baseWhere = SqlBuilder.buildWhere(otherFilters, searchTerm, headers, await this.whereTypes(tableName, otherFilters, searchTerm, headers), undefined, this.shownTextOf(meta));
    const notNull = `${colName} IS NOT NULL`;
    const conditions = [notNull];

    // The values as shown: a column showing the file's text ("31/12/2024") is
    // listed, ordered and paged by that text; others by value
    const kept = !!meta?.textColumns?.[columnIndex];
    const shown = kept ? this.shownTextOf(meta)!(columnIndex, '') : `CAST(${colName} AS VARCHAR)`;
    const order = kept ? shown : colName;
    // Cursor-based pagination: compare on native column type (DuckDB auto-casts the string)
    if (afterValue !== undefined) {
      const escaped = afterValue.replace(/'/g, "''");
      conditions.push(`${order} > '${escaped}'`);
    }

    const whereStr = baseWhere
      ? `${baseWhere} AND ${conditions.join(' AND ')}`
      : `WHERE ${conditions.join(' AND ')}`;

    return this.distinctPage(tableName, colName, kept ? shown : undefined, whereStr);
  }

  /**
   * A page of a column's distinct values (where `whereStr`), as text, in the
   * order they are paged by: the text kept from the file (`keptText`), or
   * the values. Distinct values, turned into text only for the page: a list
   * of structs of the user's Parquet file (387 MB of text) took 2 s to turn
   * every value into text first, now 0.4 s; plain columns twice as fast.
   */
  private async distinctPage(tableName: string, colName: string, keptText: string | undefined, whereStr: string): Promise<string[]> {
    // The empty string is not listed: one more value read, so that a full page
    // stays 100 values (the dropdown asks for more only after a full page; 99
    // made it stop, and the values after the 100th could not be chosen)
    const n = UNIQUE_VALUES_PAGE + 1;
    const table = this.q(tableName);
    const result = await this.engine.query(keptText
      ? `SELECT DISTINCT ${keptText} AS val FROM ${table} ${whereStr} ORDER BY ${keptText} LIMIT ${n}`
      : `SELECT CAST(${DISTINCT_VALUE} AS VARCHAR) FROM ` +
        `(SELECT DISTINCT ${colName} AS ${DISTINCT_VALUE} FROM ${table} ${whereStr} ORDER BY ${DISTINCT_VALUE} LIMIT ${n}) ` +
        `ORDER BY ${DISTINCT_VALUE}`);
    const values = result.rows.map(row => row[0]).filter(v => v !== '');
    // Two values may read the same (a list holding NULL or 'NULL'): listed once
    return [...new Set(values)].slice(0, UNIQUE_VALUES_PAGE);
  }

  /**
   * Search unique values in a column matching a search term. Used by filter
   * dropdown search: a page at a time like getUniqueValues (after `afterValue`).
   */
  async searchUniqueValues(
    tableName: string, columnIndex: number, valueTerm: string, filters: ColumnFilters = {}, searchTerm: string = '', afterValue?: string
  ): Promise<string[]> {
    const meta = this.tables.get(tableName);
    const headers = meta ? meta.headers : await this.getHeaders(tableName);
    if (columnIndex < 0 || columnIndex >= headers.length) { return []; }

    const colName = this.q(headers[columnIndex]);

    const otherFilters: ColumnFilters = {};
    for (const [idx, values] of Object.entries(filters)) {
      const colIdx = parseInt(idx, 10);
      if (colIdx !== columnIndex) { otherFilters[colIdx] = values; }
    }
    const baseWhere = SqlBuilder.buildWhere(otherFilters, searchTerm, headers, await this.whereTypes(tableName, otherFilters, searchTerm, headers), undefined, this.shownTextOf(meta));
    // A column whose text can't contain the term has no matching value
    const kept = !!meta?.textColumns?.[columnIndex];
    const [columnType] = kept ? ['VARCHAR'] : await this.currentTypes(tableName, [headers[columnIndex]]);
    if (!SqlBuilder.canContain(columnType, valueTerm)) { return []; }
    const shown = kept ? this.shownTextOf(meta)!(columnIndex, '') : `CAST(${colName} AS VARCHAR)`;
    const order = kept ? shown : colName;
    const notNull = `${colName} IS NOT NULL`;
    const conditions = [notNull, SqlBuilder.textContains(shown, valueTerm)];
    if (afterValue !== undefined) { conditions.push(`${order} > '${afterValue.replace(/'/g, "''")}'`); }
    const whereStr = baseWhere
      ? `${baseWhere} AND ${conditions.join(' AND ')}`
      : `WHERE ${conditions.join(' AND ')}`;

    return this.distinctPage(tableName, colName, kept ? shown : undefined, whereStr);
  }

  // ─── Column Profiling ──────────────────────────────────────────────────────

  async getColumnProfile(tableName: string, columnIndex: number): Promise<ColumnProfile> {
    const meta = this.tables.get(tableName);
    const headers = meta ? meta.headers : await this.getHeaders(tableName);
    const types = meta ? meta.columnTypes : await this.getColumnTypes(tableName);
    if (columnIndex < 0 || columnIndex >= headers.length) {
      throw new Error(`Invalid column index: ${columnIndex}`);
    }

    const colName = this.q(headers[columnIndex]);
    const quoted = this.q(tableName);
    const colType = types[columnIndex] || 'VARCHAR';
    const isNumeric = this.isNumericType(colType);
    const isDate = this.isDateType(colType);

    // Basic stats. Empty: NULL, or an empty string in a text column — only
    // text can be one (converting every value to text to tell took 5–10 s
    // for a list of structs of the user's Parquet file). Distinct nested
    // values are counted by their hash: 5x faster than comparing them.
    const present = colType === 'VARCHAR' ? `NULLIF(${colName}, '')` : colName;
    const distinct = isNestedType(colType) ? `CASE WHEN ${colName} IS NOT NULL THEN hash(${colName}) END` : present;
    const statsResult = await this.engine.query(
      `SELECT COUNT(*) as total, COUNT(${present}) as non_null, COUNT(DISTINCT ${distinct}) as unique_count FROM ${quoted}`
    );
    const totalRows = Number(statsResult.rows[0][0]);
    const nonNullCount = Number(statsResult.rows[0][1]);
    const uniqueCount = Number(statsResult.rows[0][2]);
    const nullPercent = totalRows > 0 ? ((totalRows - nonNullCount) / totalRows) * 100 : 0;

    const profile: ColumnProfile = {
      columnName: headers[columnIndex],
      columnType: colType,
      totalRows,
      nonNullCount,
      uniqueCount,
      nullPercent,
      chartType: isNumeric ? 'histogram' : isDate ? 'line' : 'bar',
    };

    // Numeric stats
    if (isNumeric) {
      const numResult = await this.engine.query(
        `SELECT CAST(MIN(${colName}) AS VARCHAR), CAST(MAX(${colName}) AS VARCHAR), ` +
        `CAST(AVG(${colName}) AS VARCHAR), CAST(MEDIAN(${colName}) AS VARCHAR), ` +
        `CAST(STDDEV(${colName}) AS VARCHAR) FROM ${quoted} WHERE ${colName} IS NOT NULL`
      );
      if (numResult.rows.length > 0) {
        profile.min = numResult.rows[0][0];
        profile.max = numResult.rows[0][1];
        profile.mean = numResult.rows[0][2];
        profile.median = numResult.rows[0][3];
        profile.stddev = numResult.rows[0][4];
      }
    }

    return profile;
  }

  /** A number (a list of numbers, INTEGER[], is not one: no sum or average of it). */
  private isNumericType(type: string): boolean {
    if (isNestedType(type)) { return false; }
    const numericTypes = ['BIGINT', 'DOUBLE', 'INTEGER', 'FLOAT', 'SMALLINT', 'TINYINT', 'DECIMAL', 'NUMERIC', 'REAL', 'HUGEINT', 'UBIGINT', 'UINTEGER', 'USMALLINT', 'UTINYINT'];
    return numericTypes.some(t => type.toUpperCase().startsWith(t));
  }

  private isDateType(type: string): boolean {
    if (isNestedType(type)) { return false; }
    const dateTypes = ['DATE', 'TIMESTAMP', 'TIMESTAMPTZ', 'TIMESTAMP WITH TIME ZONE'];
    return dateTypes.some(t => type.toUpperCase().startsWith(t));
  }

  // ─── Selection Stats ─────────────────────────────────────────────────────

  async getSelectionStats(
    tableName: string,
    columns: number[],
    startRow: number,
    endRow: number,
    filters: ColumnFilters,
    sort: SortState,
    searchTerm: string,
    stillWanted?: StillWanted
  ): Promise<SelectionStatsPayload> {
    const meta = this.tables.get(tableName);
    const headers = meta ? meta.headers : await this.getHeaders(tableName);
    const types = meta ? meta.columnTypes : await this.getColumnTypes(tableName);

    const rowCount = endRow - startRow + 1;
    const colCount = columns.length;
    const count = rowCount * colCount;

    // Find numeric columns in the selection
    const numericCols = columns.filter(c => c >= 0 && c < types.length && this.isNumericType(types[c]));

    if (numericCols.length === 0) {
      return { count, hasNumeric: false };
    }

    // Select exactly the rows displayed at positions startRow..endRow: the same
    // source the grid pages come from (materialized view, or the table in
    // position order on the fast path), so ties in the sort can't differ.
    const whereStr = SqlBuilder.buildWhere(filters, searchTerm, headers, await this.whereTypes(tableName, filters, searchTerm, headers), undefined, this.shownTextOf(meta));
    const orderClause = SqlBuilder.buildOrderBy(sort, headers);
    const n = endRow - startRow + 1;
    let source: string;
    if (!whereStr && !orderClause && meta?.inOrder !== false) {
      source = `(SELECT * FROM ${this.q(tableName)} ORDER BY ${this.positionExpr(meta)} LIMIT ${n} OFFSET ${startRow}) ranked`;
    } else {
      const view = await this.ensureView(tableName, whereStr, orderClause, stillWanted);
      if (!view) { return { count, hasNumeric: false }; } // superseded
      // Same position range as getDataPage
      source = `(SELECT t.* FROM ${this.viewRange(view.viewName, startRow, endRow + 1)} JOIN ${this.q(tableName)} t ON ${this.keyExpr(meta, 't.')} = v.__key) ranked`;
    }

    // Build aggregate expressions. As DOUBLE: DuckDB-WASM gives a DECIMAL's
    // digits without its scale (1.25 read as 125: sums 100 times too large)
    const aggParts: string[] = [];
    for (const col of numericCols) {
      const colQ = this.q(headers[col]);
      aggParts.push(`CAST(SUM(${colQ}) AS DOUBLE)`);
      aggParts.push(`CAST(MIN(${colQ}) AS DOUBLE)`);
      aggParts.push(`CAST(MAX(${colQ}) AS DOUBLE)`);
      aggParts.push(`COUNT(${colQ})`);
    }

    const sql = `SELECT ${aggParts.join(', ')} FROM ${source}`;

    const result = await this.engine.query(sql);
    if (result.rows.length === 0) {
      return { count, hasNumeric: true };
    }

    const row = result.rows[0];
    // Parse results: for each numeric column we have SUM, MIN, MAX, COUNT (4 values)
    let totalSum = 0;
    let totalMin = Infinity;
    let totalMax = -Infinity;
    let totalNonNull = 0;

    // A column with no value in the selection has NULL aggregates, read as '':
    // not a number (Number('') is 0: the minimum of 5..10 showed 0)
    const num = (v: string | undefined) => (v === undefined || v === '' ? NaN : Number(v));
    for (let i = 0; i < numericCols.length; i++) {
      const base = i * 4;
      const sum = num(row[base]);
      const min = num(row[base + 1]);
      const max = num(row[base + 2]);
      const cnt = num(row[base + 3]);

      if (!isNaN(sum)) { totalSum += sum; }
      if (!isNaN(min) && min < totalMin) { totalMin = min; }
      if (!isNaN(max) && max > totalMax) { totalMax = max; }
      if (!isNaN(cnt)) { totalNonNull += cnt; }
    }

    const avg = totalNonNull > 0 ? totalSum / totalNonNull : undefined;

    return {
      count,
      sum: isFinite(totalSum) ? totalSum : undefined,
      avg,
      min: isFinite(totalMin) ? totalMin : undefined,
      max: isFinite(totalMax) ? totalMax : undefined,
      hasNumeric: true,
    };
  }

  // ─── Mutations ───────────────────────────────────────────────────────────

  /** `value` null: NULL itself (a cell put back as it was), not an empty text. */
  async updateCell(tableName: string, rowid: number, columnIndex: number, value: string | null): Promise<void> {
    // A row edited may now match a search it didn't: the next one searches the whole table,
    // and a view kept for later may have it in the wrong place
    this.viewSearch = null;
    this.clearViewCache();
    const meta = this.tables.get(tableName);
    const headers = meta ? meta.headers : await this.getHeaders(tableName);
    if (columnIndex < 0 || columnIndex >= headers.length) { return; }

    const colName = this.q(headers[columnIndex]);
    const quoted = this.q(tableName);
    const types = meta ? meta.columnTypes : await this.getColumnTypes(tableName);
    const idCol = this.idColumn(meta);
    if (value === null) {
      await this.setCellNull(meta, quoted, colName, idCol, rowid, columnIndex, types[columnIndex]);
      return;
    }
    // A file of decimal commas: a number typed so (3,75 — 1.234,5) is that number, its text kept as typed
    const typedText = value;
    const local = meta?.layout?.decimalComma && /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|U\w*INT|FLOAT|DOUBLE|REAL|DECIMAL)/.test(types[columnIndex] ?? '')
      ? decimalCommaNumber(value) : undefined;
    if (local !== undefined) { value = local; }
    const escapedValue = value.replace(/'/g, "''");

    // A CSV's column of JSON: the value must be JSON; the column widens to its keys
    if (meta && this.isJsonColumn(meta, columnIndex)) {
      await this.updateJsonCell(meta, columnIndex, rowid, value);
      if (movesRowsOnUpdate(meta.columnTypes[columnIndex])) {
        // The row moved and changed rowid: read pages by position, rebuild the view
        meta.inOrder = false;
        this.invalidateView();
      }
      return;
    }

    // Lists, structs and maps keep their type (a Parquet file would lose its
    // structure): the value is read as DuckDB writes it or as JSON, or refused
    if (isNestedType(types[columnIndex])) {
      const where = meta?.format === 'json' ? 'add it in the tree' : meta?.format === 'parquet' ? 'a Parquet file keeps its columns\' types (Save As CSV to change them)' : undefined;
      await this.updateNestedCell(quoted, colName, idCol, rowid, value, types[columnIndex], headers[columnIndex], where);
      // A JSON file's object: its own JSON as typed (or as DuckDB now has it), see keepJsonValues
      const own = this.keptJsonOf(meta)(columnIndex);
      if (own) {
        let text = `CAST(to_json(${colName}) AS VARCHAR)`;
        try { JSON.parse(value); text = `'${value.trim().replace(/'/g, "''")}'`; } catch { /* DuckDB's form */ }
        if (value.trim() === '' || value.trim() === 'null') { text = 'NULL'; }
        await this.engine.query(`UPDATE ${quoted} SET ${this.q(own)} = ${text} WHERE ${idCol} = ${rowid}`);
      }
      if (movesRowsOnUpdate(types[columnIndex])) {
        // The row moved and changed rowid: read pages by position, rebuild the view
        if (meta) { meta.inOrder = false; }
        this.invalidateView();
      }
      return;
    }

    // Update the table, widening type if needed
    let typeWidened = false;
    const needsTypeChange = await this.isTypeIncompatible(escapedValue, types[columnIndex], value);
    // A Parquet file has a schema (other tools rely on it): its column types are kept
    if (needsTypeChange && meta?.format === 'parquet') {
      throw new Error(
        `"${value.length > 60 ? value.slice(0, 60) + '…' : value}" doesn't fit column "${headers[columnIndex]}" ` +
        `(${types[columnIndex]}) of this Parquet file, whose column types are kept. ` +
        'To change types, Save As CSV.'
      );
    }
    if (needsTypeChange) {
      await this.widenToText(meta, quoted, colName, columnIndex);
      typeWidened = true;
    }
    // An empty cell of a typed column is NULL ('' is no number or date: storing
    // it would widen the column to text and back, rewriting it twice)
    const typed = !typeWidened && types[columnIndex] !== undefined && types[columnIndex] !== 'VARCHAR';
    const sqlValue = value === '' && typed ? 'NULL' : `'${escapedValue}'`;
    // A CSV keeps the text typed where DuckDB would write it otherwise ("2.50", not 2.5)
    const keep = typed && value !== '' && meta?.format === 'csv' &&
      (typedText !== value || await this.writesDifferently(`'${escapedValue}'`, types[columnIndex]!));
    if (keep && meta) { await this.ensureKeptText(meta, quoted, columnIndex); }
    const kept = meta?.textColumns?.[columnIndex];
    const keptSet = kept && typed ? `, ${this.q(kept)} = ${keep ? `'${typedText.replace(/'/g, "''")}'` : 'NULL'}` : '';
    try {
      await this.engine.query(`UPDATE ${quoted} SET ${colName} = ${sqlValue}${keptSet} WHERE ${idCol} = ${rowid}`);
    } catch (err) {
      if (meta?.format === 'parquet') { throw err; } // never change a Parquet column's type
      await this.widenToText(meta, quoted, colName, columnIndex);
      await this.engine.query(`UPDATE ${quoted} SET ${colName} = '${escapedValue}' WHERE ${idCol} = ${rowid}`);
      typeWidened = true;
    }

    // Update meta.columnTypes locally (no query needed)
    if (meta) {
      if (typeWidened) {
        meta.columnTypes[columnIndex] = 'VARCHAR';
      }
      // Try to tighten back to original type
      const tightened = await this.tryTightenColumnType(tableName, columnIndex, value);
      if (tightened && meta.originalTypes[columnIndex]) {
        meta.columnTypes[columnIndex] = meta.originalTypes[columnIndex];
      }
    }

  }

  /** A cell made NULL: its value, and the texts kept for it (the file's, its JSON as written). */
  private async setCellNull(
    meta: TableMeta | undefined, table: string, col: string, idCol: string, rowid: number, columnIndex: number, type: string | undefined
  ): Promise<void> {
    if (meta && this.isJsonColumn(meta, columnIndex)) {
      await this.updateJsonCell(meta, columnIndex, rowid, '');
    } else {
      const texts = new Set([meta?.textColumns?.[columnIndex], this.keptJsonOf(meta)(columnIndex)].filter((name): name is string => !!name));
      const sets = [`${col} = NULL`, ...[...texts].map(name => `${this.q(name)} = NULL`)];
      await this.engine.query(`UPDATE ${table} SET ${sets.join(', ')} WHERE ${idCol} = ${rowid}`);
    }
    if (movesRowsOnUpdate(type)) {
      // The row moved and changed rowid: read pages by position, rebuild the view
      if (meta) { meta.inOrder = false; }
      this.invalidateView();
    }
  }

  /**
   * Set a nested cell: `value` as DuckDB writes such values ([1, 2],
   * {'name': 'Ann'}, {a=1} for a map) or as JSON ({"name": "Ann"}). A value that
   * is neither is refused: the column never turns into text.
   */
  /** `whereElse`: where a key the column hasn't got can be added instead. */
  private async updateNestedCell(
    table: string, col: string, idCol: string, rowid: number, value: string, type: string, name: string, whereElse?: string
  ): Promise<void> {
    if (value === '') {
      await this.engine.query(`UPDATE ${table} SET ${col} = NULL WHERE ${idCol} = ${rowid}`);
      return;
    }
    const literal = `'${value.replace(/'/g, "''")}'`;
    const json = await this.jsonUsable();
    // As DuckDB writes such values first: exact (a DECIMAL's digits, a BLOB's bytes), where JSON is not
    const readings = [`TRY_CAST(${literal} AS ${type})`];
    if (json) { readings.push(`TRY_CAST(TRY_CAST(${literal} AS JSON) AS ${type})`); }
    let typed: unknown;
    let isJson = false;
    try { typed = JSON.parse(value); isJson = json; } catch { /* DuckDB's form */ }
    let lossy: string[] | undefined;
    for (const reading of readings) {
      const fits = await this.engine.query(`SELECT ${reading} IS NOT NULL`).then(r => r.rows[0][0] === 'true', () => false);
      if (!fits) { continue; }
      if (isJson) {
        // DuckDB's own reading of JSON can leave parts of it NULL (a nested
        // object, a text with quotes in it): read as JSON then, or refused
        const stored = JSON.parse((await this.engine.query(`SELECT CAST(to_json(${reading}) AS VARCHAR)`)).rows[0][0]);
        const lost = lostValues(typed, stored);
        if (lost.length > 0) { lossy ??= lost; continue; }
        // Keys the column hasn't got are dropped: refused instead of lost
        await this.refuseLostKeys(value, reading, type, name, whereElse);
      }
      await this.engine.query(`UPDATE ${table} SET ${col} = ${reading} WHERE ${idCol} = ${rowid}`);
      return;
    }
    if (lossy) {
      const paths = lossy.slice(0, 5).map(path => `"${path}"`).join(', ') + (lossy.length > 5 ? '…' : '');
      throw new Error(`Column "${name}" (${type.length > 120 ? type.slice(0, 120) + '…' : type}) can't hold ${paths} of this value as written: ${lossy.length === 1 ? 'it' : 'they'} would be lost.`);
    }
    const kind = /\[\d*\]$/.test(type) ? 'list' : type.startsWith('MAP(') ? 'map' : type.startsWith('UNION(') ? 'union' : 'struct';
    const example = { list: '[1, 2, 3]', map: '{key=1}', union: 'a value of one of its types', struct: "{'name': 'Ann'}" }[kind];
    throw new Error(
      `"${value.length > 60 ? value.slice(0, 60) + '…' : value}" is not a ${kind} that fits column "${name}" (${type}). ` +
      `Write it like ${example}${json ? ', or as JSON' : ''}.`
    );
  }

  /** A value typed as JSON whose keys `reading` (into column `name` of `type`) would drop: refused, saying which. */
  private async refuseLostKeys(value: string, reading: string, type: string, name: string, whereElse?: string): Promise<void> {
    let typed: unknown;
    try { typed = JSON.parse(value); } catch { return; }
    const stored = (await this.engine.query(`SELECT CAST(to_json(${reading}) AS VARCHAR)`)).rows[0]?.[0];
    if (stored === undefined) { return; }
    const lost = lostKeys(typed, JSON.parse(stored));
    if (lost.length === 0) { return; }
    const keys = lost.slice(0, 5).map(key => `"${key}"`).join(', ') + (lost.length > 5 ? '…' : '');
    throw new Error(
      `Column "${name}" has no ${lost.length === 1 ? 'key' : 'keys'} ${keys} (its type is ${type.length > 120 ? type.slice(0, 120) + '…' : type}): ` +
      `${lost.length === 1 ? 'it' : 'they'} would be lost. ${whereElse ? `To add ${lost.length === 1 ? 'it' : 'them'}, ${whereElse}.` : ''}`.trimEnd()
    );
  }

  /**
   * The hidden column with the text of a CSV's column of JSON (by index):
   * its cells' JSON as written. DuckDB's own has every key of the column,
   * null where a cell has none: the inspector showed (and wrote back) keys
   * that weren't there, and a key removed still there.
   */
  /** A cell of this column keeps its JSON as written (a CSV's column of JSON, a JSON file's of objects). */
  keepsJsonText(meta: TableMeta, index: number): boolean {
    return this.keptJsonOf(meta)(index) !== undefined;
  }

  private keptJsonOf(meta: TableMeta | undefined): (index: number) => string | undefined {
    return index => {
      if (!meta) { return undefined; }
      // A CSV's column of JSON; a JSON file's column of objects (see keepJsonValues)
      const own = this.isJsonColumn(meta, index) || (meta.format === 'json' && isNestedType(meta.columnTypes[index]));
      return own ? meta.textColumns?.[index] : undefined;
    };
  }

  /** JSON of one nested cell, for display ('' for NULL); undefined if it can't be made. */
  async getCellJson(tableName: string, rowid: number, columnIndex: number): Promise<string | undefined> {
    const meta = this.tables.get(tableName);
    const headers = meta ? meta.headers : await this.getHeaders(tableName);
    if (columnIndex < 0 || columnIndex >= headers.length || !(await this.jsonUsable())) { return undefined; }
    const kept = this.keptJsonOf(meta)(columnIndex);
    const value = kept ? `NULLIF(trim(${this.q(kept)}), '')` : `CAST(to_json(${this.q(headers[columnIndex])}) AS VARCHAR)`;
    const r = await this.engine.query(
      `SELECT ${value} FROM ${this.q(tableName)} WHERE ${this.idColumn(meta)} = ${rowid}`
    );
    return r.rows[0]?.[0] ?? undefined;
  }

  /**
   * The whole value of a cell as the grid addresses it (the rowid it was
   * sent), for the inspector and for editing a cell the page shortened: its
   * text (null = SQL NULL) and, for nested values, its JSON.
   */
  async getCellValue(tableName: string, rowid: number, columnIndex: number): Promise<{ text: string | null; json?: string }> {
    const meta = this.tables.get(tableName);
    const headers = meta ? meta.headers : await this.getHeaders(tableName);
    if (columnIndex < 0 || columnIndex >= headers.length) { throw new Error(`Invalid column index: ${columnIndex}`); }
    const types = meta ? meta.columnTypes : await this.getColumnTypes(tableName);
    const col = this.q(headers[columnIndex]);
    const withJson = isNestedType(types[columnIndex]) && await this.jsonUsable();
    const kept = this.keptJsonOf(meta)(columnIndex);
    const jsonOf = kept ? `NULLIF(trim(${this.q(kept)}), '')` : `CAST(to_json(${col}) AS VARCHAR)`;
    const values = `${this.cellTextSql(meta, headers, columnIndex)}, ${col} IS NULL${withJson ? `, ${jsonOf}` : ''}`;
    const row = `${this.q(tableName)} WHERE ${this.ridExpr(meta)} = ${rowid}`;
    // A row picked by id stays tied to its block of 2048 rows: the JSON of a
    // nested value went through the whole block's (0.4–1 s for a cell of the
    // user's Parquet file). Converted from a copy of the row: 50 ms
    const r = await this.engine.query(withJson
      ? `WITH ${CELL_ROW} AS MATERIALIZED (SELECT * FROM ${row}) SELECT ${values} FROM ${CELL_ROW}`
      : `SELECT ${values} FROM ${row}`);
    if (r.rows.length === 0) { throw new Error('This row no longer exists.'); }
    const [text, isNull, json] = r.rows[0];
    return { text: isNull === 'true' ? null : text, ...(withJson ? { json } : {}) };
  }

  /**
   * Whole values of a block of cells as text to copy (the grid only holds
   * the start of long values): one cell → its text; several → a header line
   * (if asked) and one line per row, fields quoted like CSV. Rows in the
   * order given.
   */
  async getCopyText(tableName: string, rowids: number[], columns: number[], header: boolean, delimiter: string): Promise<string> {
    const meta = this.tables.get(tableName);
    const headers = meta ? meta.headers : await this.getHeaders(tableName);
    const cols = columns.filter(c => c >= 0 && c < headers.length);
    if (rowids.length === 0 || cols.length === 0) { return ''; }
    const rid = this.ridExpr(meta);
    const texts = cols.map(c => `coalesce(${this.cellTextSql(meta, headers, c)}, '')`);
    const picked = `FROM ${this.q(tableName)} WHERE ${SqlBuilder.idsIn(rid, rowids)}`;
    // Whole values: a few thousand rows of large ones can be gigabytes of text
    this.refuseLargeCopy(Number((await this.engine.query(
      `SELECT coalesce(sum(${texts.map(t => `length(${t})`).join(' + ')}), 0) ${picked}`
    )).rows[0][0]));
    const r = await this.engine.query(`SELECT ${rid}, ${texts.join(', ')} ${picked}`);
    const byId = new Map(r.rows.map(row => [Number(row[0]), row.slice(1)]));
    if (rowids.length === 1 && cols.length === 1) { return byId.get(rowids[0])?.[0] ?? ''; }
    const rows = rowids.map(id => byId.get(id)).filter((row): row is string[] => row !== undefined);
    return copiedLines(cols.map(c => headers[c]), rows, header, delimiter);
  }

  /** Most text (characters) a copy puts on the clipboard (tests lower it). */
  static copyTextLimit = 64 * 1024 * 1024;

  private refuseLargeCopy(chars: number): void {
    if (chars <= TableManager.copyTextLimit) { return; }
    throw new Error(
      `This selection is too large to copy (${Math.round(chars / 1024 / 1024)} MB of text). ` +
      'Select fewer rows or columns, or save the table as a file.'
    );
  }

  /**
   * As getCopyText, for the rows displayed at positions from..to (in that
   * order, under the view's sort, filters and search): a selection larger
   * than the rows the grid holds (a whole column of a large file).
   */
  async getRangeCopyText(
    tableName: string, from: number, to: number, columns: number[], header: boolean, delimiter: string,
    view: { filters: ColumnFilters; sort: SortState; searchTerm: string }
  ): Promise<string> {
    const meta = this.tables.get(tableName);
    const headers = meta ? meta.headers : await this.getHeaders(tableName);
    const cols = columns.filter(c => c >= 0 && c < headers.length);
    if (to < from || cols.length === 0) { return ''; }
    const texts = cols.map(c => `coalesce(${this.cellTextSql(meta, headers, c)}, '')`);
    // A selection can be the whole table: its text measured first, too much of it refused
    const size = await this.displayedRowsSql(tableName, meta, headers, from, to, view, `${texts.map(t => `length(${t})`).join(' + ')} AS n`);
    this.refuseLargeCopy(size ? Number((await this.engine.query(`SELECT coalesce(sum(n), 0) FROM (${size})`)).rows[0][0]) : 0);
    const sql = await this.displayedRowsSql(tableName, meta, headers, from, to, view, texts.join(', '));
    const rows = sql ? (await this.engine.query(sql)).rows.map(row => row.slice(1)) : [];
    if (from === to && cols.length === 1) { return rows[0]?.[0] ?? ''; }
    return copiedLines(cols.map(c => headers[c]), rows, header, delimiter);
  }

  /**
   * Where rows are among all the table's rows, in its own order (0: the
   * first), by id: a row of a JSON file's list is its item at that place.
   */
  /** The ids of the rows at places [from, to) of the table (in its order, as Save writes them). */
  async rowidsAt(tableName: string, from: number, to: number): Promise<number[]> {
    const meta = this.tables.get(tableName);
    if (!meta) { throw new Error(`Table "${tableName}" not found`); }
    if (to <= from) { return []; }
    const id = this.idColumn(meta);
    const order = meta.rowPosColumn ? `${this.q(meta.rowPosColumn)}, ${id}` : id;
    const result = await this.engine.query(
      `SELECT id FROM (SELECT ${id} AS id, row_number() OVER (ORDER BY ${order}) - 1 AS place FROM ${this.q(tableName)}) ` +
      `WHERE place >= ${from} AND place < ${to} ORDER BY place`
    );
    return result.rows.map(row => Number(row[0]));
  }

  async rowPlaces(tableName: string, rowids: number[]): Promise<Map<number, number>> {
    const meta = this.tables.get(tableName);
    if (!meta) { throw new Error(`Table "${tableName}" not found`); }
    if (rowids.length === 0) { return new Map(); }
    const id = this.idColumn(meta);
    const order = meta.rowPosColumn ? `${this.q(meta.rowPosColumn)}, ${id}` : id;
    const result = await this.engine.query(
      `SELECT id, place FROM (SELECT ${id} AS id, row_number() OVER (ORDER BY ${order}) - 1 AS place FROM ${this.q(tableName)}) WHERE ${SqlBuilder.idsIn('id', rowids)}`
    );
    return new Map(result.rows.map(row => [Number(row[0]), Number(row[1])]));
  }

  /**
   * A row's place among the rows with its values in `groupColumns` (the rows
   * of the same item, in a JSON file's "lists of every item"), and those values.
   */
  async rowPlaceInGroup(tableName: string, rowid: number, groupColumns: string[]): Promise<{ groups: string[]; place: number } | undefined> {
    const meta = this.tables.get(tableName);
    if (!meta) { throw new Error(`Table "${tableName}" not found`); }
    const id = this.idColumn(meta);
    const order = meta.rowPosColumn ? `${this.q(meta.rowPosColumn)}, ${id}` : id;
    const groups = groupColumns.map(c => this.q(c));
    const result = await this.engine.query(
      `SELECT ${groups.map((g, i) => `CAST(${g} AS VARCHAR) AS g${i}`).join(', ')}, place FROM (SELECT ${id} AS id, ${groups.join(', ')}, ` +
      `row_number() OVER (PARTITION BY ${groups.join(', ')} ORDER BY ${order}) - 1 AS place FROM ${this.q(tableName)}) WHERE id = ${Number(rowid)}`
    );
    const row = result.rows[0];
    return row ? { groups: row.slice(0, groups.length).map(String), place: Number(row[groups.length]) } : undefined;
  }

  /** Ids of the rows displayed at positions from..to, in that order (a selection larger than the rows the grid holds). */
  async displayedRowIds(
    tableName: string, from: number, to: number, view: { filters: ColumnFilters; sort: SortState; searchTerm: string }
  ): Promise<number[]> {
    if (to < from) { return []; }
    const meta = this.tables.get(tableName);
    const headers = meta ? meta.headers : await this.getHeaders(tableName);
    const sql = await this.displayedRowsSql(tableName, meta, headers, from, to, view, '');
    return sql ? (await this.engine.query(sql)).rows.map(row => Number(row[0])) : [];
  }

  /**
   * The rows displayed at positions from..to (inclusive), in that order —
   * those of the grid's pages: their id (__rid), then `select` (expressions
   * over the table's columns). Null when a newer view took over.
   */
  private async displayedRowsSql(
    tableName: string, meta: TableMeta | undefined, headers: string[], from: number, to: number,
    view: { filters: ColumnFilters; sort: SortState; searchTerm: string }, select: string
  ): Promise<string | null> {
    const types = await this.whereTypes(tableName, view.filters, view.searchTerm, headers);
    const whereStr = SqlBuilder.buildWhere(view.filters, view.searchTerm, headers, types, undefined, this.shownTextOf(meta));
    const orderClause = SqlBuilder.buildOrderBy(view.sort, headers);
    if (!whereStr && !orderClause && meta?.inOrder !== false) {
      return `SELECT ${this.ridExpr(meta)} AS __rid${select ? `, ${select}` : ''} FROM ${this.q(tableName)} ` +
        `ORDER BY ${this.positionExpr(meta)} LIMIT ${to - from + 1} OFFSET ${from}`;
    }
    const shown = await this.ensureView(tableName, whereStr, orderClause);
    if (!shown) { return null; }
    return `SELECT v.__rid${select ? `, ${select}` : ''} FROM ${this.viewRange(shown.viewName, from, to + 1)} ` +
      `JOIN ${this.q(tableName)} t ON ${this.keyExpr(meta, 't.')} = v.__key ORDER BY v.__pos`;
  }

  /** Current value of one cell, or undefined when the row doesn't exist (null = SQL NULL). */
  async getCellState(tableName: string, rowid: number, columnIndex: number): Promise<string | null | undefined> {
    const meta = this.tables.get(tableName);
    const headers = meta ? meta.headers : await this.getHeaders(tableName);
    if (columnIndex < 0 || columnIndex >= headers.length) { return undefined; }
    const col = this.q(headers[columnIndex]);
    const result = await this.engine.query(
      `SELECT CAST(${col} AS VARCHAR), ${col} IS NULL FROM ${this.q(tableName)} WHERE ${this.idColumn(meta)} = ${rowid}`
    );
    if (result.rows.length === 0) { return undefined; }
    return result.rows[0][1] === 'true' ? null : result.rows[0][0];
  }

  /** Text value of one cell (for undo), '' for NULL. */
  /** Every cell of a row: its text as the table shows it, and whether it is NULL (one query). */
  async rowCells(tableName: string, rowid: number): Promise<{ text: string; isNull: boolean }[]> {
    const meta = this.tables.get(tableName);
    const headers = meta ? meta.headers : await this.getHeaders(tableName);
    const parts = headers.map((header, i) => `${this.cellTextSql(meta, headers, i)}, ${this.q(header)} IS NULL`);
    const result = await this.engine.query(`SELECT ${parts.join(', ')} FROM ${this.q(tableName)} WHERE ${this.idColumn(meta)} = ${rowid}`);
    const row = result.rows[0] ?? [];
    return headers.map((_, i) => ({ text: row[2 * i] ?? '', isNull: row[2 * i + 1] === 'true' }));
  }

  async getCellText(tableName: string, rowid: number, columnIndex: number): Promise<string> {
    const meta = this.tables.get(tableName);
    const headers = meta ? meta.headers : await this.getHeaders(tableName);
    if (columnIndex < 0 || columnIndex >= headers.length) { return ''; }
    const result = await this.engine.query(
      `SELECT ${this.cellTextSql(meta, headers, columnIndex)} FROM ${this.q(tableName)} WHERE ${this.idColumn(meta)} = ${rowid}`
    );
    return result.rows[0]?.[0] ?? '';
  }

  /** Append an empty row at the end. */
  async addRow(tableName: string): Promise<RowSnapshot> {
    const meta = this.requireEditable(tableName);
    const maxResult = await this.engine.query(
      `SELECT COALESCE(MAX(${this.q(meta.rowPosColumn!)}), -1) FROM ${this.q(tableName)}`
    );
    const row: RowSnapshot = {
      id: meta.nextRowId!,
      pos: Number(maxResult.rows[0][0]) + 1,
      values: meta.headers.map(() => null),
    };
    await this.insertRows(meta, [row]);
    // Appended at the last position: the physical order still matches
    await this.appendRowToView(row.id, tableName);
    return row;
  }

  /** Insert an empty row right above or below the row `targetRowid`. */
  async addRowAt(tableName: string, targetRowid: number, position: 'above' | 'below'): Promise<RowSnapshot> {
    const meta = this.requireEditable(tableName);
    const row: RowSnapshot = {
      id: meta.nextRowId!,
      pos: await this.positionNear(meta, targetRowid, position),
      values: meta.headers.map(() => null),
    };
    await this.insertRows(meta, [row]);
    meta.inOrder = false;
    this.invalidateView();
    return row;
  }

  /**
   * Put rows back with their original id, position and values
   * (undo of a delete, redo of an insert).
   */
  async restoreRows(tableName: string, rows: RowSnapshot[]): Promise<void> {
    if (rows.length === 0) { return; }
    const meta = this.requireEditable(tableName);
    await this.insertRows(meta, rows);
    meta.inOrder = false;
    this.invalidateView();
  }

  /**
   * Keep rows (every column, with its type: id and position included) in a
   * temporary table, to put them back if their delete is undone. Kept as
   * text before: 1 s to put back 40 rows of the user's Parquet file (text →
   * nested values), and the whole text of every deleted row in memory.
   */
  async stashRows(tableName: string, rowids: number[]): Promise<RowStash> {
    const meta = this.requireEditable(tableName);
    const table = uniqueTempName('__stash_');
    await this.engine.query(
      `CREATE TEMP TABLE ${this.q(table)} AS SELECT * FROM ${this.q(tableName)} ` +
      `WHERE ${SqlBuilder.idsIn(this.q(meta.rowIdColumn!), rowids)}`
    );
    const count = Number((await this.engine.query(`SELECT count(*) FROM ${this.q(table)}`)).rows[0][0]);
    return { table, count };
  }

  /** Put back rows kept by stashRows, with their id, position and values (undo of a delete). */
  async restoreStash(tableName: string, stash: RowStash): Promise<void> {
    const meta = this.requireEditable(tableName);
    const stashed = new Set((await this.engine.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = '${stash.table.replace(/'/g, "''")}' AND ${OWN_CATALOGS}`
    )).rows.map(r => r[0]));
    // By name: a column whose type changed since takes the values as they convert;
    // the file's text kept for a cell comes back with it
    const targets: string[] = [];
    const values: string[] = [];
    meta.headers.forEach((h, i) => {
      const kept = this.keptTextColumn(i, meta);
      if (meta.columnTypes[i] === 'VARCHAR' && stashed.has(kept)) {
        targets.push(this.q(h));
        values.push(`coalesce(${this.q(kept)}, CAST(${this.q(h)} AS VARCHAR))`);
        return;
      }
      targets.push(this.q(h));
      values.push(this.q(h));
      if (meta.textColumns?.[i] && stashed.has(kept)) {
        targets.push(this.q(kept));
        values.push(this.q(kept));
      }
    });
    for (const internal of [meta.rowIdColumn!, meta.rowPosColumn!]) {
      targets.push(this.q(internal));
      values.push(this.q(internal));
    }
    await this.engine.query(`INSERT INTO ${this.q(tableName)} (${targets.join(', ')}) SELECT ${values.join(', ')} FROM ${this.q(stash.table)}`);
    meta.rowCount += stash.count;
    meta.inOrder = false;
    this.invalidateView();
  }

  /** The rows kept by stashRows are no longer needed. */
  async dropStash(stash: RowStash): Promise<void> {
    await this.engine.query(`DROP TABLE IF EXISTS ${this.q(stash.table)}`);
  }

  async deleteRows(tableName: string, rowids: number[]): Promise<void> {
    if (rowids.length === 0) { return; }
    this.clearViewCache(); // (the current view is kept in step below)
    const meta = this.tables.get(tableName);
    // DuckDB answers a DELETE with the number of rows deleted
    const deleted = await this.engine.query(
      `DELETE FROM ${this.q(tableName)} WHERE ${SqlBuilder.idsIn(this.idColumn(meta), rowids)}`
    );
    if (meta) { meta.rowCount -= Number(deleted.rows[0]?.[0] ?? 0); }

    if (this.viewTable && this.viewFingerprint) {
      const view = this.q(this.viewTable);
      const inView = SqlBuilder.idsIn('__rid', rowids);
      if (rowids.length + this.viewGaps.length > MAX_VIEW_GAPS) {
        // Too many gaps to keep: the positions are renumbered anyway, no need to read them
        const fromView = await this.engine.query(`DELETE FROM ${view} WHERE ${inView}`);
        this.viewTotalRows -= Number(fromView.rows[0]?.[0] ?? 0);
        await this.renumberView();
        return;
      }
      const fromView = await this.engine.query(`DELETE FROM ${view} WHERE ${inView} RETURNING __pos`);
      this.viewTotalRows -= fromView.rows.length;
      await this.addViewGaps(fromView.rows.map(r => Number(r[0])));
    }
  }

  /**
   * Record the positions of rows removed from the view (no query), or
   * renumber the positions in one pass once there are many gaps.
   */
  private async addViewGaps(removed: number[]): Promise<void> {
    if (removed.length === 0 || !this.viewTable) { return; }
    this.viewGaps = [...this.viewGaps, ...removed].sort((a, b) => a - b);
    if (this.viewGaps.length <= MAX_VIEW_GAPS) { return; }
    await this.renumberView();
  }

  /** Positions 0..n-1 again, in the same order (no gaps left). */
  private async renumberView(): Promise<void> {
    if (!this.viewTable) { return; }
    const view = this.q(this.viewTable);
    const compacted = uniqueTempName('__view_');
    await this.engine.query(
      `CREATE TEMP TABLE ${this.q(compacted)} AS SELECT (ROW_NUMBER() OVER (ORDER BY __pos) - 1) AS __pos, __rid, __key FROM ${view}`
    );
    await this.engine.query(`DROP TABLE IF EXISTS ${view}`);
    this.viewTable = compacted;
    this.viewGaps = [];
  }

  private requireEditable(tableName: string): TableMeta {
    const meta = this.tables.get(tableName);
    if (!meta?.rowIdColumn || !meta.rowPosColumn || meta.nextRowId === undefined) {
      throw new Error(`Table "${tableName}" cannot be edited`);
    }
    return meta;
  }

  private async insertRows(meta: TableMeta, rows: RowSnapshot[]): Promise<void> {
    this.clearViewCache();
    const cols = [...meta.headers, meta.rowIdColumn!, meta.rowPosColumn!].map(h => this.q(h)).join(', ');
    const literal = (v: string | null) => (v === null ? 'NULL' : `'${v.replace(/'/g, "''")}'`);
    const tuples = rows.map(r => `(${[...r.values.map(literal), String(r.id), String(r.pos)].join(', ')})`);
    await this.engine.query(`INSERT INTO ${this.q(meta.name)} (${cols}) VALUES ${tuples.join(', ')}`);
    meta.rowCount += rows.length;
    meta.nextRowId = Math.max(meta.nextRowId!, ...rows.map(r => r.id + 1));
  }

  /**
   * Position strictly between the target row and its neighbour (above/below).
   * When repeated inserts exhaust DOUBLE precision, positions are renumbered
   * (ids never change, so nothing else is affected).
   */
  private async positionNear(meta: TableMeta, targetRowid: number, position: 'above' | 'below'): Promise<number> {
    const t = this.q(meta.name);
    const pos = this.q(meta.rowPosColumn!);
    const id = this.q(meta.rowIdColumn!);
    for (let attempt = 0; attempt < 2; attempt++) {
      const target = await this.engine.query(`SELECT ${pos} FROM ${t} WHERE ${id} = ${targetRowid}`);
      if (target.rows.length === 0) { throw new Error('The row no longer exists'); }
      const p = Number(target.rows[0][0]);
      const neighbour = await this.engine.query(
        position === 'above'
          ? `SELECT MAX(${pos}) FROM ${t} WHERE ${pos} < ${p}`
          : `SELECT MIN(${pos}) FROM ${t} WHERE ${pos} > ${p}`
      );
      const raw = neighbour.rows[0][0];
      if (raw === '' || raw === null || raw === undefined) {
        return position === 'above' ? p - 1 : p + 1;
      }
      const other = Number(raw);
      const mid = (p + other) / 2;
      if (mid !== p && mid !== other) { return mid; }
      // No room left between the two rows: renumber positions 0..n-1 and retry
      await this.engine.query(
        `UPDATE ${t} SET ${pos} = s.rn FROM (SELECT ${id} AS sid, ROW_NUMBER() OVER (ORDER BY ${pos}, ${id}) - 1 AS rn FROM ${t}) s WHERE ${t}.${id} = s.sid`
      );
    }
    throw new Error('Could not find a position for the new row');
  }

  // ─── Materialized View ───────────────────────────────────────────────────

  invalidateView(): void {
    this.viewFingerprint = '';
    this.viewSearch = null;
    this.clearViewCache();
  }

  /**
   * The data changed (a cell, rows deleted or added): views kept for later
   * may no longer hold the right rows in the right order.
   */
  private clearViewCache(): void {
    this.viewCacheable = false;
    const dropped = this.viewCache;
    this.viewCache = [];
    for (const view of dropped) {
      this.engine.query(`DROP TABLE IF EXISTS ${this.q(view.name)}`).catch(() => { /* best effort */ });
    }
  }

  /**
   * The current view is being replaced: keep it for later if it is still
   * right (see viewCache), within VIEW_CACHE_SIZE views and
   * VIEW_CACHE_ROWS rows in all; otherwise drop it.
   */
  private async retireCurrentView(): Promise<void> {
    const name = this.viewTable;
    if (!name) { return; }
    if (this.viewFingerprint === '' || !this.viewCacheable) {
      await this.engine.query(`DROP TABLE IF EXISTS ${this.q(name)}`);
      return;
    }
    this.viewCache.push({
      name, fingerprint: this.viewFingerprint, totalRows: this.viewTotalRows, gaps: this.viewGaps, search: this.viewSearch,
    });
    const rows = () => this.viewCache.reduce((n, v) => n + v.totalRows + v.gaps.length, 0);
    while (this.viewCache.length > VIEW_CACHE_SIZE || (this.viewCache.length > 0 && rows() > VIEW_CACHE_ROWS)) {
      const oldest = this.viewCache.shift()!;
      await this.engine.query(`DROP TABLE IF EXISTS ${this.q(oldest.name)}`);
    }
  }

  /** A view kept for `fingerprint` becomes the current one again (the current one is kept instead). */
  private async reuseCachedView(fingerprint: string): Promise<{ viewName: string; totalRows: number } | null> {
    const index = this.viewCache.findIndex(v => v.fingerprint === fingerprint);
    if (index < 0) { return null; }
    const [cached] = this.viewCache.splice(index, 1);
    await this.retireCurrentView();
    this.viewTable = cached.name;
    this.viewFingerprint = cached.fingerprint;
    this.viewTotalRows = cached.totalRows;
    this.viewGaps = cached.gaps;
    this.viewSearch = cached.search;
    this.viewCacheable = true;
    return { viewName: cached.name, totalRows: cached.totalRows };
  }

  /** The view for this state, built if needed; null if no longer wanted when a build is needed. */
  private async ensureView(
    tableName: string, whereStr: string, orderClause: string, stillWanted?: StillWanted, search?: ViewSearch
  ): Promise<{ viewName: string; totalRows: number } | null> {
    const fingerprint = `${tableName}|${whereStr}|${orderClause}`;

    if (this.viewTable && this.viewFingerprint === fingerprint) {
      return { viewName: this.viewTable, totalRows: this.viewTotalRows };
    }

    // If a build is in progress, wait for it then check again
    if (this.viewBuildPromise) {
      await this.viewBuildPromise;
      if (this.viewTable && this.viewFingerprint === fingerprint) {
        return { viewName: this.viewTable, totalRows: this.viewTotalRows };
      }
    }

    // Checked right before building (no await in between)
    if (stillWanted && !stillWanted()) { return null; }
    this.viewBuildPromise = (async () =>
      await this.reuseCachedView(fingerprint) ?? (this.canNarrow(search)
        ? this.narrowView(tableName, search!, fingerprint)
        : this.buildView(tableName, whereStr, orderClause, fingerprint, search))
    )();
    try {
      return await this.viewBuildPromise;
    } finally {
      this.viewBuildPromise = null;
    }
  }

  /**
   * Whether `search` can look in the current view's rows only: they are the
   * result of a search for part of its term, with the same filters and sort,
   * and nothing was edited since. Every row containing the longer term
   * contains the shorter one (lower() works letter by letter), in columns
   * the shorter one searched too. Typing a word made each step search the
   * whole table again (400 ms on 1M rows); the previous result is usually
   * far smaller. Not when it holds most of the table: checking its rows
   * column by column is then slower than a search, which stops at the first
   * column with the term (14x on the user's 205-column Parquet file).
   */
  private canNarrow(search?: ViewSearch): boolean {
    const previous = this.viewSearch;
    const tableRows = search ? this.tables.get(search.table)?.rowCount : undefined;
    return !!search && !!previous && !!this.viewTable && this.viewFingerprint !== '' &&
      previous.table === search.table && previous.order === search.order && previous.filters === search.filters &&
      previous.term !== '' && search.term !== previous.term && search.term.includes(previous.term) &&
      search.columns.every(c => previous.columns.includes(c)) &&
      tableRows !== undefined && this.viewTotalRows * 2 <= tableRows;
  }

  /** The view for a longer search term, from the current view's rows (see canNarrow). */
  private async narrowView(
    tableName: string, search: ViewSearch, fingerprint: string
  ): Promise<{ viewName: string; totalRows: number }> {
    const previous = this.q(this.viewTable!);
    const viewName = uniqueTempName('__view_');
    // Only keys are joined: joining the table's rows to the view made DuckDB
    // copy every column of one side (the user's 205-column Parquet file ran
    // out of memory). The term is checked on the previous rows only (in a
    // CASE: not on the whole table first); their filters already hold.
    await this.engine.query(
      `CREATE TEMP TABLE ${this.q(viewName)} AS ` +
      `SELECT (ROW_NUMBER() OVER (ORDER BY v.__pos) - 1) AS __pos, v.__rid, v.__key FROM ${previous} v ` +
      `WHERE v.__key IN (SELECT ${this.keyExpr(this.tables.get(tableName), 't.')} FROM ${this.q(tableName)} t ` +
      `WHERE CASE WHEN ${this.keyExpr(this.tables.get(tableName), 't.')} IN (SELECT __key FROM ${previous}) THEN ${search.match} ELSE false END)`
    );
    await this.retireCurrentView(); // the shorter term's result: back to it with Backspace
    this.viewTable = viewName;
    this.viewFingerprint = fingerprint;
    this.viewGaps = [];
    this.viewSearch = search;
    this.viewCacheable = true;
    const countResult = await this.engine.query(`SELECT COUNT(*) FROM ${this.q(viewName)}`);
    this.viewTotalRows = Number(countResult.rows[0][0]);
    return { viewName, totalRows: this.viewTotalRows };
  }

  private async buildView(
    tableName: string, whereStr: string, orderClause: string, fingerprint: string, search?: ViewSearch
  ): Promise<{ viewName: string; totalRows: number }> {
    await this.retireCurrentView();

    const viewName = uniqueTempName('__view_');
    this.viewTable = viewName;
    this.viewFingerprint = fingerprint;
    this.viewGaps = [];
    this.viewSearch = search ?? null;
    this.viewCacheable = true;

    const meta = this.tables.get(tableName);

    // The view only maps positions to rows (__pos → __key = the table's
    // rowid, __rid = the id shown to the webview); values are read from the
    // table itself, so edits show up without touching the view, and a sort
    // or filter doesn't copy the whole table.
    // Positions come from an explicit ORDER BY inside the window: the user's
    // sort, then the logical row position as tie-breaker. This makes the order
    // deterministic (equal values keep the file order) and identical for every
    // query reading the view (pages, selection stats).
    const sortExpr = orderClause.replace(/^ORDER BY\s+/i, '');
    const windowOrder = [sortExpr, this.positionExpr(meta)].filter(Boolean).join(', ');
    await this.engine.query(
      `CREATE TEMP TABLE ${this.q(viewName)} AS ` +
      `SELECT (ROW_NUMBER() OVER (ORDER BY ${windowOrder}) - 1) as __pos, ${this.ridExpr(meta)} as __rid, ${this.keyExpr(meta)} as __key ` +
      `FROM ${this.q(tableName)} ${whereStr}`
    );

    const countResult = await this.engine.query(`SELECT COUNT(*) FROM ${this.q(viewName)}`);
    const totalRows = Number(countResult.rows[0][0]);
    this.viewTotalRows = totalRows;
    return { viewName, totalRows };
  }

  /** Append a new row to the end of the view (for addRow). */
  private async appendRowToView(newRowid: number, tableName: string): Promise<void> {
    if (!this.viewTable || !this.viewFingerprint) { return; }

    const meta = this.tables.get(tableName);
    const viewQ = this.q(this.viewTable);
    await this.engine.query(
      // After the last stored position (gaps included)
      `INSERT INTO ${viewQ} SELECT ${this.viewTotalRows + this.viewGaps.length} as __pos, ${newRowid} as __rid, rowid as __key FROM ${this.q(tableName)} WHERE ${this.idColumn(meta)} = ${newRowid}`
    );
    this.viewTotalRows++;
  }

  // ─── Type Helpers ────────────────────────────────────────────────────────

  /**
   * SQL condition: the text `expr` can be stored as `type` without changing
   * its value. TRY_CAST alone rounds ('3.5' AS BIGINT is 4, '3.555' AS
   * DECIMAL(18,2) is 3.56, 9007199254740993 AS DOUBLE is ...992): for
   * numbers, the number stored must equal the number written. If that can't
   * be decided, it doesn't fit (the column becomes text, nothing is lost).
   */
  private fitsTypeSql(expr: string, type: string): string {
    const cast = `TRY_CAST(${expr} AS ${type})`;
    const exact = `TRY_CAST(${expr} AS DECIMAL(38,12))`;
    if (/^(U?(TINY|SMALL|BIG|HUGE)?INT(EGER)?|DECIMAL\(\d+,\d+\))$/.test(type)) {
      return `coalesce(TRY(${cast} IS NOT NULL AND ${exact} = ${cast}), false)`;
    }
    if (type === 'DOUBLE' || type === 'FLOAT') {
      // The value shown for the stored number (its shortest text) must be the
      // number written; values beyond DECIMAL(38,12) (1e300, inf) are kept as is
      return `coalesce(TRY(${cast} IS NOT NULL AND (${exact} IS NULL OR ${exact} = TRY_CAST(CAST(${cast} AS VARCHAR) AS DECIMAL(38,12)))), false)`;
    }
    return `(${cast} IS NOT NULL)`;
  }

  private async isTypeIncompatible(escapedValue: string, currentType: string, rawValue: string): Promise<boolean> {
    if (!currentType || currentType === 'VARCHAR') { return false; }
    if (rawValue === '') { return false; }
    try {
      const check = await this.engine.query(
        `SELECT ${this.fitsTypeSql(`'${escapedValue}'`, currentType)} as ok`
      );
      return check.rows[0][0] !== 'true';
    } catch {
      return true;
    }
  }

  /**
   * Try to tighten a VARCHAR column back to its original type.
   * Only runs if:
   * - The column is currently VARCHAR
   * - It was originally a different type (was widened during editing)
   * - The new value is compatible with the original type (there's a chance to tighten)
   */
  /** Whether DuckDB writes `literal`, stored as `type`, as other text ("2.50" → 2.5). */
  private async writesDifferently(literal: string, type: string): Promise<boolean> {
    try {
      const r = await this.engine.query(`SELECT CAST(CAST(${literal} AS ${type}) AS VARCHAR) IS DISTINCT FROM ${literal}`);
      return r.rows[0]?.[0] === 'true';
    } catch {
      return false;
    }
  }

  /** The hidden column keeping the file's text of column `index`, added if needed. */
  private async ensureKeptText(meta: TableMeta, quoted: string, index: number): Promise<void> {
    if (meta.textColumns?.[index]) { return; }
    const kept = this.keptTextColumn(index, meta);
    await this.engine.query(`ALTER TABLE ${quoted} ADD COLUMN IF NOT EXISTS ${this.q(kept)} VARCHAR`);
    meta.textColumns = { ...meta.textColumns, [index]: kept };
  }

  /**
   * A column becomes text (a value typed that isn't of its type): its cells
   * become the text shown — the file's own where it was kept, which then
   * needs no hidden column.
   */
  private async widenToText(meta: TableMeta | undefined, quoted: string, colName: string, index: number): Promise<void> {
    await this.engine.query(`ALTER TABLE ${quoted} ALTER COLUMN ${colName} TYPE VARCHAR`);
    const kept = meta?.textColumns?.[index];
    if (!meta || !kept) { return; }
    await this.engine.query(`UPDATE ${quoted} SET ${colName} = ${this.q(kept)} WHERE ${this.q(kept)} IS NOT NULL`);
    await this.engine.query(`ALTER TABLE ${quoted} DROP COLUMN ${this.q(kept)}`);
    const rest = { ...meta.textColumns };
    delete rest[index];
    meta.textColumns = Object.keys(rest).length > 0 ? rest : undefined;
  }

  /**
   * A cell as it is, to put it back exactly (undo of an edit): its value in
   * DuckDB's form and, where kept, the file's text. Re-typing the text shown
   * ("31/12/2024") would not even fit a DATE column again.
   */
  async cellSnapshot(tableName: string, rowid: number, columnIndex: number): Promise<CellSnapshot> {
    const meta = this.tables.get(tableName);
    const headers = meta ? meta.headers : await this.getHeaders(tableName);
    const col = this.q(headers[columnIndex]);
    const kept = meta?.textColumns?.[columnIndex];
    const r = await this.engine.query(
      `SELECT CAST(${col} AS VARCHAR), ${col} IS NULL${kept ? `, ${this.q(kept)}` : ''} FROM ${this.q(tableName)} WHERE ${this.idColumn(meta)} = ${rowid}`
    );
    const row = r.rows[0];
    if (!row) { return { text: null, kept: null }; }
    return { text: row[1] === 'true' ? null : row[0], kept: kept && row[2] ? row[2] : null };
  }

  /** Put a cell back as cellSnapshot found it. */
  async restoreCell(tableName: string, rowid: number, columnIndex: number, snapshot: CellSnapshot): Promise<void> {
    const meta = this.tables.get(tableName);
    // A column of JSON: put back by its text (the value's own form is not JSON)
    if (meta && this.isJsonColumn(meta, columnIndex)) {
      await this.updateCell(tableName, rowid, columnIndex, snapshot.kept ?? '');
      return;
    }
    // NULL as NULL (an empty text is another value, in a Parquet or JSON file)
    await this.updateCell(tableName, rowid, columnIndex, snapshot.text);
    if (snapshot.kept === null || !meta) { return; }
    const quoted = this.q(tableName);
    const id = this.idColumn(meta);
    const text = `'${snapshot.kept.replace(/'/g, "''")}'`;
    if (meta.columnTypes[columnIndex] === 'VARCHAR') {
      await this.engine.query(`UPDATE ${quoted} SET ${this.q(meta.headers[columnIndex])} = ${text} WHERE ${id} = ${rowid}`);
      return;
    }
    await this.ensureKeptText(meta, quoted, columnIndex);
    await this.engine.query(`UPDATE ${quoted} SET ${this.q(meta.textColumns![columnIndex])} = ${text} WHERE ${id} = ${rowid}`);
  }

  private async tryTightenColumnType(tableName: string, columnIndex: number, newValue: string): Promise<boolean> {
    const meta = this.tables.get(tableName);
    if (!meta) { return false; }

    const currentType = meta.columnTypes[columnIndex];
    if (currentType !== 'VARCHAR') { return false; }

    const originalType = meta.originalTypes[columnIndex];
    if (!originalType || originalType === 'VARCHAR') { return false; }

    // Only try if the new value is compatible with the original type
    if (newValue !== '') {
      const escaped = newValue.replace(/'/g, "''");
      try {
        const check = await this.engine.query(
          `SELECT ${this.fitsTypeSql(`'${escaped}'`, originalType)} as ok`
        );
        if (check.rows[0][0] !== 'true') { return false; }
      } catch { return false; }
    }

    // The new value is compatible — check if ALL values can go back to original type
    const colName = this.q(meta.headers[columnIndex]);
    const quoted = this.q(tableName);
    try {
      const check = await this.engine.query(
        `SELECT bool_and(${this.fitsTypeSql(colName, originalType)}) IS NOT FALSE as ok FROM ${quoted} WHERE ${colName} IS NOT NULL AND ${colName} != ''`
      );
      if (check.rows[0][0] === 'true') {
        // Convert empty strings to NULL before tightening (ALTER fails on '')
        await this.engine.query(`UPDATE ${quoted} SET ${colName} = NULL WHERE ${colName} = ''`);
        // The text DuckDB would write otherwise ("1.50") is kept, as when the file was read
        let keptAdded = false;
        if (meta.format === 'csv') {
          const differs = `${colName} IS NOT NULL AND CAST(TRY_CAST(${colName} AS ${originalType}) AS VARCHAR) IS DISTINCT FROM ${colName}`;
          const count = await this.engine.query(`SELECT count(*) FROM ${quoted} WHERE ${differs}`);
          if (Number(count.rows[0][0]) > 0) {
            keptAdded = !meta.textColumns?.[columnIndex];
            await this.ensureKeptText(meta, quoted, columnIndex);
            await this.engine.query(`UPDATE ${quoted} SET ${this.q(meta.textColumns![columnIndex])} = ${colName} WHERE ${differs}`);
          }
        }
        try {
          await this.engine.query(`ALTER TABLE ${quoted} ALTER COLUMN ${colName} TYPE ${originalType}`);
        } catch (err) {
          // (e.g. a value of another type left in a deleted row: DuckDB converts those too)
          // Still text: the column itself holds its text, nothing kept beside it
          // (kept, it showed over the cell's value: "yes" where "maybe" was typed)
          if (keptAdded) { await this.dropKeptText(meta, quoted, columnIndex); }
          throw err;
        }
        return true;
      }
    } catch { /* can't tighten */ }
    return false;
  }

  /** The column no longer keeps the file's text beside it. */
  private async dropKeptText(meta: TableMeta, quoted: string, index: number): Promise<void> {
    const kept = meta.textColumns?.[index];
    if (!kept) { return; }
    await this.engine.query(`ALTER TABLE ${quoted} DROP COLUMN IF EXISTS ${this.q(kept)}`);
    const rest = { ...meta.textColumns };
    delete rest[index];
    meta.textColumns = Object.keys(rest).length > 0 ? rest : undefined;
  }

  // ─── SQL Helpers ─────────────────────────────────────────────────────────

  /** Quote a SQL identifier. */
  private q(name: string): string {
    return SqlBuilder.quote(name);
  }

  /** SQL-friendly table name derived from a file name (before de-duplication). */
  static baseTableName(uri: vscode.Uri): string {
    const fileName = basename(uri.fsPath, extname(uri.fsPath));
    let name = fileName.toLowerCase().replace(/[^a-z0-9_]/g, '_');
    if (/^\d/.test(name)) { name = '_' + name; }
    return name;
  }

  /** Drop the materialized view if it was built for `tableName`. */
  private dropViewFor(tableName: string): void {
    this.clearViewCache();
    if (!this.viewTable || !this.viewFingerprint.startsWith(`${tableName}|`)) { return; }
    const view = this.viewTable;
    this.viewTable = null;
    this.viewFingerprint = '';
    this.viewSearch = null;
    this.viewTotalRows = 0;
    this.viewGaps = [];
    this.engine.query(`DROP TABLE IF EXISTS ${this.q(view)}`).catch(() => { /* best effort */ });
  }

  /**
   * Fast delimiter detection by reading the first 8KB of the file.
   * Counts occurrences of common delimiters in the first line and picks the most frequent.
   */
  private async detectDelimiterFast(filePath: string): Promise<string> {
    try {
      const fh = await open(filePath, 'r');
      const buf = Buffer.alloc(8192);
      const { bytesRead } = await fh.read(buf, 0, 8192, 0);
      await fh.close();

      const sample = buf.toString('utf8', 0, bytesRead);
      const firstLine = sample.split('\n')[0] || '';

      // Count delimiter candidates in the first line
      const counts: Record<string, number> = { ',': 0, ';': 0, '\t': 0, '|': 0 };
      for (const ch of firstLine) {
        if (ch in counts) { counts[ch]++; }
      }

      // Pick the delimiter with the highest count (must appear at least once)
      let best = ',';
      let bestCount = 0;
      for (const [delim, count] of Object.entries(counts)) {
        if (count > bestCount) { best = delim; bestCount = count; }
      }
      return best;
    } catch {
      return ','; // fallback
    }
  }

  private delimiterInfo(char: string): { name: string; char: string } {
    switch (char) {
      case ',': return { name: 'Comma', char: ',' };
      case ';': return { name: 'Semicolon', char: ';' };
      case '\t': return { name: 'Tab', char: '\t' };
      case '|': return { name: 'Pipe', char: '|' };
      default: return { name: 'Comma', char: char || ',' };
    }
  }

  /**
   * Fallback only (normally paths with these characters are read through an
   * alias, see shared/safeSourcePath.ts).
   * Escape glob-special characters so DuckDB treats the path as a literal file path.
   * Braces are NOT escaped: DuckDB-WASM rejects `\{` (invalid range) while it
   * reads `{x}` literally. Known limitation: names with `{a,b}` or an unmatched
   * `{` are still expanded/rejected by DuckDB.
   */
  private escapeGlobChars(path: string): string {
    return path.replace(/([*?[\]()])/g, '\\$1');
  }
}

/** Rows read to measure how slow a table's rows are (see getPageSize). */
const PAGE_SAMPLE_ROWS = 50;
/**
 * About how long a page should take at most: the first one shows only once
 * read (after opening, sorting, filtering, searching, a query).
 */
const PAGE_TARGET_MS = 150;
/** Part of a sample's time that is the query's, not its rows'. */
const PAGE_OVERHEAD_MS = 10;
/** Fewest rows per page: more than a screen. */
const MIN_PAGE_SIZE = 50;

/**
 * Rows per page from the time a sample took: the most rows read in about
 * PAGE_TARGET_MS. Rows just under 1 ms each used to count as fast, their
 * pages of BLOCK_SIZE rows taking ~2 s; pages also aimed at 250 ms.
 */
/** Rows as copied: a header line (if asked), one line per row; fields quoted like CSV (a line break alone, \r, too: pasted, it split the row). */
function copiedLines(names: string[], rows: string[][], header: boolean, delimiter: string): string {
  const quote = (v: string) => quoteCsvField(v, delimiter);
  const lines = header ? [names.map(quote).join(delimiter)] : [];
  for (const row of rows) { lines.push(row.map(quote).join(delimiter)); }
  return lines.join('\n');
}

export function pageSizeFor(sampleMs: number, sampleRows: number): number {
  if (sampleRows < PAGE_SAMPLE_ROWS) { return BLOCK_SIZE; }
  const rowMs = Math.max(0, sampleMs - PAGE_OVERHEAD_MS) / sampleRows;
  const sizes = [BLOCK_SIZE, 1000, 500, 200, 100];
  return sizes.find(size => size * rowMs <= PAGE_TARGET_MS) ?? MIN_PAGE_SIZE;
}

/** DuckDB memory from which loaded tables are compacted (see compactMemory). */
export const COMPACT_FROM_BYTES = 512 * 1024 * 1024;

/**
 * Most an insert into a compacted table may decompress (its last row group,
 * see compactMemory). A 1M-row CSV: ~6 MB; the user's Parquet file of 2,399
 * very large rows: the whole table, 1.4 GB.
 */
export const MAX_REGROUP_BYTES = 64 * 1024 * 1024;

/**
 * Bytes each file table took in memory when loaded (uncompressed), by name —
 * shared by all panels, since compacting acts on every table at once.
 */
const LOADED_TABLE_BYTES = new Map<string, number>();

/** At most this many runs of consecutive rowids, a page is read by ranges (see getPage). */
const PAGE_RANGES_MAX = 32;

/** The copy of a page's rows its text is read from, and the columns added to it (see getDataPage). */
const PAGE_ROWS = '"__duckcsv_page"';
/** The row of a cell whose whole value is read (see getCellValue). */
const CELL_ROW = '"__duckcsv_cell"';
/** A column's values in a page of its distinct values (see distinctPage). */
const DISTINCT_VALUE = '"__duckcsv_value"';
const PAGE_RID = '"__duckcsv_page_rid"';
const PAGE_POS = '"__duckcsv_page_pos"';

/** How many runs of consecutive numbers `ids` make. */
function runsOf(ids: number[]): number {
  const sorted = [...ids].sort((a, b) => a - b);
  let runs = 0;
  for (let i = 0; i < sorted.length; i++) {
    if (i === 0 || sorted[i] !== sorted[i - 1] + 1) { runs++; }
  }
  return runs;
}

/**
 * The keys of `typed` (a value typed as JSON) not in `stored` (the same
 * value as its column kept it): dropped, as paths (client.vip, rows[0].x).
 * Keys are matched ignoring case, as DuckDB matches them.
 */
/**
 * Where a value typed as JSON has a value that `stored` (the same read into
 * a column's type, as JSON) has not: NULL there, or an item missing. Keys
 * missing are lostKeys'.
 */
export function lostValues(typed: unknown, stored: unknown, path = ''): string[] {
  if (typed === null || typed === undefined) { return []; }
  if (stored === null || stored === undefined) { return [path || '$']; }
  if (Array.isArray(typed)) {
    if (!Array.isArray(stored)) { return []; }
    return typed.flatMap((item, i) => (i < stored.length ? lostValues(item, stored[i], `${path}[${i}]`) : [`${path}[${i}]`]));
  }
  if (typeof typed !== 'object' || typeof stored !== 'object' || Array.isArray(stored)) { return []; }
  const kept = new Map(Object.keys(stored).map(key => [key.toLowerCase(), key]));
  return Object.entries(typed as Record<string, unknown>).flatMap(([key, value]) => {
    const match = kept.get(key.toLowerCase());
    return match === undefined ? [] : lostValues(value, (stored as Record<string, unknown>)[match], path ? `${path}.${key}` : key);
  });
}

export function lostKeys(typed: unknown, stored: unknown, path = ''): string[] {
  if (Array.isArray(typed)) {
    if (!Array.isArray(stored)) { return []; }
    return typed.flatMap((item, i) => i < stored.length ? lostKeys(item, stored[i], `${path}[${i}]`) : []);
  }
  if (!typed || typeof typed !== 'object') { return []; }
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) { return []; }
  const kept = new Map(Object.keys(stored).map(key => [key.toLowerCase(), key]));
  return Object.entries(typed as Record<string, unknown>).flatMap(([key, value]) => {
    const at = path ? `${path}.${key}` : key;
    const match = kept.get(key.toLowerCase());
    return match === undefined ? [at] : lostKeys(value, (stored as Record<string, unknown>)[match], at);
  });
}
