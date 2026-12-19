/**
 * Shared type definitions for DuckCSV extension.
 */

import type { JsonNode, JsonPath, JsonMatch, JsonList } from '../json/JsonDocument';

// ─── Sort & Filter ───────────────────────────────────────────────────────────

export type SortDirection = 'asc' | 'desc' | 'none';

export interface SortState {
  columnIndex: number;
  direction: SortDirection;
}

/** Map of columnIndex → selected values */
export type ColumnFilters = Record<number, string[]>;

// ─── Table Info (Workspace) ──────────────────────────────────────────────────

export interface TableInfo {
  name: string;
  headers: string[];
  rowCount: number;
  /** Set when `rowCount` is not the exact number: about that many, or not known. */
  rows?: 'estimated' | 'unknown';
  filePath: string;
}

// ─── Column Profile ──────────────────────────────────────────────────────────

export type ChartType = 'histogram' | 'bar' | 'line';

export interface ColumnProfile {
  columnName: string;
  columnType: string;
  totalRows: number;
  nonNullCount: number;
  uniqueCount: number;
  nullPercent: number;
  min?: string;
  max?: string;
  mean?: string;
  median?: string;
  stddev?: string;
  chartType: ChartType;
}

// ─── Webview Payloads ────────────────────────────────────────────────────────

/**
 * Values of nested columns (lists, structs, maps) as JSON, per column index,
 * aligned with the rows: for display only (the rows keep DuckDB's text).
 */
export type NestedValues = Record<number, string[]>;

export interface DataPagePayload {
  /** What the table is of, when not the whole file (a JSON file's list: its path, `orders.json[*].lines`). */
  sourceName?: string;
  /** Its columns of JSON as tables of their own (`orders_payload`), to name in SQL. */
  jsonTables?: { column: string; table: string }[];
  headers: string[];
  columnTypes: string[];
  rows: string[][];
  rowids: number[];
  nested?: NestedValues;
  totalRows: number;
  filteredRows: number;
  delimiter: string;
  fileName: string;
  fileSize: number;
  sort: SortState;
  filters: ColumnFilters;
  searchTerm: string;
  isDirty: boolean;
  isQueryResult?: boolean;
  /** Nested values are read when inspected (a JSON file's: the page's are DuckDB's, see CsvPreviewPanel) */
  nestedOnDemand?: boolean;
  /** Inline query results: per column, whether its cells can be edited (undefined = table mode). */
  editableColumns?: boolean[];
  tableName?: string;
  /** Rows per block when not BLOCK_SIZE (tables with slow rows: smaller blocks). */
  pageSize?: number;
}

export interface ColumnValuesPayload {
  columnIndex: number;
  values: string[];
  totalCount: number;
  isAppend?: boolean;
  /** The search these values match (a search's answer), absent for the column's values. */
  term?: string;
}

export interface QueryResultPayload {
  headers: string[];
  rows: string[][];
  rowCount: number;
  totalCount: number;
  executionTimeMs: number;
  sql: string;
  error?: string;
}

export interface CellEditConfirmPayload {
  rowid: number;
  columnIndex: number;
  /** The cell's text as stored (a nested value typed as JSON comes back in DuckDB's text). */
  value: string;
  columnTypes?: string[];
  /** Nested cells: the new value's JSON, for display. */
  nested?: string;
}

export interface RowMutationPayload {
  totalRows: number;
  filteredRows: number;
  /** The filters and search the rows are counted with (adding a row at the end clears them) */
  filters: ColumnFilters;
  searchTerm: string;
}

export interface SelectionStatsPayload {
  count: number;
  sum?: number;
  avg?: number;
  min?: number;
  max?: number;
  hasNumeric: boolean;
}

// ─── Messages: Extension → Webview ──────────────────────────────────────────

export type ExtensionMessage =
  | { type: 'dataPage'; data: DataPagePayload }
  | { type: 'pageData'; requestId: number; offset: number; rows: string[][]; rowids: number[]; nested?: NestedValues }
  | { type: 'columnValues'; data: ColumnValuesPayload }
  | { type: 'cellEditConfirm'; data: CellEditConfirmPayload }
  | { type: 'cellEditRejected'; data: { rowid: number; columnIndex: number; value: string } }
  | { type: 'rowMutation'; data: RowMutationPayload }
  | { type: 'queryResult'; data: QueryResultPayload }
  | { type: 'error'; message: string }
  | { type: 'queryError'; message: string }
  | { type: 'loading'; loading: boolean; message?: string }
  | { type: 'saving'; saving: boolean }
  | { type: 'saved'; fileName: string }
  /** Save As from a file's editor: a copy was written, the tab stays on its file */
  | { type: 'savedCopy'; fileName: string }
  | { type: 'saveFailed'; message: string }
  /** Whether the file has changes not saved; `comparable`: they can be shown next to the file on disk (Changes) */
  | { type: 'dirty'; dirty: boolean; comparable: boolean }
  | { type: 'tableList'; tables: TableInfo[]; activeTable: string }
  | { type: 'queryHistory'; history: string[] }
  | { type: 'fileInfo'; data: FileInfo }
  | { type: 'cellValue'; data: { rowid: number; columnIndex: number; text: string | null; json?: string } }
  | { type: 'selectionStatsResult'; data: SelectionStatsPayload }
  // A JSON file's tree (see JsonPreview)
  // `tableLater`: the table of `table` is read when the Table view is asked for (a file opens in the tree)
  | { type: 'jsonView'; root: JsonNode; fileName: string; fileSize?: number; table: JsonPath | null; tableLists?: JsonPath[]; flat?: boolean; view?: 'tree' | 'table'; reset: boolean; tableLater?: boolean }
  | { type: 'jsonChildren'; requestId: number; from: number; count: number; nodes: JsonNode[] }
  | { type: 'jsonRead'; requestId: number; results: ({ count: number; nodes: JsonNode[] } | { error: string })[] }
  | { type: 'jsonRevealed'; requestId: number; path: JsonPath; levels: { from: number; count: number; nodes: JsonNode[] }[] }
  | { type: 'jsonSearchResult'; requestId: number; matches: JsonMatch[]; more: boolean }
  | { type: 'jsonFailed'; requestId?: number; message: string }
  // A change made in the tree (or undone): the list or object to read again, what to select
  | { type: 'jsonEdited'; requestId?: number; refresh: JsonPath; reset: boolean; drop?: string | number; select: JsonPath; root?: JsonNode; replaced: boolean; tableKept: boolean }
  | { type: 'jsonValueText'; requestId: number; text: string }
  | { type: 'jsonLists'; requestId: number; lists: JsonList[] }
  // A row (or cell) of the table, to show in the tree
  | { type: 'jsonRevealPath'; path: JsonPath };

