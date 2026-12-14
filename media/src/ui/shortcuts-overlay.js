/**
 * Keyboard shortcuts overlay — shows available shortcuts on button click.
 */

// The webview accepts both ⌘ and Ctrl: show the keys of this platform
const IS_MAC = /Mac|iPhone|iPad/i.test(navigator.userAgent);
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

let overlay = null;

/** The toolbar's tooltips are written with Cmd: name Ctrl where that is the key. */
function showPlatformKeys() {
  if (IS_MAC) { return; }
  for (const el of document.querySelectorAll('[data-tooltip*="Cmd+"]')) {
    el.dataset.tooltip = el.dataset.tooltip.replace('Cmd+', 'Ctrl+');
  }
}

export function bindShortcutsButton() {
  showPlatformKeys();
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

  const list = document.createElement('div');
  list.className = 'shortcuts-list';

  for (const { keys, desc } of SHORTCUTS) {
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

  overlay.appendChild(list);
  document.body.appendChild(overlay);

  // Close on click outside
  setTimeout(() => {
    document.addEventListener('mousedown', handleOutsideClick);
  }, 0);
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
