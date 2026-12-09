/**
 * Webview: deleting a selection of rows larger than the rows loaded here.
 *
 * "Delete N rows" counted and deleted only the selected rows the grid held
 * (at most 20 blocks): of 5,000 rows selected with 2,000 loaded it offered
 * "Delete 2000 rows" and deleted those, leaving the others. The extension
 * now deletes such a selection: the rows displayed from the first selected
 * to the last, all of them.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

describe('Deleting a selection larger than the rows loaded', () => {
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
      selection: await import('../../media/src/ui/selection.js'),
      menu: await import('../../media/src/ui/context-menu.js'),
    };
    const loaded = 2000;
    mods.dataPage.applyDataPage({
      headers: ['id', 'name'], columnTypes: ['INTEGER', 'VARCHAR'],
      rows: Array.from({ length: loaded }, (_, r) => [String(r), `n${r}`]),
      rowids: Array.from({ length: loaded }, (_, r) => 100 + r),
      totalRows: 10_000, filteredRows: 10_000, delimiter: 'Comma', fileName: 'big.csv', fileSize: 0, tableName: 'big',
      sort: { columnIndex: -1, direction: 'none' }, filters: {}, searchTerm: '', isDirty: false,
    }, { setOriginalHeaders: true });
    mods.renderer.renderHeader();
    mods.renderer.renderRows();
  });

  /** Rows `from`..`to` selected by their numbers, then the menu of the first one's number. */
  function menuForRows(from, to) {
    const number = document.querySelector(`tr[data-row-index="${from}"] td.row-number`);
    mods.selection.handleRowNumberClick({ target: number, button: 0 });
    document.dispatchEvent(new window.Event('mouseup'));
    mods.selection.getSelection().endRow = to;
    return mods.menu.buildContextMenuItems({ target: number }).items;
  }
  const deleteItem = (items) => items.find(i => /^Delete/.test(i.label));

  it('rows not loaded among those selected: all of them are offered, the extension deletes the displayed rows', () => {
    const item = deleteItem(menuForRows(0, 4999));
    expect(item.label).toBe('Delete 5000 rows');
    item.action();
    expect(sent.at(-1)).toEqual({ type: 'deleteRows', startRow: 0, endRow: 4999 });
  });

  it('a selection within the rows loaded is deleted by their ids, as before', () => {
    const item = deleteItem(menuForRows(0, 2));
    expect(item.label).toBe('Delete 3 rows');
    item.action();
    expect(sent.at(-1)).toEqual({ type: 'deleteRows', rowids: [100, 101, 102] });
  });
});
