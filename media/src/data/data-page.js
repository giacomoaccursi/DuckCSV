/**
 * Shared data page handling — applies incoming data to state and triggers render.
 * Manages the DataWindow for lazy-loaded row access.
 */

import { dom } from '../core/dom.js';
import { state } from '../core/state.js';
import { emit } from '../core/event-bus.js';
import { updateStats, showTable } from '../ui/ui.js';
import { resetQueryState, setQueryActive } from '../query/query.js';
import { clearSortingLock } from '../shared/bind-header.js';
import { createDataWindow } from './data-window.js';
import { isRowDataSource } from './row-data-source.js';
import { sendMessage } from '../core/messaging.js';
import { BLOCK_SIZE, MAX_BLOCKS, PREFETCH_THRESHOLD } from '../core/constants.js';
import { setResultShown } from '../query/nested-queries.js';
import { clearSavedStatus } from '../ui/save-status.js';
import { finishQueryTimer, isQueryTimerRunning, resultGone } from '../query/query-timer.js';

/** @type {import('./row-data-source.js').IRowDataSource|null} */
let dataWindow = null;

export function getDataWindow() { return dataWindow; }

/**
 * Above the query bar: the name to use for the file in SQL. Only when it
 * differs from the file name (the preview: "people.csv" is the table
 * "people", or "people_2" when another preview already uses "people"). A
 * JSON file's list inside it is named by its path (`orders.json[*].lines`).
 */
function showQueryHint(fileName, tableName, jsonTables = []) {
  const hint = document.getElementById('queryHint');
  if (!hint) { return; }
  hint.textContent = '';
  hint.title = '';
  const named = fileName && tableName && fileName !== tableName;
  if (!named && jsonTables.length === 0) { hint.hidden = true; return; }
  const code = (text) => {
    const el = document.createElement('code');
    el.textContent = text;
    return el;
  };
  if (named) { hint.append('In SQL queries, ', code(fileName), ' is the table ', code(tableName)); }
  // A CSV's columns of JSON: tables of their own too — by their pattern (the names: on hover, and completed)
  hint.title = jsonTables.map(({ column, table }) => `${column} → ${table}`).join('\n');
  if (jsonTables.length === 1) {
    hint.append(named ? ' · its JSON column ' : 'In SQL queries, the JSON column ', code(jsonTables[0].column), ' is also the table ', code(jsonTables[0].table));
  } else if (jsonTables.length > 1) {
    hint.append(named ? ' · ' : 'In SQL queries, ', 'each JSON column is also a table: ', code(`${tableName}_‹column›`));
  }
  hint.hidden = false;
}

/**
 * Handle incoming pageData (lazy-loaded block from backend).
 */
export function onPageDataReceived(data) {
  if (!dataWindow) { return; }
  dataWindow.receiveBlock(data.offset, data.rows, data.rowids, data.nested);
}

/**
 * @param {object} data - DataPagePayload from the extension
 * @param {object} options
 * @param {boolean} [options.setOriginalHeaders=false]
 * @param {boolean} [options.trackDirty=true]
 */
