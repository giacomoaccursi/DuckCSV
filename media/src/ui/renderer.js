/**
 * Table rendering: header and body rows.
 * Uses virtual scrolling — only visible rows + buffer are in the DOM.
 */

import { dom } from '../core/dom.js';
import { state, COLUMN_COLORS, isColumnEditable, READONLY_CELL_TITLE } from '../core/state.js';
import { escapeHtml, escapeRegex } from '../core/utils.js';
import { createVirtualScroller } from './virtual-scroll.js';
import { isInSelection } from './selection.js';
import { getDataWindow } from '../data/data-page.js';
import { formatCompact, isNestedType, parseNested, shortType } from './nested-format.js';
import { CELL_TEXT_LIMIT } from '../core/constants.js';
import { allWidthsFixed, applyColumnWidth, columnWidth, setColumnWidth } from './column-widths.js';

let scroller = null;

export function getScroller() { return scroller; }

export function getColumnColor(colIndex) {
  if (!state.colorColumnsEnabled) { return ''; }
  return COLUMN_COLORS[colIndex % COLUMN_COLORS.length];
}

export function renderHeader() {
  if (!dom.tableHeader) { return; }

  dom.tableHeader.innerHTML = '';
  // Drawn again: no room left after the last column from shrinking one (see resize.js)
  const table = dom.tableHeader.closest('table');
  if (table) { table.style.marginRight = ''; }
  dom.tableHeader.appendChild(createLetterRow());

  const headerRow = createHeaderRow();
  dom.tableHeader.appendChild(headerRow);

  // After browser layout: fix the widths of the columns without one yet, so body rows can't change them
  if (!allWidthsFixed()) {
    requestAnimationFrame(() => {
      if (!headerRow.isConnected) { return; } // drawn again since
      lockColumnWidths(headerRow);
      if (scroller) { scroller.softRefresh(); }
    });
  }
}

function createLetterRow() {
  const selRow = document.createElement('tr');
  selRow.className = 'column-select-row';

  const selCorner = document.createElement('th');
  selCorner.className = 'row-number-header column-select-corner';
  selRow.appendChild(selCorner);

  state.headers.forEach((_, i) => {
    const selTh = document.createElement('th');
    selTh.className = 'column-select-cell';
    selTh.dataset.columnIndex = i;
    selTh.title = 'Click to select entire column';
    selTh.textContent = columnLetter(i);

    applyColumnWidth(selTh, i);

    const resizeHandle = document.createElement('div');
    resizeHandle.className = 'resize-handle';
    selTh.appendChild(resizeHandle);

    selRow.appendChild(selTh);
  });

  return selRow;
}

function createHeaderRow() {
  const tr = document.createElement('tr');

  const rowNumTh = document.createElement('th');
  rowNumTh.className = 'row-number-header';
  rowNumTh.textContent = '#';
  rowNumTh.title = 'Row Number';
  tr.appendChild(rowNumTh);

  state.headers.forEach((header, i) => {
    const th = document.createElement('th');
    th.className = 'sortable-header';
    th.dataset.columnIndex = i;

    applyColumnWidth(th, i);

    const colColor = getColumnColor(i);
    if (colColor) { th.style.backgroundColor = colColor; }

    const content = document.createElement('div');
    content.className = 'header-content';

    const textSpan = document.createElement('span');
    textSpan.className = 'header-text';
    textSpan.textContent = header || `Column ${i + 1}`;
    content.appendChild(textSpan);

    if (state.columnTypes[i]) {
      const typeSpan = document.createElement('span');
      typeSpan.className = 'header-type';
      // Nested types are long (STRUCT(name VARCHAR, address STRUCT(…))): the short form, all of it on hover
      typeSpan.textContent = shortType(state.columnTypes[i]);
      if (typeSpan.textContent !== state.columnTypes[i]) { typeSpan.title = state.columnTypes[i]; }
      content.appendChild(typeSpan);
    }

    const sortIndicator = document.createElement('span');
    sortIndicator.className = 'sort-indicator';
    if (state.sort.columnIndex === i && state.sort.direction !== 'none') {
      th.classList.add('sort-active');
      if (state.sort.direction === 'asc') {
        sortIndicator.innerHTML = '<span class="sort-arrow active">\u25B2</span><span class="sort-arrow dim">\u25BC</span>';
      } else {
        sortIndicator.innerHTML = '<span class="sort-arrow dim">\u25B2</span><span class="sort-arrow active">\u25BC</span>';
      }
    } else {
      sortIndicator.innerHTML = '<span class="sort-arrow dim">\u25B2</span><span class="sort-arrow dim">\u25BC</span>';
    }
    content.appendChild(sortIndicator);
    th.appendChild(content);

    const filterBtn = document.createElement('button');
    filterBtn.className = 'filter-btn';
    filterBtn.dataset.columnIndex = i;
    filterBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 16 16"><path fill="currentColor" d="M1 2h14l-5.5 6.5V14l-3-2V8.5L1 2z"/></svg>';
    if (state.filters[i] && state.filters[i].length > 0) {
      filterBtn.classList.add('filter-active');
    }
    th.appendChild(filterBtn);

    const profileBtn = document.createElement('button');
    profileBtn.className = 'profile-btn';
    profileBtn.dataset.columnIndex = i;
    profileBtn.title = 'Column profile & chart';
    profileBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 16 16"><path fill="currentColor" d="M1 14h14v1H1v-1zM3 8h2v6H3V8zm4-4h2v10H7V4zm4-3h2v13h-2V1z"/></svg>';
    th.appendChild(profileBtn);

    const resizeHandle = document.createElement('div');
    resizeHandle.className = 'resize-handle';
    th.appendChild(resizeHandle);

    th.title = (header || `Column ${i + 1}`) + ' (click to sort, funnel to filter)';
    tr.appendChild(th);
  });

  return tr;
}

