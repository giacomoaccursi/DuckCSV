/**
 * Centralized application state.
 */

export const COLUMN_COLORS = [
  'rgba(66, 135, 245, 0.10)',
  'rgba(72, 199, 142, 0.10)',
  'rgba(245, 166, 35, 0.10)',
  'rgba(155, 89, 182, 0.10)',
  'rgba(231, 76, 60, 0.10)',
  'rgba(26, 188, 156, 0.10)',
  'rgba(241, 196, 15, 0.08)',
  'rgba(232, 67, 147, 0.10)',
];

export const SQL_KEYWORDS = [
  'SELECT', 'FROM', 'WHERE', 'ORDER BY', 'GROUP BY', 'HAVING',
  'LIMIT', 'OFFSET', 'AND', 'OR', 'NOT', 'IN', 'BETWEEN',
  'LIKE', 'IS NULL', 'IS NOT NULL', 'AS', 'DISTINCT',
  'ASC', 'DESC', 'COUNT', 'SUM', 'AVG', 'MIN', 'MAX',
  'JOIN', 'LEFT JOIN', 'INNER JOIN', 'ON', 'UNION',
];

export const state = {
  headers: [],        // current displayed headers (may change with query results)
  originalHeaders: [], // always the file's original headers (for autocomplete)
  columnTypes: [],    // column data types from DuckDB
  totalRows: 0,
  filteredRows: 0,
  delimiter: '',
  fileName: '',
  fileSize: 0,
  sort: { columnIndex: -1, direction: 'none' },
  filters: {},
  searchTerm: '',
  isDirty: false,
  /** Nested values are asked for when inspected (a JSON file's table: the page's are DuckDB's). */
  nestedOnDemand: false,
  columnValues: null,
  colorColumnsEnabled: false,
  // Column widths by scope (widthScope), then column name: see ui/column-widths.js
  columnWidths: {},
  // Whose widths are shown: a table's ('table:<name>'), or query results' ('query')
  widthScope: '',
  // Inline query results: per column, whether its cells can be edited.
  // null = table mode (every column editable).
  editableColumns: null,
};

/** Whether cells of column `colIndex` can be edited in the current view. */
export function isColumnEditable(colIndex) {
  return !state.editableColumns || state.editableColumns[colIndex] === true;
}

export const READONLY_CELL_TITLE = "Query result: this column can't be edited (computed, ambiguous, or not a column of this file). Clear the query to edit the table.";
