/**
 * Webview: where the grid is scrolled when other rows are shown. A query run
 * from the bottom of a table showed its result there too: its first rows
 * were out of view. Other rows (a query's result, back to the table, another
 * table) start at the top; the same ones sent again stay where they are.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

describe('The scroll position when other rows are shown', () => {
  let mods;
  let wrapper;

  beforeEach(async () => {
    vi.resetModules();
    const dom = new JSDOM(`
      <div id="app">
        <div id="tableContainer"><div class="table-wrapper" style="height:400px;overflow:auto">
          <table><thead id="tableHeader"></thead><tbody id="tableBody"></tbody></table>
        </div></div>
        <div id="loadingContainer"></div><span id="stats"></span><input id="searchInput" /><span id="queryTimer"></span>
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
      query: await import('../../media/src/query/query.js'),
      timer: await import('../../media/src/query/query-timer.js'),
      bus: await import('../../media/src/core/event-bus.js'),
    };
    mods.bus.on('data:pageApplied', () => { mods.renderer.renderHeader(); mods.renderer.renderRows(); });
    wrapper = document.querySelector('.table-wrapper');
    show();
    wrapper.scrollTop = 20_000;
    wrapper.scrollLeft = 300;
  });

  afterEach(() => { mods.timer.clearQueryTimer(); });

  function show(extra = {}) {
    const headers = extra.headers ?? ['id', 'name'];
    mods.dataPage.applyDataPage({
      headers, columnTypes: headers.map(() => 'VARCHAR'),
      rows: Array.from({ length: 1000 }, (_, r) => headers.map(h => `${h} ${r}`)),
      rowids: Array.from({ length: 1000 }, (_, r) => r),
      totalRows: 1000, filteredRows: 1000, delimiter: 'Comma', fileName: 'people.csv', fileSize: 0, tableName: 'people',
      sort: { columnIndex: -1, direction: 'none' }, filters: {}, searchTerm: '', isDirty: false, ...extra,
    }, { setOriginalHeaders: true });
  }
  function run(extra = {}) {
    mods.query.setQueryRunning(true);
    show({ isQueryResult: true, ...extra });
  }
  const firstRow = () => Number(document.querySelector('#tableBody tr[data-row-index]').dataset.rowIndex);

  it("a query run from the bottom of the table: its result from the first row and column", () => {
    run({ headers: ['city'] });
    expect([wrapper.scrollTop, wrapper.scrollLeft]).toEqual([0, 0]);
    expect(firstRow()).toBe(0);
  });

  it('another query with the same columns: from the first row, on the columns looked at', () => {
    run();
    wrapper.scrollTop = 15_000;
    wrapper.scrollLeft = 200;
    run();
    expect([wrapper.scrollTop, wrapper.scrollLeft]).toEqual([0, 200]);
    expect(firstRow()).toBe(0);
  });

  it('the query cleared: the table from its first row', () => {
    run();
    wrapper.scrollTop = 15_000;
    show();
    expect(wrapper.scrollTop).toBe(0);
  });

  it('the same rows sent again (a result sorted, a table saved): the view stays', () => {
    show();
    expect([wrapper.scrollTop, wrapper.scrollLeft]).toEqual([20_000, 300]);
    run();
    wrapper.scrollTop = 15_000;
    show({ isQueryResult: true, sort: { columnIndex: 0, direction: 'asc' } });
    expect(wrapper.scrollTop).toBe(15_000);
  });
});
