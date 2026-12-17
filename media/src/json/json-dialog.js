/**
 * The dialog of a JSON file's tree: a value written as JSON (to replace one,
 * or to add one under a key or in a list). The JSON is checked as typed;
 * the extension checks it again and says why a change can't be made.
 */

import { escapeHtml } from '../core/utils.js';

let current = null;

/** Whether `text` is JSON; the reason why not, else null. */
export function jsonError(text) {
  if (!text.trim()) { return 'Write a value: "text", 12, true, null, {"key": 1}, [1, 2]'; }
  try {
    JSON.parse(text);
    return null;
  } catch (error) {
    return `Not valid JSON: ${error.message}`;
  }
}

/**
 * Open the dialog. `key`: a key to write as well (its first text), or
 * undefined for none. `text`: the value is plain text (a string), not JSON.
 * `note`: a line to say above the value.
 * `apply({ key, value })` is called with the texts typed: it returns a
 * promise of an error message (the dialog stays open with it) or of null
 * (the dialog closes).
 */
export function openJsonDialog({ title, key, value = '', text = false, note = '', apply }) {
  closeJsonDialog();
  const backdrop = document.createElement('div');
  backdrop.className = 'json-dialog-backdrop';
  backdrop.innerHTML = `<div class="json-dialog" role="dialog" aria-label="${escapeHtml(title)}">
    <div class="json-dialog-title">${escapeHtml(title)}</div>
    ${key === undefined ? '' : '<label class="json-dialog-label">Key<input class="json-dialog-key" spellcheck="false" /></label>'}
    ${note ? `<div class="json-dialog-hint">${escapeHtml(note)}</div>` : ''}
    <label class="json-dialog-label">${text ? 'Text' : 'Value, as JSON'}<textarea class="json-dialog-value" spellcheck="false" rows="8"></textarea></label>
    <div class="json-dialog-hint">${text ? 'Plain text, line breaks included: saved as a JSON string' : '"text", 12, true, null, {"key": 1}, [1, 2]'} — Ctrl+Enter (⌘+Enter) to apply, Esc to cancel</div>
    <div class="json-dialog-error" role="alert"></div>
    <div class="json-dialog-buttons"><button class="btn json-dialog-apply">Apply</button><button class="btn json-dialog-cancel">Cancel</button></div>
  </div>`;
  document.body.appendChild(backdrop);
  const keyInput = backdrop.querySelector('.json-dialog-key');
  const valueInput = backdrop.querySelector('.json-dialog-value');
  const errorEl = backdrop.querySelector('.json-dialog-error');
  if (keyInput) { keyInput.value = key; }
  valueInput.value = value;
  // A long text: a wider box, as tall as its lines (wrapped) need, up to most of the screen
  const wide = value.length > LONG_TEXT || value.split('\n').length > 8;
  backdrop.querySelector('.json-dialog').classList.toggle('json-dialog-wide', wide);
  valueInput.rows = Math.min(MAX_ROWS, Math.max(4, linesOf(value, wide ? 110 : 80) + 1));
  current = { backdrop };

  const submit = async () => {
    const error = text ? null : jsonError(valueInput.value);
    if (error) { errorEl.textContent = error; return; }
    errorEl.textContent = '';
    const refused = await apply({ key: keyInput?.value, value: valueInput.value });
    if (refused) { errorEl.textContent = refused; } else { closeJsonDialog(); }
  };
  backdrop.querySelector('.json-dialog-apply').addEventListener('click', submit);
  backdrop.querySelector('.json-dialog-cancel').addEventListener('click', closeJsonDialog);
  backdrop.addEventListener('keydown', (e) => {
    // Not for the tree, the table or the page's shortcuts
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); closeJsonDialog(); }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); }
    if (e.key === 'Enter' && e.target === keyInput) { e.preventDefault(); valueInput.focus(); }
  });
  (keyInput && !key ? keyInput : valueInput).focus();
  // Read from its start: the caret at the top (not at the end of a long text)
  valueInput.setSelectionRange(0, 0);
  valueInput.scrollTop = 0;
  return current;
}

/** A text longer than this (in characters) is edited in a wider box. */
const LONG_TEXT = 300;
/** The most rows the box gets (it scrolls past them). */
const MAX_ROWS = 30;

/** The lines `text` takes, its long ones wrapped at `width` characters. */
function linesOf(text, width) {
  return text.split('\n').reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / width)), 0);
}

export function closeJsonDialog() {
  if (!current) { return; }
  current.backdrop.remove();
  current = null;
  document.getElementById(document.body.dataset.jsonView === 'grid' ? 'jsonGrid' : 'jsonTree')?.focus({ preventScroll: true });
}

export function isJsonDialogOpen() {
  return current !== null;
}