/** Fix the widths of the columns that have none yet, as laid out. */
function lockColumnWidths(headerRow) {
  headerRow.querySelectorAll('th.sortable-header').forEach(th => {
    const colIdx = Number(th.dataset.columnIndex);
    if (columnWidth(colIdx)) { return; }
    // Rounded up: offsetWidth rounds down, and the header (cut at its border) lost its last button
    setColumnWidth(colIdx, Math.ceil(th.getBoundingClientRect().width) + 'px');
    applyColumnWidth(th, colIdx);
  });
}

export function renderRows() {
  if (!dom.tableBody) { return; }

  const dw = getDataWindow();
  const totalItems = dw ? dw.getTotalRows() : state.filteredRows;

  if (totalItems === 0) {
    if (scroller) { scroller.destroy(); scroller = null; }
    dom.tableBody.innerHTML = '<tr><td colspan="100" class="empty-message">No data to display</td></tr>';
    return;
  }

  const scrollContainer = document.querySelector('.table-wrapper');
  if (!scrollContainer) { return; }

  if (scroller) {
    scroller.update(totalItems);
  } else {
    scroller = createVirtualScroller({
      scrollContainer,
      tbody: dom.tableBody,
      totalItems,
      itemHeight: 33,
      bufferSize: 20,
      columnCount: state.headers.length,
      renderItem: (index) => createRow(index),
      recycleItem: (tr, index) => recycleRow(tr, index),
      endItem: () => createEndRow(),
      onRangeChange: (start, end) => {
        const dw = getDataWindow();
        if (dw) { dw.prefetch(start, end); }
      },
    });

    // After browser layout: fix column widths so body rows can't change them
    if (!allWidthsFixed()) {
      requestAnimationFrame(() => {
        const headerRow = dom.tableHeader.querySelector('tr:last-child');
        if (!headerRow) { return; }
        lockColumnWidths(headerRow);
        if (scroller) { scroller.refresh(); }
      });
    }
  }
}

// ─── Row creation and recycling ──────────────────────────────────────────────

/**
 * The row after the last one: the grid ends there, with how many rows it has
 * (scrolled to the bottom, the last row was just the last row; nothing told
 * that there were no more, or that a filter hid others).
 */
function createEndRow() {
  const tr = document.createElement('tr');
  tr.className = 'grid-end';
  const td = document.createElement('td');
  td.colSpan = state.headers.length + 1;
  const text = document.createElement('span');
  text.className = 'grid-end-text';
  text.textContent = endText();
  td.appendChild(text);
  tr.appendChild(td);
  return tr;
}

function endText() {
  const shown = state.filteredRows;
  const total = state.totalRows;
  const n = (count) => count.toLocaleString('en-US');
  const rows = (count) => `${n(count)} ${count === 1 ? 'row' : 'rows'}`;
  const counts = shown < total ? `${n(shown)} of ${rows(total)} shown` : rows(total);
  if (document.body.dataset.queryActive) { return `End of the query result · ${counts}`; }
  return shown < total ? `End · ${counts}` : `End of file · ${counts}`;
}

function createRow(index) {
  const dw = getDataWindow();
  const row = dw ? dw.getRow(index) : null;
  const rowid = dw ? dw.getRowid(index) : -1;
  const searchLower = state.searchTerm ? state.searchTerm.toLowerCase() : '';

  const tr = document.createElement('tr');
  tr.dataset.rowIndex = index;
  tr.dataset.rowid = rowid;

  const numTd = document.createElement('td');
  numTd.className = 'row-number';
  numTd.textContent = index + 1;
  tr.appendChild(numTd);

  // If row not loaded yet, show placeholder
  if (!row) {
    const placeholderTd = document.createElement('td');
    placeholderTd.className = 'editable-cell loading-placeholder';
    placeholderTd.colSpan = state.headers.length;
    placeholderTd.textContent = 'Loading...';
    tr.appendChild(placeholderTd);
    return tr;
  }

  row.forEach((cell, colIndex) => {
    const td = document.createElement('td');
    td.className = 'editable-cell';
    const text = cell || '';

    applyColumnWidth(td, colIndex);

    const colColor = getColumnColor(colIndex);
    if (colColor) { td.style.backgroundColor = colColor; }

    fillCell(td, dw, index, colIndex, text, searchLower);
    applyEditability(td, colIndex);
    td.dataset.columnIndex = colIndex;
    td.dataset.rowid = rowid;
    td.dataset.fullText = text;

    if (isInSelection(index, colIndex)) {
      td.classList.add('selected');
    }
    tr.appendChild(td);
  });

  return tr;
}

