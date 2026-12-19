/**
 * DuckCSV — Webview Entry Point
 *
 * Wires together all modules and binds events.
 * Uses shared-bindings for common interactions; adds preview-specific bindings
 * (cell editing, context menu, refresh, openAsText, color toggle, header dblclick).
 */

import { dom } from './core/dom.js';
import { showPlatformKeys } from './core/platform.js';
import { state, isColumnEditable } from './core/state.js';
import { sendMessage } from './core/messaging.js';
import { insertAtCursor, focusQuietly } from './core/utils.js';
import { renderHeader, renderRows, getScroller } from './ui/renderer.js';
import { applyDataPage, onPageDataReceived, onRowMutation } from './data/data-page.js';
import { showLoading, hideLoading, showError, showTooltip, hideTooltip, showContextMenu } from './ui/ui.js';
import { startCellEdit, isEditing, onCellEditConfirm, onCellEditRejected, setAfterCommit } from './ui/editing.js';
import { autoFitColumn, initResize } from './ui/resize.js';
import { openFilterDropdown, onColumnValuesReceived } from './ui/filter-dropdown.js';
import { clearQuery, isQueryActive, isQueryRunning, setQueryRunning, setSystemLoading, showAutocomplete, closeAutocomplete, handleAutocompleteKeydown, showQueryError } from './query/query.js';
import { initHistory, addToHistory, openHistoryDropdown } from './query/query-history.js';
import { handleCellClick, handleRowNumberClick, handleHeaderClickForSelection, handleCopyShortcut, handleArrowNavigation, clearSelection, handleSelectAll, getSelection, selectCell } from './ui/selection.js';
import { bindSearchInput } from './shared/bind-search.js';
import { bindQueryBar } from './shared/bind-query-bar.js';
import { bindHeaderInteractions, clearSortingLock } from './shared/bind-header.js';
import { bindSelectionAndTooltip } from './shared/bind-selection.js';
import { buildContextMenuItems } from './ui/context-menu.js';
import { bindSqlHighlight } from './query/sql-highlight.js';
import { bindAutoPairs } from './query/auto-pairs.js';
import { bindShortcutsButton } from './ui/shortcuts-overlay.js';
import { on } from './core/event-bus.js';
import { initSelectionStats, updateSelectionStats, onSelectionStatsResult } from './ui/selection-stats.js';
import { inspectCell, isNestedCell, onCellValue } from './ui/nested-cells.js';
import { openInfoPanel } from './ui/inspector.js';
import { clearSavedStatus, onSaveMessage, showChangesButton } from './ui/save-status.js';
import { handleEditShortcut } from './ui/edit-shortcuts.js';
import { failQueryTimer } from './query/query-timer.js';
import { initJsonTree, handleJsonMessage } from './json/json-tree.js';
import { bindPaste } from './ui/paste.js';

// ─── Message Handler ─────────────────────────────────────────────────────────

function handleExtensionMessage(message) {
  switch (message.type) {
    case 'dataPage': onDataPageReceived(message.data); break;
    case 'pageData': onPageDataReceived(message); break;
    case 'columnValues': onColumnValuesReceived(message.data); break;
    case 'cellEditConfirm': onCellEditConfirm(message.data); break;
    case 'cellEditRejected': onCellEditRejected(message.data); break;
    case 'rowMutation': onRowMutation(message.data); break;
    case 'loading':
      if (message.loading) { showLoading(message.message); setSystemLoading(true); }
      else { hideLoading(); setSystemLoading(false); }
      break;
    case 'saving':
    case 'saved':
    case 'savedCopy':
    case 'saveFailed':
      onSaveMessage(message);
      break;
    case 'dirty': showChangesButton(message.dirty && message.comparable, message.dirty); break;
    case 'error': showError(message.message); clearSortingLock(); break;
    case 'queryError':
      setQueryRunning(false);
      failQueryTimer();
      showQueryError(message.message);
      const qi = document.getElementById('queryInput');
      if (qi) { focusQuietly(qi); }
      break;
    case 'queryHistory': initHistory(message.history); break;
    case 'selectionStatsResult': onSelectionStatsResult(message.data); break;
    case 'fileInfo': openInfoPanel(message.data); break;
    case 'cellValue': onCellValue(message.data); break;
    default: handleJsonMessage(message);
  }
}

