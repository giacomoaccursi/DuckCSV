/**
 * UI state management: loading, error, stats, tooltip, context menu.
 */

import { dom } from '../core/dom.js';
import { state } from '../core/state.js';
import { toggle, formatFileSize } from '../core/utils.js';

// ─── Loading / Error / Table visibility ──────────────────────────────────────

export function showLoading(message) {
  toggle(dom.loadingContainer, true);
  toggle(dom.tableContainer, false);
  toggle(dom.errorContainer, false);
  const textEl = dom.loadingContainer?.querySelector('.loading-text');
  if (textEl) { textEl.textContent = message || 'Loading...'; }
}

export function hideLoading() {
  toggle(dom.loadingContainer, false);
}

export function showTable() {
  toggle(dom.tableContainer, true);
  toggle(dom.errorContainer, false);
  toggle(dom.loadingContainer, false);
}

/**
 * An error. With a table on screen, a notice above it — the table stays: as a
 * panel-wide error, an edit refused (the cell put back) made the whole grid
 * disappear until something redrew it. The panel-wide error is for a file
 * that could not be opened (no table yet).
 */
export function showError(message) {
  hideLoading();
  if (state.headers.length > 0 && dom.errorNotice) {
    showTable();
    showErrorNotice(message);
    return;
  }
  toggle(dom.tableContainer, false);
  toggle(dom.errorContainer, true);
  if (dom.errorText) { dom.errorText.textContent = message; }
}

/** How long a notice stays unless dismissed. */
const NOTICE_MS = 12_000;
let noticeTimer;

function showErrorNotice(message) {
  if (dom.errorNoticeText) { dom.errorNoticeText.textContent = message; }
  toggle(dom.errorNotice, true);
  const close = document.getElementById('errorNoticeClose');
  if (close && !close.dataset.bound) {
    close.dataset.bound = 'true';
    close.addEventListener('click', hideErrorNotice);
  }
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(hideErrorNotice, NOTICE_MS);
}

export function hideErrorNotice() {
  clearTimeout(noticeTimer);
  toggle(dom.errorNotice, false);
}

// ─── Stats ───────────────────────────────────────────────────────────────────

export function updateStats() {
  if (!dom.stats) { return; }

  const parts = [];

  if (state.filteredRows < state.totalRows) {
    parts.push(`${state.filteredRows.toLocaleString()} of ${state.totalRows.toLocaleString()} rows`);
  } else {
    parts.push(`${state.totalRows.toLocaleString()} rows`);
  }

  parts.push(`\u2022 ${state.headers.length} columns`);

  if (state.fileSize) {
    parts.push(`\u2022 ${formatFileSize(state.fileSize)}`);
  }

  parts.push(`\u2022 ${state.delimiter}`);

  const activeFilterCount = Object.keys(state.filters).length;
  if (activeFilterCount > 0) {
    parts.push(`\u2022 ${activeFilterCount} filter${activeFilterCount > 1 ? 's' : ''} active`);
  }

  if (state.isDirty) {
    parts.push('\u2022 Modified');
  }

  dom.stats.textContent = parts.join(' ');
}

// ─── Tooltip ─────────────────────────────────────────────────────────────────

let tooltipEl = null;

export function showTooltip(text, x, y) {
  hideTooltip();
  tooltipEl = document.createElement('div');
  tooltipEl.className = 'tooltip';
  tooltipEl.textContent = text;
  tooltipEl.style.left = (x + 10) + 'px';
  tooltipEl.style.top = (y + 10) + 'px';
  document.body.appendChild(tooltipEl);
}

export function hideTooltip() {
  if (tooltipEl) {
    tooltipEl.remove();
    tooltipEl = null;
  }
}

// ─── Context Menu ────────────────────────────────────────────────────────────

let contextMenuEl = null;

export function showContextMenu(x, y, items) {
  closeContextMenu();

  contextMenuEl = document.createElement('div');
  contextMenuEl.className = 'context-menu';
  contextMenuEl.style.left = x + 'px';
  contextMenuEl.style.top = y + 'px';

  items.forEach(item => {
    const btn = document.createElement('button');
    btn.className = 'context-menu-item';
    btn.textContent = item.label;
    if (item.title) { btn.title = item.title; }
    if (item.disabled) {
      btn.disabled = true;
    } else {
      btn.addEventListener('click', () => {
        item.action();
        closeContextMenu();
      });
    }
    contextMenuEl.appendChild(btn);
  });

  document.body.appendChild(contextMenuEl);

  setTimeout(() => {
    document.addEventListener('mousedown', handleOutsideClick);
  }, 0);
}

export function closeContextMenu() {
  if (contextMenuEl) {
    contextMenuEl.remove();
    contextMenuEl = null;
  }
  document.removeEventListener('mousedown', handleOutsideClick);
}

function handleOutsideClick(e) {
  if (contextMenuEl && !contextMenuEl.contains(e.target)) {
    closeContextMenu();
  }
}
