/**
 * Webview: "Insert row above/below" is disabled (with an explanation) while
 * the grid is sorted, filtered or searched, and enabled in the file order.
 * A disabled menu item can't be triggered.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

describe('Context menu: insert row at a position', () => {
  let mods;
  let sent;

  beforeEach(async () => {
    vi.resetModules();
    const dom = new JSDOM('<table><tbody><tr data-rowid="7"><td class="row-number">1</td><td class="editable-cell" data-rowid="7" data-column-index="0">x</td></tr></tbody></table>');
    global.window = dom.window;
    global.document = dom.window.document;
    global.HTMLElement = dom.window.HTMLElement;
    sent = [];
    global.acquireVsCodeApi = () => ({ postMessage: (m) => sent.push(m), getState: () => undefined, setState: () => {} });
    mods = {
      menu: await import('../../media/src/ui/context-menu.js'),
      ui: await import('../../media/src/ui/ui.js'),
      state: (await import('../../media/src/core/state.js')).state,
    };
    mods.state.sort = { columnIndex: -1, direction: 'none' };
    mods.state.filters = {};
    mods.state.searchTerm = '';
  });

  const rowMenu = () => mods.menu.buildContextMenuItems({ target: document.querySelector('td.row-number') }).items;
  const insertItems = () => rowMenu().filter(i => /^Insert row/.test(i.label));

  it('enabled in the file order', () => {
    expect(insertItems().map(i => i.disabled)).toEqual([false, false]);
  });

  for (const [label, setup] of [
    ['a sort', (s) => { s.sort = { columnIndex: 0, direction: 'asc' }; }],
    ['a filter', (s) => { s.filters = { 0: ['x'] }; }],
    ['a search', (s) => { s.searchTerm = 'x'; }],
  ]) {
    it(`disabled with ${label}, with an explanation`, () => {
      setup(mods.state);
      for (const item of insertItems()) {
        expect(item.disabled).toBe(true);
        expect(item.title).toMatch(/sort, filters and search/);
      }
    });
  }

  it('an empty filter list does not count as a filter', () => {
    mods.state.filters = { 0: [] };
    expect(insertItems().map(i => i.disabled)).toEqual([false, false]);
  });

  it('a disabled item renders as disabled and does nothing when clicked', () => {
    mods.state.sort = { columnIndex: 0, direction: 'desc' };
    mods.ui.showContextMenu(0, 0, rowMenu());
    const buttons = [...document.querySelectorAll('.context-menu-item')];
    const insert = buttons.find(b => b.textContent === 'Insert row above');
    expect(insert.disabled).toBe(true);
    insert.click();
    expect(sent).toEqual([]);
    const del = buttons.find(b => b.textContent === 'Delete row');
    expect(del.disabled).toBe(false);
  });
});
