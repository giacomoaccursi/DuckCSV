/**
 * Webview: Save, Undo and Redo from the keyboard. Ctrl/⌘ Z typed in the query
 * bar or the search box undid the table's last edit instead of the typing
 * (the browser's own undo of the text). Ctrl Y redoes, as Windows has it.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

describe('Save, Undo and Redo from the keyboard', () => {
  let sent;
  let mods;

  beforeEach(async () => {
    vi.resetModules();
    const dom = new JSDOM(`<textarea id="queryInput"></textarea><input id="searchInput" /><table><tbody><tr><td id="cell">x</td></tr></tbody></table>`);
    global.window = dom.window;
    global.document = dom.window.document;
    sent = [];
    global.acquireVsCodeApi = () => ({ postMessage: (m) => sent.push(m), getState: () => undefined, setState: () => {} });
    mods = await import('../../media/src/ui/edit-shortcuts.js');
  });

  /** Press `key` with the modifiers on `target`; returns whether the browser's own action was stopped. */
  function press(key, { target = document.body, ctrl = false, meta = false, shift = false } = {}) {
    let prevented = false;
    mods.handleEditShortcut({ key, target, ctrlKey: ctrl, metaKey: meta, shiftKey: shift, preventDefault() { prevented = true; } });
    return prevented;
  }
  const types = () => sent.map(m => m.type);

  it('on the grid: Ctrl/⌘ Z undoes, Ctrl/⌘ Shift Z and Ctrl Y redo', () => {
    press('z', { ctrl: true });
    press('z', { meta: true });
    press('Z', { meta: true, shift: true });
    press('y', { ctrl: true });
    expect(types()).toEqual(['undo', 'undo', 'redo', 'redo']);
  });

  it.each(['queryInput', 'searchInput'])('typing in %s: undo and redo are the text\'s, not the table\'s', (id) => {
    const target = document.getElementById(id);
    expect(press('z', { ctrl: true, target })).toBe(false);
    expect(press('z', { meta: true, shift: true, target })).toBe(false);
    expect(press('y', { ctrl: true, target })).toBe(false);
    expect(sent).toEqual([]);
  });

  it('Save and Save As work from anywhere, typing included', () => {
    expect(press('s', { ctrl: true, target: document.getElementById('queryInput') })).toBe(true);
    press('S', { meta: true, shift: true });
    expect(types()).toEqual(['save', 'saveAs']);
  });

  it('other keys are left alone', () => {
    expect(press('c', { ctrl: true })).toBe(false);
    expect(press('z')).toBe(false);
    expect(sent).toEqual([]);
  });
});