// ─── Messages: Webview → Extension ──────────────────────────────────────────

/** What the file info panel shows: sections of label / value rows. */
export interface FileInfo {
  title: string;
  sections: { title: string; rows: [string, string][] }[];
}

export type WebviewMessage =
  | { type: 'ready' }
  | { type: 'sort'; columnIndex: number; direction: SortDirection }
  | { type: 'search'; term: string }
  | { type: 'getColumnValues'; columnIndex: number; afterValue?: string }
  | { type: 'searchColumnValues'; columnIndex: number; term: string; afterValue?: string }
  | { type: 'setFilters'; filters: ColumnFilters }
  | { type: 'editCell'; rowid: number; columnIndex: number; value: string }
  | { type: 'addRow' }
  | { type: 'addRowAt'; rowid: number; position: 'above' | 'below' }
  | { type: 'deleteRow'; rowid: number }
  // The rows given (rowids), or the rows displayed at positions startRow..endRow (a selection larger than the grid holds)
  | { type: 'deleteRows'; rowids?: number[]; startRow?: number; endRow?: number }
  | { type: 'executeQuery'; sql: string; mode: 'inline' | 'side' }
  | { type: 'exportQueryResult'; headers: string[]; rows: string[][] }
  | { type: 'cancelQuery' }
  | { type: 'clearQuery' }
  | { type: 'copyToClipboard'; text: string }
  | { type: 'openWorkspace' }
  | { type: 'save' }
  | { type: 'saveAs' }
  /** The changes not saved, next to the file on disk */
  | { type: 'showChanges' }
  /** Discard every change not saved (after asking): the file read again from disk */
  | { type: 'discardChanges' }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'addTable'; filePath: string }
  | { type: 'removeTable'; tableName: string }
  | { type: 'switchTable'; tableName: string }
  | { type: 'fetchPage'; requestId: number; offset: number; limit: number }
  | { type: 'saveHistory'; history: string[] }
  | { type: 'fileInfo' }
  | { type: 'profileColumn'; columnIndex: number }
  | { type: 'selectionStats'; columns: number[]; startRow: number; endRow: number }
  | { type: 'cellValue'; rowid: number; columnIndex: number }
  // The rows given (rowids), or the rows displayed at positions startRow..endRow (a selection larger than the grid holds)
  | { type: 'copyCells'; rowids?: number[]; startRow?: number; endRow?: number; columns: number[]; header: boolean; delimiter: string }
  // A JSON file's tree: its items, a path opened, a search (an empty query stops one), a value copied, a list as the table
  | { type: 'jsonChildren'; requestId: number; path: JsonPath; from: number; limit: number; cells?: boolean }
  /** Several jsonChildren at once (a column opened in every row, Expand): one answer. */
  | { type: 'jsonRead'; requestId: number; reads: { path: JsonPath; from: number; limit: number; cells?: boolean }[] }
  | { type: 'jsonReveal'; requestId: number; path: JsonPath }
  | { type: 'jsonSearch'; requestId: number; query: string }
  | { type: 'jsonCopyValue'; path: JsonPath }
  | { type: 'jsonShowTable'; path: JsonPath; flat?: boolean }
  | {
    type: 'jsonEdit'; requestId: number;
    /** The last three: a key in every object of the list at `path` (the grid's columns). */
    op: 'set' | 'rename' | 'remove' | 'insert' | 'duplicate' | 'addKeyToItems' | 'removeKeyFromItems' | 'renameKeyInItems';
    path: JsonPath; value?: string; key?: string; index?: number; newKey?: string;
  }
  | { type: 'jsonValueText'; requestId: number; path: JsonPath }
  | { type: 'jsonLists'; requestId: number }
  | { type: 'jsonShowRow'; rowid: number; columnIndex?: number }
  // Cells pasted from the top-left one at its displayed row and column; `fill`: one value over the selection (rows × columns)
  | { type: 'pasteCells'; startRow: number; startCol: number; rows: string[][]; fill?: { rows: number; cols: number } }
  | { type: 'openColumnAsJson'; columnIndex: number }
  | { type: 'columnAction'; action: 'insertLeft' | 'insertRight' | 'rename' | 'delete' | 'moveLeft' | 'moveRight'; columnIndex: number };
