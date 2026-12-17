/**
 * Query bar button and input binding (run, side, clear, export, autocomplete).
 */

import { rememberInlineQuery } from '../query/nested-queries.js';

export function bindQueryBar(ctx) {
  const { queryInput, queryRunBtn, querySideBtn, queryClearBtn, queryExportBtn,
    sendMessage, isQueryRunning, setQueryRunning, isQueryActive, clearQuery,
    closeAutocomplete, handleAutocompleteKeydown, showAutocomplete, addToHistory } = ctx;

  if (queryRunBtn) {
    queryRunBtn.addEventListener('click', () => {
      if (isQueryRunning()) {
        sendMessage({ type: 'cancelQuery' });
        setQueryRunning(false);
        return;
      }
      const sql = queryInput ? queryInput.value.trim() : '';
      if (sql) {
        setQueryRunning(true);
        if (addToHistory) { addToHistory(sql); }
        rememberInlineQuery(sql);
        sendMessage({ type: 'executeQuery', sql, mode: 'inline' });
      }
    });
  }

  if (querySideBtn) {
    querySideBtn.addEventListener('click', () => {
      const sql = queryInput ? queryInput.value.trim() : '';
      if (sql) {
        if (addToHistory) { addToHistory(sql); }
        sendMessage({ type: 'executeQuery', sql, mode: 'side' });
      }
    });
  }

  if (queryClearBtn) { queryClearBtn.addEventListener('click', clearQuery); }

  if (queryExportBtn) {
    queryExportBtn.addEventListener('click', () => {
      if (isQueryActive()) {
        sendMessage({ type: 'exportQueryResult', headers: [], rows: [] });
      }
    });
  }

  if (queryInput) {
    queryInput.addEventListener('keydown', (e) => {
      if (handleAutocompleteKeydown(e)) { return; }
      // The cursor moved along the line: the suggestions were for where it was
      if (CARET_KEYS.has(e.key)) { closeAutocomplete(); }
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && e.shiftKey) {
        e.preventDefault();
        closeAutocomplete();
        const sql = queryInput.value.trim();
        if (sql) {
          if (addToHistory) { addToHistory(sql); }
          sendMessage({ type: 'executeQuery', sql, mode: 'side' });
        }
      } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        closeAutocomplete();
        const sql = queryInput.value.trim();
        if (sql) {
          if (addToHistory) { addToHistory(sql); }
          setQueryRunning(true);
          rememberInlineQuery(sql);
        sendMessage({ type: 'executeQuery', sql, mode: 'inline' });
        }
      } else if (e.key === 'Escape') {
        clearQuery();
      }
    });
    queryInput.addEventListener('input', () => {
      autoExpandTextarea(queryInput);
      showAutocomplete(queryInput);
    });
    queryInput.addEventListener('blur', () => setTimeout(closeAutocomplete, 150));
    // A click puts the cursor elsewhere (or just in the query): no suggestions
    // for where it was, nor on taking the focus that way
    let clicking = false;
    queryInput.addEventListener('mousedown', () => {
      clicking = true;
      setTimeout(() => { clicking = false; }, 0);
      closeAutocomplete();
    });
    queryInput.addEventListener('focus', () => {
      // (given by the page — a query's result or error —, not taken: no suggestions)
      if (!clicking && !queryInput.dataset.quietFocus && queryInput.value.trim()) { showAutocomplete(queryInput); }
    });
  }
}


/** Keys moving the cursor along the line (up and down choose a suggestion while they are shown). */
const CARET_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'Home', 'End']);

function autoExpandTextarea(textarea) {
  textarea.style.height = 'auto';
  const maxHeight = 150; // ~6 lines
  textarea.style.height = Math.min(textarea.scrollHeight, maxHeight) + 'px';
  textarea.style.overflow = textarea.scrollHeight > maxHeight ? 'auto' : 'hidden';
}
