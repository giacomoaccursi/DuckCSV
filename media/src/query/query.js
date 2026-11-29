/**
 * SQL query bar: execution, results display, and autocomplete.
 */

import { dom } from '../core/dom.js';
import { state } from '../core/state.js';
import { sendMessage } from '../core/messaging.js';
import { getCompletions as getCompletionsEngine, buildSchema } from './sql-autocomplete.js';
import { caretCoordinates, placeSuggestions } from './caret-position.js';
import {
  isQueryActive as _isQueryActive,
  isQueryRunning as _isQueryRunning,
  isSystemLoading as _isSystemLoading,
  setQueryActive as _setQueryActive,
  setQueryRunning as _setQueryRunning,
  setSystemLoading as _setSystemLoading,
  resetToReady,
} from '../core/app-state.js';
import { clearQueryTimer, startQueryTimer, stopQueryTimer } from './query-timer.js';

// ─── Query State (delegated to app-state machine) ────────────────────────────

export function isQueryActive() { return _isQueryActive(); }
export function isQueryRunning() { return _isQueryRunning(); }
export function isSystemLoading() { return _isSystemLoading(); }

export function setQueryActive(active) {
  _setQueryActive(active);
  document.body.dataset.queryActive = active ? 'true' : '';
  if (!active) { delete document.body.dataset.queryActive; }
}

export function setSystemLoading(loading) {
  _setSystemLoading(loading);
}

export function setQueryRunning(running) {
  if (running) { hideQueryError(); startQueryTimer(); } else { stopQueryTimer(); }
  _setQueryRunning(running);
}

export function clearQuery() {
  clearQueryTimer();
  _setQueryActive(false);
  delete document.body.dataset.queryActive;
  hideQueryError();
  if (dom.queryInput) {
    dom.queryInput.value = '';
    dom.queryInput.dispatchEvent(new Event('input', { bubbles: true }));
  }
  sendMessage({ type: 'clearQuery' });
}

export function resetQueryState() {
  resetToReady();
  delete document.body.dataset.queryActive;
  hideQueryError();
}

export function showQueryError(msg) {
  if (dom.queryError) {
    const textEl = dom.queryError.querySelector('#queryErrorText') || dom.queryError;
    textEl.textContent = msg;
    dom.queryError.classList.remove('hidden');
  }
}

function hideQueryError() {
  if (dom.queryError) { dom.queryError.classList.add('hidden'); }
}

// ─── Autocomplete ────────────────────────────────────────────────────────────

let acDropdown = null;
let acItems = [];
let acKinds = {};
let acSelectedIndex = -1;

export function showAutocomplete(inputEl) {
  const { word, items, kinds } = getCompletions(inputEl);

  if (items.length === 0) { closeAutocomplete(); return; }

  acItems = items;
  acKinds = kinds || {};
  acSelectedIndex = 0;

  if (!acDropdown) {
    acDropdown = document.createElement('div');
    acDropdown.className = 'ac-dropdown';
    document.body.appendChild(acDropdown);
  }

  renderItems();
  positionDropdown(inputEl, inputEl.selectionStart - word.length);
}

/** Open the list right under the word being typed (see caret-position.js). */
function positionDropdown(inputEl, wordStart) {
  const rect = inputEl.getBoundingClientRect();
  const { left, top } = placeSuggestions(
    rect,
    caretCoordinates(inputEl, wordStart),
    { left: inputEl.scrollLeft, top: inputEl.scrollTop },
    { width: acDropdown.offsetWidth, height: acDropdown.offsetHeight },
    { width: window.innerWidth, height: window.innerHeight },
  );
  acDropdown.style.left = left + 'px';
  acDropdown.style.top = top + 'px';
}

export function closeAutocomplete() {
  if (acDropdown) { acDropdown.remove(); acDropdown = null; }
  acItems = [];
  acKinds = {};
  acSelectedIndex = -1;
}

export function handleAutocompleteKeydown(e) {
  if (!acDropdown || acItems.length === 0) { return false; }

  if (e.key === 'ArrowDown') {
    e.preventDefault();
    acSelectedIndex = (acSelectedIndex + 1) % acItems.length;
    renderItems();
    return true;
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    acSelectedIndex = (acSelectedIndex - 1 + acItems.length) % acItems.length;
    renderItems();
    return true;
  }
  if (e.key === 'Tab' || (e.key === 'Enter' && acSelectedIndex >= 0)) {
    if (acItems[acSelectedIndex]) {
      e.preventDefault();
      const { word } = getCompletions(dom.queryInput);
      acceptCompletion(dom.queryInput, acItems[acSelectedIndex], word);
      return true;
    }
  }
  if (e.key === 'Escape') { closeAutocomplete(); return true; }

  return false;
}

function getCompletions(inputEl) {
  const schema = buildSchema(state);
  return getCompletionsEngine(inputEl.value, inputEl.selectionStart, schema);
}

function renderItems() {
  if (!acDropdown) { return; }
  acDropdown.innerHTML = '';

  acItems.forEach((item, i) => {
    const div = document.createElement('div');
    div.className = 'ac-item' + (i === acSelectedIndex ? ' ac-item-active' : '');
    // Whole names (a table named after a long file name): the list is as wide
    // as they are, up to the window; longer ones end in … and show on hover
    const name = document.createElement('span');
    name.className = 'ac-name';
    name.textContent = item;
    div.title = item;
    div.appendChild(name);

    const kind = acKinds[item];
    if (kind) {
      const badge = document.createElement('span');
      badge.className = `ac-badge ac-badge-${kind}`;
      badge.textContent = kind;
      div.appendChild(badge);
    }

    div.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const { word } = getCompletions(dom.queryInput);
      acceptCompletion(dom.queryInput, item, word);
    });

    acDropdown.appendChild(div);
    // Keep the selected suggestion visible while moving with the arrow keys
    if (i === acSelectedIndex && typeof div.scrollIntoView === 'function') { div.scrollIntoView({ block: 'nearest' }); }
  });
}

function acceptCompletion(inputEl, item, currentWord) {
  const cursorPos = inputEl.selectionStart;
  const value = inputEl.value;
  const before = value.slice(0, cursorPos - currentWord.length);
  const after = value.slice(cursorPos);
  // A function gets its parentheses, with the cursor inside: lower(|)
  const isFunction = acKinds[item] === 'function' && !after.startsWith('(');
  const inserted = isFunction ? `${item}()` : `${item}${item.includes(' ') ? '' : ' '}`;

  inputEl.value = before + inserted + after;
  const newPos = before.length + inserted.length - (isFunction ? 1 : 0);
  inputEl.setSelectionRange(newPos, newPos);
  inputEl.focus();
  inputEl.dispatchEvent(new Event('input', { bubbles: true }));

  closeAutocomplete();
}