function onDataPageReceived(data) {
  applyDataPage(data, { setOriginalHeaders: true, trackDirty: true });
}

// ─── Column Coloring Toggle ──────────────────────────────────────────────────

function toggleColumnColors() {
  state.colorColumnsEnabled = !state.colorColumnsEnabled;
  if (dom.colorBtn) { dom.colorBtn.classList.toggle('btn-active', state.colorColumnsEnabled); }
  renderHeader();
  renderRows();
}

// ─── Event Binding ───────────────────────────────────────────────────────────

function bindEvents() {
  // Shared: search, query bar, header, selection/tooltip
  bindSearchInput(dom.searchInput, sendMessage);

  bindQueryBar({
    queryInput: dom.queryInput, queryRunBtn: dom.queryRunBtn, querySideBtn: dom.querySideBtn,
    queryClearBtn: dom.queryClearBtn, queryExportBtn: document.getElementById('queryExportBtn'),
    sendMessage, isQueryRunning, setQueryRunning, isQueryActive, clearQuery,
    closeAutocomplete, handleAutocompleteKeydown, showAutocomplete, addToHistory,
  });

  const headerCtrl = bindHeaderInteractions(dom.tableHeader, {
    state, sendMessage, initResize, autoFitColumn, handleSelectAll, handleHeaderClickForSelection, openFilterDropdown,
  });

  bindSelectionAndTooltip({ handleCellClick, handleRowNumberClick, handleCopyShortcut, handleArrowNavigation, isEditing, showTooltip, hideTooltip, onEnterCell: () => {
    const sel = getSelection();
    if (!sel) { return; }
    const row = sel.endRow;
    const col = sel.endCol;
    const td = document.querySelector(`tr[data-row-index="${row}"] td[data-column-index="${col}"]`);
    // A list / struct / map opens in the inspector
    const readonly = !!document.body.dataset.readonly;
    if (isNestedCell(td) && inspectCell(td, { canEdit: !readonly })) { return; }
    if (readonly) { return; }
    // Read-only columns of a query result: keep the selection, don't edit
    if (td && isColumnEditable(col)) { clearSelection(); startCellEdit(td); }
  }});

  // Preview-specific: toolbar buttons
  const saveBtn = document.getElementById('saveBtn');
  const saveAsBtn = document.getElementById('saveAsBtn');
  if (saveBtn) { saveBtn.addEventListener('click', () => sendMessage({ type: 'save' })); }
  if (saveAsBtn) { saveAsBtn.addEventListener('click', () => sendMessage({ type: 'saveAs' })); }
  const changesBtn = document.getElementById('changesBtn');
  if (changesBtn) { changesBtn.addEventListener('click', () => sendMessage({ type: 'showChanges' })); }
  const discardBtn = document.getElementById('discardBtn');
  if (discardBtn) { discardBtn.addEventListener('click', () => sendMessage({ type: 'discardChanges' })); }
  const fileInfoBtn = document.getElementById('fileInfoBtn');
  if (fileInfoBtn) { fileInfoBtn.addEventListener('click', () => sendMessage({ type: 'fileInfo' })); }

  // Save, Save As, Undo and Redo (see ui/edit-shortcuts.js)
  document.addEventListener('keydown', handleEditShortcut);

  if (dom.colorBtn) { dom.colorBtn.addEventListener('click', toggleColumnColors); }

  // Query history button
  const historyBtn = document.getElementById('queryHistoryBtn');
  const queryInputEl = document.getElementById('queryInput');
  if (historyBtn && queryInputEl) {
    historyBtn.addEventListener('click', () => {
      openHistoryDropdown(historyBtn, (sql) => {
        queryInputEl.value = sql;
        queryInputEl.focus();
        queryInputEl.dispatchEvent(new Event('input', { bubbles: true }));
      });
    });
  }

  // Export button (standalone, for query result panel)
  const exportBtn = document.getElementById('exportBtnStandalone') || ((!dom.queryInput) ? document.getElementById('queryExportBtn') : null);
  if (exportBtn) {
    exportBtn.addEventListener('click', () => {
      sendMessage({ type: 'exportQueryResult', headers: [], rows: [] });
    });
  }

  const openWorkspaceBtn = document.getElementById('openWorkspaceBtn');
  if (openWorkspaceBtn) { openWorkspaceBtn.addEventListener('click', () => sendMessage({ type: 'openWorkspace' })); }

  // Preview-specific: header dblclick to insert column name into query
  if (dom.tableHeader) {
    dom.tableHeader.addEventListener('dblclick', (e) => {
      headerCtrl.clearTimer();
      if (e.target.closest('.filter-btn') || e.target.closest('.resize-handle')) { return; }
      const th = e.target.closest('th.sortable-header');
      if (!th || !dom.queryInput) { return; }

      const colIdx = parseInt(th.dataset.columnIndex, 10);
      if (isNaN(colIdx)) { return; }

      const colName = state.headers[colIdx] || '';
      const quoted = /[^a-zA-Z0-9_]/.test(colName) ? `"${colName}"` : colName;
      insertAtCursor(dom.queryInput, quoted);
    });
  }

  // Preview-specific: cell editing (in readonly mode, a whole value is only shown)
  document.addEventListener('dblclick', (e) => {
    const readonly = !!document.body.dataset.readonly;
    const td = e.target.closest('td.editable-cell');
    if (isNestedCell(td) && inspectCell(td, { canEdit: !readonly })) { return; }
    if (readonly) { return; }
    if (td && isColumnEditable(parseInt(td.dataset.columnIndex, 10))) { clearSelection(); startCellEdit(td); }
  });

  // Profile button click handler
  document.addEventListener('click', (e) => {
    const profileBtn = e.target.closest('.profile-btn');
    if (!profileBtn) { return; }
    const colIdx = parseInt(profileBtn.dataset.columnIndex, 10);
    if (isNaN(colIdx)) { return; }
    sendMessage({ type: 'profileColumn', columnIndex: colIdx });
  });

  // Preview-specific: context menu
  document.addEventListener('contextmenu', (e) => {
    const result = buildContextMenuItems(e);
    if (!result) { return; }
    e.preventDefault();
    showContextMenu(e.pageX, e.pageY, result.items);
  });
}

// ─── Init ────────────────────────────────────────────────────────────────────

// Event bus: react to data-page events (breaks circular dependency)
on('data:pageApplied', () => { renderHeader(); renderRows(); });
on('data:mutated', ({ filteredRows, viewChanged }) => {
  // Filters cleared: the header's filter buttons
  if (viewChanged) { renderHeader(); }
  const scroller = getScroller();
  if (scroller) { scroller.update(filteredRows); } else { renderRows(); }
});
on('data:ready', (block) => { const s = getScroller(); if (s) { s.softRefresh(block?.offset, block?.count); } });
on('selection:changed', () => { updateSelectionStats(); });

window.addEventListener('message', (event) => handleExtensionMessage(event.data));
bindEvents();
bindSqlHighlight(document.getElementById('queryInput'), document.getElementById('queryHighlight'));
bindAutoPairs(document.getElementById('queryInput'));
bindShortcutsButton();
initJsonTree();
bindPaste();
showPlatformKeys();
setAfterCommit((row, col) => selectCell(row, col));
initSelectionStats();
showLoading();
sendMessage({ type: 'ready' });