function recycleRow(tr, index) {
  const dw = getDataWindow();
  const row = dw ? dw.getRow(index) : null;
  const rowid = dw ? dw.getRowid(index) : -1;
  const searchLower = state.searchTerm ? state.searchTerm.toLowerCase() : '';

  tr.dataset.rowIndex = index;
  tr.dataset.rowid = rowid;

  const numTd = tr.children[0];
  numTd.textContent = index + 1;

  // If row not loaded, show placeholder
  if (!row) {
    // Clear existing cells and show placeholder
    while (tr.children.length > 1) { tr.removeChild(tr.lastChild); }
    const placeholderTd = document.createElement('td');
    placeholderTd.className = 'editable-cell loading-placeholder';
    placeholderTd.colSpan = state.headers.length;
    placeholderTd.textContent = 'Loading...';
    tr.appendChild(placeholderTd);
    return;
  }

  // Ensure we have the right number of cells (not a placeholder row)
  if (tr.children.length !== row.length + 1) {
    // Rebuild cells
    while (tr.children.length > 1) { tr.removeChild(tr.lastChild); }
    row.forEach((cell, colIndex) => {
      const td = document.createElement('td');
      td.className = 'editable-cell';
      tr.appendChild(td);
    });
  }

  const cells = tr.children;
  for (let colIndex = 0; colIndex < row.length; colIndex++) {
    const td = cells[colIndex + 1];
    if (!td) { continue; }

    const text = row[colIndex] || '';

    td.classList.remove('selected');
    if (isInSelection(index, colIndex)) {
      td.classList.add('selected');
    }

    // Its column's width (a recycled cell may have another column's)
    applyColumnWidth(td, colIndex);

    const colColor = getColumnColor(colIndex);
    td.style.backgroundColor = colColor || '';

    fillCell(td, dw, index, colIndex, text, searchLower);
    applyEditability(td, colIndex);
    td.dataset.columnIndex = colIndex;
    td.dataset.rowid = rowid;
    td.dataset.fullText = text;
  }
}

/**
 * Put the cell's content: its text, or for a nested value (list, struct,
 * map) a compact form of its JSON. Returns whether the cell is nested.
 */
function fillCell(td, dw, index, colIndex, text, searchLower) {
  // A page carries at most CELL_TEXT_LIMIT characters per cell: one more means it was shortened
  const truncated = text.length > CELL_TEXT_LIMIT;
  const nestedColumn = isNestedType(state.columnTypes[colIndex]);
  const { shown, parsed } = cellText(dw, index, colIndex, text);
  // A nested value is one even when its JSON was too large to come with the page
  td.classList.toggle('nested-cell', nestedColumn && text !== '');
  td.classList.toggle('truncated-cell', truncated);
  if (truncated) { td.dataset.truncated = '1'; } else { delete td.dataset.truncated; }
  if (shown !== text) { td.dataset.preview = shown; } else { delete td.dataset.preview; }
  if (searchLower && shown.toLowerCase().includes(searchLower)) {
    td.innerHTML = highlightMatch(shown, state.searchTerm);
  } else {
    td.textContent = shown;
  }
  return parsed;
}

/** What a cell shows: its text (the start of a long one), or a nested value's compact form (`parsed`: it has one). */
export function cellText(dw, index, colIndex, text) {
  const nestedColumn = isNestedType(state.columnTypes[colIndex]);
  const parsed = nestedColumn && dw?.getNested ? parseNested(dw.getNested(index, colIndex)) : undefined;
  if (parsed) { return { shown: formatCompact(parsed.value), parsed: true }; }
  return { shown: text.length > CELL_TEXT_LIMIT ? `${text.slice(0, CELL_TEXT_LIMIT)}…` : text, parsed: false };
}

/** Mark cells of non-editable columns (inline query results) and explain why. */
function applyEditability(td, colIndex) {
  const editable = isColumnEditable(colIndex);
  td.classList.toggle('readonly-cell', !editable);
  const opens = td.classList.contains('nested-cell') || td.dataset.truncated;
  td.title = opens ? 'Double-click to see the whole value'
    : document.body.dataset.readonly ? ''
      : editable ? 'Double-click to edit' : READONLY_CELL_TITLE;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function highlightMatch(text, term) {
  const escaped = escapeHtml(text);
  const regex = new RegExp(`(${escapeRegex(term)})`, 'gi');
  return escaped.replace(regex, '<span class="search-match">$1</span>');
}

function columnLetter(index) {
  let result = '';
  let n = index;
  while (n >= 0) {
    result = String.fromCharCode(65 + (n % 26)) + result;
    n = Math.floor(n / 26) - 1;
  }
  return result;
}
