/**
 * Webview: copying a selection larger than the rows loaded here.
 *
 * The grid holds the rows around those shown (at most 20 blocks of 2000):
 * copying a whole column of a large file put on the clipboard only the rows
 * loaded, with no word of the others (a selection of 10,000 rows of which
 * 2,000 were loaded copied 2,000). The extension copies such a selection:
 * the rows displayed from the first selected to the last, all of them.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

describe('Copying a selection larger than the rows loaded', () => {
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
    };
    // 10,000 rows; the first block of 2000 loaded
    const loaded = 2000;
    mods.dataPage.applyDataPage({
      headers: ['id', 'name'], columnTypes: ['INTEGER', 'VARCHAR'],
      rows: Array.from({ length: loaded }, (_, r) => [String(r), `n${r}`]),
      rowids: Array.from({ length: loaded }, (_, r) => r),
      totalRows: 10_000, filteredRows: 10_000, delimiter: 'Comma', fileName: 'big.csv', fileSize: 0, tableName: 'big',
      sort: { columnIndex: -1, direction: 'none' }, filters: {}, searchTerm: '', isDirty: false,
    }, { setOriginalHeaders: true });
    mods.renderer.renderHeader();
    mods.renderer.renderRows();
  });

  function copy(fromRow, fromCol, toRow, toCol) {
    mods.selection.selectCell(fromRow, fromCol);
    Object.assign(mods.selection.getSelection(), { endRow: toRow, endCol: toCol });
    mods.selection.handleCopyShortcut({ preventDefault() {}, target: document.body, key: 'c', metaKey: true, ctrlKey: true });
    return sent.at(-1);
  }

  it('rows not loaded among those selected: the extension copies the displayed rows, all of them', () => {
    expect(copy(0, 1, 9999, 1)).toEqual({ type: 'copyCells', startRow: 0, endRow: 9999, columns: [1], header: true, delimiter: ',' });
  });

  it('a selection within the rows loaded is copied here, as before', () => {
    const m = copy(0, 0, 2, 1);
    expect(m).toEqual({ type: 'copyToClipboard', text: 'id,name\n0,n0\n1,n1\n2,n2' });
  });
});
