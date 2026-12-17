/**
 * Keyboard shortcuts overlay — shows available shortcuts on button click.
 */

import { IS_MAC } from '../core/platform.js';

const MOD = IS_MAC ? '⌘' : 'Ctrl';
const SHIFT = IS_MAC ? '⇧' : 'Shift';

const SHORTCUTS = [
  { keys: `${MOD} S`, desc: 'Save' },
  { keys: `${MOD} ${SHIFT} S`, desc: 'Save As (choose format)' },
  { keys: `${MOD} Z`, desc: 'Undo' },
  { keys: `${MOD} ${SHIFT} Z`, desc: 'Redo' },
  // Windows' own redo (see edit-shortcuts.js)
  ...(IS_MAC ? [] : [{ keys: 'Ctrl Y', desc: 'Redo' }]),
  { keys: `${MOD} C`, desc: 'Copy selection' },
  { keys: `${MOD} V`, desc: 'Paste cells from the selected one (one value fills the selection)' },
  { keys: '↑ ↓ ← → Tab', desc: 'Navigate cells' },
  { keys: 'Enter', desc: 'Edit cell (a list, struct or map: inspect it)' },
  { keys: 'Enter  Tab', desc: 'Confirm the edit' },
  { keys: 'Esc', desc: 'Cancel the edit, close the inspector' },
  { keys: `${MOD} Enter`, desc: 'Run query inline' },
  { keys: `${MOD} ${SHIFT} Enter`, desc: 'Run query in side panel' },
  { keys: 'Enter', desc: 'New line in query bar' },
  { keys: 'Esc', desc: 'Clear the query and its result (in the query bar)' },
  { keys: 'Double-click cell', desc: 'Edit cell' },
  { keys: 'Double-click header', desc: 'Insert column in query' },
  { keys: 'Double-click column border', desc: 'Fit the column to its content' },
];

/** A JSON file's tree (media/src/json/json-tree.js). */
const TREE_SHORTCUTS = [
  { keys: '↑ ↓  Home End', desc: 'Move' },
  { keys: '→ ←', desc: 'Open, close (or go to the list or object it is in)' },
  { keys: 'Enter', desc: 'Edit a value; open or close a list or object' },
  { keys: 'F2  Double-click', desc: 'Edit the value' },
  { keys: `${SHIFT} F2  Double-click key`, desc: 'Rename the key' },
  { keys: 'Enter  Tab  Esc', desc: 'Apply, apply and edit the next value, cancel' },
  { keys: 'Delete  −', desc: 'Delete the value (− on its row; Undo puts it back)' },
  { keys: '+', desc: 'On a list or object: add an item or a key, typed in its own row' },
  { keys: 'Right-click', desc: 'Edit as JSON, insert before or after, duplicate, show as table' },
  { keys: '*', desc: 'Open everything below the value selected' },
  { keys: `${MOD} C`, desc: 'Copy the value' },
  { keys: `${IS_MAC ? '⌥' : 'Alt'} T`, desc: 'Switch between the tree and the table' },
  { keys: `${MOD} S  ${MOD} Z  ${MOD} ${SHIFT} Z`, desc: 'Save, undo, redo (the tree and the table alike)' },
];

/** A JSON file's grid (media/src/json/json-grid.js). */
const GRID_SHORTCUTS = [
  { keys: '↑ ↓ ← →', desc: 'Move between cells (→ ← into and out of one opened)' },
  { keys: 'Enter  Space', desc: 'Open or close a list or object; Enter edits a value' },
  { keys: 'F2  Double-click', desc: 'Edit the value (a list or object: as JSON)' },
  { keys: 'Enter  Tab  Esc', desc: 'Apply, apply and edit the next cell, cancel' },
  { keys: 'Delete', desc: 'Delete the item, or the key of the cell (Undo puts it back)' },
  { keys: 'Double-click header', desc: 'Rename the key in every item' },
  { keys: 'Right-click', desc: 'Insert above or below, duplicate, a key in every item, edit as JSON' },
  { keys: '*', desc: 'Open what is in the cell selected, a few levels down' },
];

let overlay = null;

export function bindShortcutsButton() {
  const btn = document.getElementById('shortcutsBtn');
  if (!btn) { return; }

  btn.addEventListener('click', () => {
    if (overlay) { closeOverlay(); return; }
    showOverlay();
  });
}

function showOverlay() {
  overlay = document.createElement('div');
  overlay.className = 'shortcuts-overlay';

  const title = document.createElement('div');
  title.className = 'shortcuts-title';
  title.textContent = 'Keyboard Shortcuts';
  overlay.appendChild(title);

  // A JSON file: the tree's keys, then the table's
  const json = !!document.getElementById('jsonTree');
  if (json) { appendList(overlay, 'Tree', TREE_SHORTCUTS); appendList(overlay, 'Grid', GRID_SHORTCUTS); }
  appendList(overlay, json ? 'Table' : '', SHORTCUTS);
  document.body.appendChild(overlay);

  // Close on click outside
  setTimeout(() => {
    document.addEventListener('mousedown', handleOutsideClick);
  }, 0);
}

function appendList(parent, heading, shortcuts) {
  if (heading) {
    const section = document.createElement('div');
    section.className = 'shortcuts-section';
    section.textContent = heading;
    parent.appendChild(section);
  }
  const list = document.createElement('div');
  list.className = 'shortcuts-list';

  for (const { keys, desc } of shortcuts) {
    const row = document.createElement('div');
    row.className = 'shortcuts-row';

    const keysEl = document.createElement('span');
    keysEl.className = 'shortcuts-keys';
    keysEl.textContent = keys;

    const descEl = document.createElement('span');
    descEl.className = 'shortcuts-desc';
    descEl.textContent = desc;

    row.appendChild(keysEl);
    row.appendChild(descEl);
    list.appendChild(row);
  }

  parent.appendChild(list);
}

function closeOverlay() {
  if (overlay) { overlay.remove(); overlay = null; }
  document.removeEventListener('mousedown', handleOutsideClick);
}

function handleOutsideClick(e) {
  if (overlay && !overlay.contains(e.target) && !e.target.closest('#shortcutsBtn')) {
    closeOverlay();
  }
}
