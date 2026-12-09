/**
 * Webview: "Copy cell" in the context menus. A page carries only the start of
 * a long value; every menu copies the whole value, read by the extension.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { CELL_TEXT_LIMIT } from '../../media/src/core/constants.js';

describe('Copy cell in the context menus', () => {
  let mods;
  let sent;

  beforeEach(async () => {
    vi.resetModules();
    const dom = new JSDOM(`
      <div id="app">
        <div id="tableContainer"><div class="table-wrapper" style="height:400px;overflow:auto">
          <table><thead id="tableHeader"></thead><tbody id="tableBody"></tbody></table>
        </div></div>
        <div id="loadingContainer"></div><span id="stats"></span><input id="searchInput" />
      </div>`, { pretendToBeVisual: true });
    global.window = dom.window;
    global.document = dom.window.document;
    global.HTMLElement = dom.window.HTMLElement;
    global.Event = dom.window.Event;
    global.requestAnimationFrame = (cb) => setTimeout(cb, 0);
    sent = [];
    global.acquireVsCodeApi = () => ({ postMessage: (m) => sent.push(m), getState: () => undefined, setState: () => {} });
    mods = {
      dataPage: await import('../../media/src/data/data-page.js'),
      renderer: await import('../../media/src/ui/renderer.js'),
      menu: await import('../../media/src/ui/context-menu.js'),
    };
  });

  // As the extension sends it: one character more than the limit
  const LONG = 'a'.repeat(CELL_TEXT_LIMIT + 1);
  function show(extra = {}) {
    mods.dataPage.applyDataPage({
      headers: ['note', 'id'],
      columnTypes: ['VARCHAR', 'INTEGER'],
      rows: [[LONG, '1'], ['short', '2']],
      rowids: [10, 11],
      totalRows: 2, filteredRows: 2, delimiter: 'Comma', fileName: 'big.csv', fileSize: 0, tableName: 'big',
      sort: { columnIndex: -1, direction: 'none' }, filters: {}, searchTerm: '', isDirty: false, ...extra,
    }, { setOriginalHeaders: true });
    mods.renderer.renderHeader();
    mods.renderer.renderRows();
  }
  const cell = (rowid, col) => document.querySelector(`td.editable-cell[data-rowid="${rowid}"][data-column-index="${col}"]`);
  const rowNumber = (rowid) => document.querySelector(`tr[data-rowid="${rowid}"] td.row-number`);
  function copyFrom(items) {
    items.find(i => i.label === 'Copy cell').action();
    return sent.at(-1);
  }
  const WHOLE = { type: 'copyCells', rowids: [10], columns: [0], header: false, delimiter: ',' };

  it('the workspace: a shortened cell is copied whole', () => {
    show();
    const menu = mods.menu.buildWorkspaceContextMenuItems({ target: cell(10, 0) });
    expect(copyFrom(menu.items)).toEqual(WHOLE);
  });

  it('the workspace: a short cell is copied here', () => {
    show();
    const menu = mods.menu.buildWorkspaceContextMenuItems({ target: cell(11, 0) });
    expect(copyFrom(menu.items)).toEqual({ type: 'copyToClipboard', text: 'short' });
  });

  it('the workspace: no menu outside the cells', () => {
    show();
    expect(mods.menu.buildWorkspaceContextMenuItems({ target: rowNumber(10) })).toBeNull();
  });

  it('a read-only file: the row number\'s menu copies its shortened cell whole', () => {
    document.body.dataset.readonly = 'true';
    show();
    const menu = mods.menu.buildContextMenuItems({ target: rowNumber(10) });
    expect(copyFrom(menu.items)).toEqual(WHOLE);
  });

  it('a query result: the row number\'s menu copies its shortened cell whole', () => {
    show({ isQueryResult: true });
    const menu = mods.menu.buildContextMenuItems({ target: rowNumber(10) });
    expect(copyFrom(menu.items)).toEqual(WHOLE);
  });
});
