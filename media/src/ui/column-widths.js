/**
 * Column widths: the ones the user set by dragging, or the grid fixed once
 * laid out (so rows coming in can't change them).
 *
 * Kept by column name, not position: widening the only column of a query's
 * result ("select accounts from …") and clearing the query left the file's
 * first column, something else entirely, that wide; adding or removing a
 * column moved widths onto the wrong columns. A table's columns and query
 * results have their own widths (a result is another table, and clearing the
 * query gives the table its widths back).
 */

import { state } from '../core/state.js';

/** Widths of the columns shown now: the table's, or query results'. */
function current() {
  const scope = state.widthScope || '';
  if (!state.columnWidths[scope]) { state.columnWidths[scope] = {}; }
  return state.columnWidths[scope];
}

/** Width of column `index` as shown now ('' if not fixed yet). */
export function columnWidth(index) {
  return current()[state.headers[index]] || '';
}

export function setColumnWidth(index, width) {
  const name = state.headers[index];
  if (name !== undefined) { current()[name] = width; }
}

/** Whether every column shown has its width fixed. */
export function allWidthsFixed() {
  return state.headers.every((_, i) => columnWidth(i) !== '');
}

/** Apply column `index`'s width to a header or body cell (none: the cell's own). */
export function applyColumnWidth(el, index) {
  const width = columnWidth(index);
  el.style.width = width;
  el.style.minWidth = width;
  el.style.maxWidth = width;
}
