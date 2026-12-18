/**
 * Opening the inspector for a nested cell of the grid (double-click / Enter).
 */

import { state, isColumnEditable } from '../core/state.js';
import { sendMessage } from '../core/messaging.js';
import { on } from '../core/event-bus.js';
import { getDataWindow } from '../data/data-page.js';
import { parseNested } from './nested-format.js';
import { openInspector, openTextInspector } from './inspector.js';
import { expandFieldsSql, isListType, querySource, shownQuery, structFields, unnestSql } from '../query/nested-queries.js';

/**
 * Whether a grid cell opens in the inspector rather than the inline editor:
 * a nested value, or a long one the page carried only the start of.
 */
export function isNestedCell(td) {
  return !!td && (td.classList.contains('nested-cell') || td.dataset.truncated === '1');
}

/** Requests for whole values, answered by the extension ('cellValue'). */
const pendingValues = new Map();
// Other columns shown meanwhile (a query run or cleared): an answer would open
// under another column's name, and Edit would write to the wrong cell
on('data:pageApplied', ({ columnsChanged } = {}) => { if (columnsChanged) { pendingValues.clear(); } });

/**
 * Open the inspector for `td`. `canEdit`: the panel allows edits (the
 * preview; not the workspace). The whole value comes from the extension
 * when the page didn't carry it (a long value, a large nested one).
 * Returns false if the cell doesn't open in the inspector.
 */
export function inspectCell(td, { canEdit }) {
  if (!isNestedCell(td)) { return false; }
  const rowIndex = parseInt(td.closest('tr')?.dataset.rowIndex ?? '', 10);
  const columnIndex = parseInt(td.dataset.columnIndex, 10);
  const rowid = parseInt(td.dataset.rowid, 10);
  const open = (value) => showValue({ rowIndex, columnIndex, rowid, canEdit, ...value });
  // A JSON file's table: its value as the file has it (the page's has every key of its column)
  const parsed = td.dataset.truncated || state.nestedOnDemand ? undefined : parseNested(getDataWindow()?.getNested?.(rowIndex, columnIndex));
  if (parsed) {
    open({ json: JSON.stringify(parsed.value) });
  } else {
    pendingValues.set(`${rowid}:${columnIndex}`, open);
    sendMessage({ type: 'cellValue', rowid, columnIndex });
  }
  return true;
}

/** The extension sent a whole value: open the inspector that asked for it. */
export function onCellValue(data) {
  const key = `${data.rowid}:${data.columnIndex}`;
  const open = pendingValues.get(key);
  pendingValues.delete(key);
  if (open) { open({ json: data.json, text: data.text }); }
}

function showValue({ rowIndex, columnIndex, rowid, canEdit, json, text }) {
  const editable = canEdit && isColumnEditable(columnIndex);
  const onSave = editable ? (value) => sendMessage({ type: 'editCell', rowid, columnIndex, value }) : null;
  const title = `${state.headers[columnIndex]} · row ${rowIndex + 1}`;
  const type = state.columnTypes[columnIndex] || '';
  const parsed = parseNested(json);
  if (parsed) {
    openInspector({ title, type, value: parsed.value, onSave });
  } else {
    openTextInspector({ title, type, text: text ?? '', onSave });
  }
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
