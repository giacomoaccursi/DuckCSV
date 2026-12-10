/**
 * Save, Undo and Redo from the keyboard (Ctrl on Windows and Linux, ⌘ on macOS).
 */

import { sendMessage } from '../core/messaging.js';

/** Typing in a text field: its own undo and redo (the browser's) are the ones meant. */
function isTyping(target) {
  const tag = target?.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || !!target?.isContentEditable;
}

/**
 * Ctrl/⌘ S saves, Ctrl/⌘ Shift S saves as; Ctrl/⌘ Z undoes, Ctrl/⌘ Shift Z
 * and Ctrl Y (Windows) redo the table's edits — not while typing in the query
 * bar or the search box: Z there undid the table's last edit, not the typing.
 */
export function handleEditShortcut(e) {
  if (!(e.metaKey || e.ctrlKey)) { return; }
  const key = e.key.toLowerCase();
  if (key === 's') {
    e.preventDefault();
    sendMessage({ type: e.shiftKey ? 'saveAs' : 'save' });
    return;
  }
  if (isTyping(e.target)) { return; }
  if (key === 'z') {
    e.preventDefault();
    sendMessage({ type: e.shiftKey ? 'redo' : 'undo' });
  } else if (key === 'y' && e.ctrlKey) {
    e.preventDefault();
    sendMessage({ type: 'redo' });
  }
}
