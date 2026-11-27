/**
 * Opening the inspector for a nested cell of the grid (double-click / Enter).
 */

import { state, isColumnEditable } from '../core/state.js';
import { sendMessage } from '../core/messaging.js';
import { getDataWindow } from '../data/data-page.js';
import { parseNested } from './nested-format.js';
import { openInspector } from './inspector.js';
import { expandFieldsSql, isListType, querySource, shownQuery, structFields, unnestSql } from '../query/nested-queries.js';

/** Whether a grid cell shows a nested value (see renderer.fillCell). */
export function isNestedCell(td) {
  return !!td && td.classList.contains('nested-cell');
}

/**
 * Open the inspector for `td`. `canEdit`: the panel allows edits (the
 * preview; not the workspace). Returns false if the cell has no nested value.
 */
export function inspectCell(td, { canEdit }) {
  const rowIndex = parseInt(td.closest('tr')?.dataset.rowIndex ?? '', 10);
  const columnIndex = parseInt(td.dataset.columnIndex, 10);
  const rowid = parseInt(td.dataset.rowid, 10);
  const parsed = parseNested(getDataWindow()?.getNested?.(rowIndex, columnIndex));
  if (!parsed) { return false; }
  const editable = canEdit && isColumnEditable(columnIndex);
  openInspector({
    title: `${state.headers[columnIndex]} · row ${rowIndex + 1}`,
    type: state.columnTypes[columnIndex] || '',
    value: parsed.value,
    onSave: editable ? (json) => sendMessage({ type: 'editCell', rowid, columnIndex, value: json }) : null,
  });
  return true;
}

/**
 * Context menu entries for a nested cell: see the whole value, and open the
 * column up (struct → one column per field, list → one row per element).
 */
export function nestedCellMenuItems(td, { canEdit }) {
  if (!isNestedCell(td)) { return []; }
  const columnIndex = parseInt(td.dataset.columnIndex, 10);
  const name = state.headers[columnIndex];
  const type = state.columnTypes[columnIndex];
  const source = querySource(state.tableName || state.fileName, shownQuery());
  const items = [{ label: 'Inspect value', action: () => inspectCell(td, { canEdit }) }];
  const fields = structFields(type);
  if (fields.length > 0) {
    items.push({
      label: `Show the fields of ${name} as columns`,
      action: () => runInline(expandFieldsSql(source, state.headers, columnIndex, fields)),
    });
  }
  if (isListType(type)) {
    items.push({
      label: `One row per element of ${name}`,
      title: 'Rows whose list is empty or NULL are left out',
      action: () => runInline(unnestSql(source, state.headers, columnIndex)),
    });
  }
  return items;
}

/** Put `sql` in the query bar and run it, like the Run button. */
function runInline(sql) {
  const input = document.getElementById('queryInput');
  const run = document.getElementById('queryRunBtn');
  if (!input || !run) { return; }
  input.value = sql;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  run.click();
}
