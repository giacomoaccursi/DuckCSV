/**
 * Webview: the end of the grid says so. Scrolled to the bottom, the last row
 * was just the last row: nothing told that there were no more (or that a
 * filter hid others).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

describe('The end of the grid', () => {
  let mods;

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
    global.acquireVsCodeApi = () => ({ postMessage: () => {}, getState: () => undefined, setState: () => {} });
    mods = {
      dataPage: await import('../../media/src/data/data-page.js'),
      renderer: await import('../../media/src/ui/renderer.js'),
    };
  });

  function show(extra = {}) {
    mods.dataPage.applyDataPage({
      headers: ['id', 'name'], columnTypes: ['INTEGER', 'VARCHAR'],
      rows: [['1', 'Ann'], ['2', 'Bob'], ['3', 'Cy']], rowids: [0, 1, 2],
      totalRows: 3, filteredRows: 3, delimiter: 'Comma', fileName: 'people.csv', fileSize: 0, tableName: 'people',
      sort: { columnIndex: -1, direction: 'none' }, filters: {}, searchTerm: '', isDirty: false, ...extra,
    }, { setOriginalHeaders: true });
    mods.renderer.renderHeader();
    mods.renderer.renderRows();
  }
  const end = () => document.querySelector('#tableBody tr.grid-end');

  it('after the last row: the end of the file, and how many rows it has', () => {
    show();
    const body = document.getElementById('tableBody');
    expect(body.lastElementChild).toBe(end());
    expect(end().textContent).toBe('End of file · 3 rows');
    // across every column, row number included
    expect(end().firstElementChild.colSpan).toBe(3);
  });

  it('a filter or a search on: how many rows of the file are shown', () => {
    show({ rows: [['1', 'Ann']], rowids: [0], filteredRows: 1, searchTerm: 'ann' });
    expect(end().textContent).toBe('End · 1 of 3 rows shown');
  });

  it('a query result: the end of the result', () => {
    show({ isQueryResult: true, totalRows: 1200, filteredRows: 1200 });
    expect(end().textContent).toBe('End of the query result · 1,200 rows');
  });

  it('rows deleted: the count follows', () => {
    show();
    mods.dataPage.onRowMutation({ totalRows: 2, filteredRows: 2, filters: {}, searchTerm: '' });
    mods.renderer.getScroller().update(2);
    expect(end().textContent).toBe('End of file · 2 rows');
    expect(document.getElementById('tableBody').lastElementChild).toBe(end());
  });

  it('one row: "row"', () => {
    show({ rows: [['1', 'Ann']], rowids: [0], totalRows: 1, filteredRows: 1 });
    expect(end().textContent).toBe('End of file · 1 row');
  });
});