export function applyDataPage(data, { setOriginalHeaders = false, trackDirty = true } = {}) {
  // The result of a query just run, not one sent again (sorted, filtered, edited)
  const newResult = !!data.isQueryResult && isQueryTimerRunning();
  resetQueryState();
  setResultShown(data.isQueryResult);
  if (data.isQueryResult) {
    setQueryActive(true);
    document.body.dataset.queryActive = 'true';
    // The result of the query just run (a re-sort of it keeps the time)
    finishQueryTimer(data.filteredRows);
  } else {
    delete document.body.dataset.queryActive;
    resultGone();
  }
  clearSortingLock();

  // A query's result has its own column widths: clearing the query gives the table its own back
  const scope = data.isQueryResult ? 'query' : `table:${data.tableName || ''}`;
  // Other columns, or other rows altogether (a query's result, back to the table): see ui/selection.js
  const columnsChanged = scope !== state.widthScope || !sameNames(state.headers, data.headers);
  state.widthScope = scope;
  state.headers = data.headers;
  // A query result has its own columns: suggestions keep the file's (the next query runs on the file)
  if (setOriginalHeaders && !data.isQueryResult) {
    state.originalHeaders = data.tableName
      ? [data.tableName, ...data.headers]
      : data.headers;
    state.tableName = data.tableName || '';
    // A CSV's columns of JSON, as tables of their own
    state.extraTables = (data.jsonTables || []).map(t => t.table);
    state.jsonColumns = (data.jsonTables || []).map(t => t.column);
    // The file's column types, for suggestions (struct fields after "customer.")
    state.originalColumnTypes = Object.fromEntries(data.headers.map((h, i) => [h, (data.columnTypes || [])[i]]));
  }
  state.columnTypes = data.columnTypes || [];
  state.editableColumns = Array.isArray(data.editableColumns) ? data.editableColumns : null;
  state.totalRows = data.totalRows;
  state.filteredRows = data.filteredRows;
  state.delimiter = data.delimiter;
  state.fileName = data.fileName;
  state.fileSize = data.fileSize;

  // Show query label in side panel
  const queryLabel = document.getElementById('queryLabel');
  if (queryLabel) { queryLabel.textContent = data.fileName || ''; }

  // Update query input placeholder with table name
  const queryInput = document.getElementById('queryInput');
  if (queryInput && data.tableName) {
    queryInput.setAttribute('placeholder', `SELECT * FROM ${data.tableName} WHERE ... ORDER BY ... LIMIT 100`);
  }
  showQueryHint(data.sourceName || data.fileName, data.tableName, data.jsonTables);
  state.sort = data.sort;
  state.filters = data.filters;
  state.searchTerm = data.searchTerm;
  state.isDirty = trackDirty ? data.isDirty : false;

  // Enable/disable save button based on dirty state
  const saveBtn = document.getElementById('saveBtn');
  if (saveBtn) { saveBtn.disabled = !state.isDirty; }

  // Initialize or reset the DataWindow
  if (dataWindow) { dataWindow.destroy(); }

  // Tables with slow rows (very large values) come in smaller blocks
  const blockSize = data.pageSize || BLOCK_SIZE;
  dataWindow = createDataWindow({
    totalRows: data.filteredRows,
    blockSize,
    // Small blocks hold heavy rows: keep about two normal blocks' worth of them
    maxBlocks: blockSize < BLOCK_SIZE ? Math.max(6, Math.ceil((2 * BLOCK_SIZE) / blockSize)) : MAX_BLOCKS,
    // ...and prefetch one block ahead (keeps the extension free for the rows on screen)
    prefetchThreshold: Math.min(PREFETCH_THRESHOLD, blockSize),
    fetchBlock: (offset, limit) => {
      sendMessage({ type: 'fetchPage', requestId: Date.now(), offset, limit });
    },
    onDataReady: (offset, count) => {
      // Notify that new rows arrived (the visible ones among them are refreshed)
      emit('data:ready', { offset, count });
    },
  });

  // Validate DataWindow implements IRowDataSource contract
  if (!isRowDataSource(dataWindow)) {
    throw new Error('DataWindow does not implement IRowDataSource');
  }

  // Seed with the initial rows from the dataPage
  if (data.rows && data.rows.length > 0) {
    dataWindow.seedInitialData(data.rows, data.rowids || [], 0, data.nested);
  }

  if (dom.searchInput && document.activeElement !== dom.searchInput) {
    dom.searchInput.value = data.searchTerm;
  }

  // Preserve focus on query input after query execution
  const qInput = document.getElementById('queryInput');
  const restoreQueryFocus = data.isQueryResult && qInput;

  // Show the table before drawing: the virtual scroller measures it (hidden by
  // the loading overlay it reads as 0 high and scrolled to the top, so the
  // rows were drawn for the wrong place and the grid looked empty)
  showTable();
  // Other rows start at the top: a query run from the bottom of the table
  // showed its result scrolled as far, its first rows out of view
  const wrapper = document.querySelector('.table-wrapper');
  if (wrapper && (columnsChanged || newResult)) {
    wrapper.scrollTop = 0;
    if (columnsChanged) { wrapper.scrollLeft = 0; }
  }
  emit('data:pageApplied', { columnsChanged });
  updateStats();

  if (restoreQueryFocus) { qInput.focus(); }
}

/**
 * Handle row mutation response (add/delete row).
 * Updates state, DataWindow, and triggers re-render.
 */
export function onRowMutation(data) {
  state.totalRows = data.totalRows;
  state.filteredRows = data.filteredRows;
  state.isDirty = true;

  // The filters and search the rows are counted with: adding a row at the end
  // clears them (as many rows shown as there are did not tell: a search every
  // row matches was dropped here and kept by the extension)
  const viewChanged = data.filters !== undefined &&
    (JSON.stringify(data.filters) !== JSON.stringify(state.filters) || data.searchTerm !== state.searchTerm);
  if (viewChanged) {
    state.filters = data.filters;
    state.searchTerm = data.searchTerm;
    const searchInput = document.getElementById('searchInput');
    if (searchInput && document.activeElement !== searchInput) { searchInput.value = data.searchTerm; }
  }

  const saveBtn = document.getElementById('saveBtn');
  if (saveBtn) { saveBtn.disabled = false; }
  clearSavedStatus();

  const dw = getDataWindow();
  if (dw) {
    dw.setTotalRows(data.filteredRows);
    dw.invalidate();
  }

  updateStats();
  emit('data:mutated', { filteredRows: data.filteredRows, viewChanged });
}

function sameNames(a, b) {
  return a.length === b.length && a.every((name, i) => name === b[i]);
}
