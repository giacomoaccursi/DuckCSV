/**
 * Context menu builder — returns menu items based on current state.
 * Replaces the 3-branch if/else in main.js with a single function.
 */

import { sendMessage } from '../core/messaging.js';
import { getSelection, getSelectionMode } from './selection.js';
import { getDataWindow } from '../data/data-page.js';
import { state } from '../core/state.js';
import { nestedCellMenuItems } from './nested-cells.js';

/** The grid shows rows in the file order (no sort, filter or search). */
export function isFileOrder() {
  const sorted = state.sort && state.sort.direction && state.sort.direction !== 'none';
  const filtered = Object.values(state.filters || {}).some(values => Array.isArray(values) && values.length > 0);
  return !sorted && !filtered && !state.searchTerm;
}

/**
 * Build context menu items for a right-click event.
 * @param {MouseEvent} e
 * @returns {{ items: Array, target: Element|null } | null} — null means don't show menu
 */
export function buildContextMenuItems(e) {
  const isReadonly = !!document.body.dataset.readonly;
  const isQueryActive = !!document.body.dataset.queryActive;
  // A JSON file's table: a row (or cell) found in the tree
  const json = !!document.getElementById('jsonTree') && !isQueryActive;
  const showInTree = (rowid, columnIndex) => ({ label: 'Show in Tree', title: 'Open the tree at this item of the file', action: () => sendMessage({ type: 'jsonShowRow', rowid, columnIndex }) });

  // A column's header: insert, rename, move, delete it
  const th = e.target.closest('th.sortable-header');
  if (th) {
    const columnIndex = parseInt(th.dataset.columnIndex, 10);
    if (isNaN(columnIndex)) { return null; }
    const why = isReadonly ? 'This table is read-only'
      : isQueryActive ? "Clear the query to change the table's columns"
      : document.getElementById('jsonTree') ? "A JSON file's columns are its keys: change them in the tree" : undefined;
    const last = (state.headers || []).length - 1;
    const column = (action, label, disabled = false) => ({
      label, disabled: !!why || disabled, title: why, action: () => sendMessage({ type: 'columnAction', action, columnIndex }),
    });
    // A CSV's column of JSON: to look at in the JSON viewer
    const json = !isQueryActive && (state.jsonColumns || []).includes((state.headers || [])[columnIndex])
      ? [{ label: 'Open column as JSON', title: 'Its cells as one JSON list, in the JSON viewer (to look at)', action: () => sendMessage({ type: 'openColumnAsJson', columnIndex }) }]
      : [];
    return {
      items: [
        ...json,
        column('insertLeft', 'Insert column left'),
        column('insertRight', 'Insert column right'),
        column('rename', 'Rename column…'),
        column('moveLeft', 'Move column left', columnIndex === 0),
        column('moveRight', 'Move column right', columnIndex >= last),
        column('delete', 'Delete column', last === 0),
      ],
    };
  }

  // Case 1: right-click on a row number
  const rowNum = e.target.closest('td.row-number');
  if (rowNum) {
    const tr = rowNum.closest('tr');
    const rowid = parseInt(tr.dataset.rowid, 10);
    if (isNaN(rowid)) { return null; }

    if (isReadonly || isQueryActive) {
      const cell = tr.querySelector('td.editable-cell');
      return cell ? { items: [copyCellItem(cell)] } : null;
    }

    // Inserting at a position only makes sense in the file order
    const positional = isFileOrder();
    const insertHint = positional ? undefined : 'Clear the sort, filters and search to insert a row here';
    const items = [
      { label: 'Insert row above', disabled: !positional, title: insertHint, action: () => sendMessage({ type: 'addRowAt', rowid, position: 'above' }) },
      { label: 'Insert row below', disabled: !positional, title: insertHint, action: () => sendMessage({ type: 'addRowAt', rowid, position: 'below' }) },
    ];

    const sel = getSelection();
    if (sel && getSelectionMode() === 'row') {
      const minRow = Math.min(sel.startRow, sel.endRow);
      const maxRow = Math.max(sel.startRow, sel.endRow);
      const dw = getDataWindow();
      // Rows not loaded here among those selected (the grid holds at most 20
      // blocks): the extension deletes the rows displayed, all of them — only
      // those loaded were offered and deleted
      let loaded = true;
      for (let r = minRow; r <= maxRow && loaded; r++) { loaded = !dw || dw.isLoaded(r); }
      const rowids = [];
      for (let r = minRow; r <= maxRow && loaded; r++) {
        const rid = dw ? dw.getRowid(r) : -1;
        if (rid >= 0) { rowids.push(rid); }
      }
      if (!loaded) {
        const count = maxRow - minRow + 1;
        items.push({ label: `Delete ${count} rows`, action: () => sendMessage({ type: 'deleteRows', startRow: minRow, endRow: maxRow }) });
      } else if (rowids.length > 1) {
        items.push({ label: `Delete ${rowids.length} rows`, action: () => sendMessage({ type: 'deleteRows', rowids }) });
      } else {
        items.push({ label: 'Delete row', action: () => sendMessage({ type: 'deleteRow', rowid }) });
      }
    } else {
      items.push({ label: 'Delete row', action: () => sendMessage({ type: 'deleteRow', rowid }) });
    }

    if (json) { items.push(showInTree(rowid)); }
    return { items };
  }

  // Case 2: right-click on a data cell
  const cell = e.target.closest('td.editable-cell');
  if (!cell) { return null; }

  // A list / struct / map: inspect it, open it up into columns or rows
  const nested = nestedCellMenuItems(cell, { canEdit: !isReadonly });

  if (isReadonly || isQueryActive) {
    return {
      items: [copyCellItem(cell), ...nested],
    };
  }

  const rowid = parseInt(cell.dataset.rowid, 10);
  return {
    items: [
      copyCellItem(cell),
      ...nested,
      ...(json ? [showInTree(rowid, parseInt(cell.dataset.columnIndex, 10))] : []),
      { label: 'Delete row', action: () => sendMessage({ type: 'deleteRow', rowid }) },
    ],
  };
}

/** The workspace's menu on a data cell: copy it, and its nested value's items (no editing). */
export function buildWorkspaceContextMenuItems(e) {
  const cell = e.target.closest('td.editable-cell');
  if (!cell) { return null; }
  return { items: [copyCellItem(cell), ...nestedCellMenuItems(cell, { canEdit: false })] };
}

/** "Copy cell": a shortened value (the page carried only its start) is copied whole by the extension. */
function copyCellItem(cell) {
  const action = cell.dataset.truncated === '1'
    ? () => sendMessage({ type: 'copyCells', rowids: [parseInt(cell.dataset.rowid, 10)], columns: [parseInt(cell.dataset.columnIndex, 10)], header: false, delimiter: ',' })
    : () => sendMessage({ type: 'copyToClipboard', text: cell.dataset.fullText || cell.textContent });
  return { label: 'Copy cell', action };
}
