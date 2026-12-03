/**
 * Webview: column widths.
 *
 * Widths were kept by position: widening the only column of a query's
 * result ("select accounts from prova") and then clearing the query left the
 * file's first column (something else entirely) that wide. A width belongs
 * to its column, by name; the file's columns and a query's result have their
 * own (the result is another table): clearing the query gives the file its
 * widths back, a column added or removed moves no width onto another.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

describe('Column widths', () => {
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
      resize: await import('../../media/src/ui/resize.js'),
    };
  });

  const frame = () => new Promise(resolve => setTimeout(resolve, 5));

  async function show(headers, extra = {}) {
    mods.dataPage.applyDataPage({
      headers,
      columnTypes: headers.map(() => 'VARCHAR'),
      rows: [headers.map(h => `${h} 1`), headers.map(h => `${h} 2`)],
      rowids: [1, 2],
      totalRows: 2, filteredRows: 2, delimiter: 'Comma', fileName: 'prova.parquet', fileSize: 0, tableName: 'prova',
      sort: { columnIndex: -1, direction: 'none' }, filters: {}, searchTerm: '', isDirty: false, ...extra,
    }, { setOriginalHeaders: true });
    mods.renderer.renderHeader();
    mods.renderer.renderRows();
    await frame(); // widths are fixed after the browser lays the grid out
  }

  const header = (i) => document.querySelector(`#tableHeader tr:last-child th[data-column-index="${i}"]`);
  const cells = (i) => [...document.querySelectorAll(`td.editable-cell[data-column-index="${i}"]`)];
  const widths = () => [...document.querySelectorAll('#tableHeader tr:last-child th.sortable-header')].map(th => th.style.width);

  /** Drag the right border of column i by dx pixels. */
  function widen(i, dx) {
    const handle = header(i).querySelector('.resize-handle');
    mods.resize.initResize({ target: handle, pageX: 100, preventDefault() {}, stopPropagation() {} });
    const move = new window.Event('mousemove');
    move.pageX = 100 + dx;
    document.dispatchEvent(move);
    document.dispatchEvent(new window.Event('mouseup'));
  }

  it('widening a query result\'s column, then clearing the query: the file\'s columns are as they were', async () => {
    await show(['id', 'name', 'accounts']);
    const before = widths();
    await show(['accounts'], { isQueryResult: true });
    widen(0, 300);
    expect(header(0).style.width).toBe('300px');
    expect(cells(0).every(td => td.style.width === '300px')).toBe(true);

    await show(['id', 'name', 'accounts']); // query cleared
    expect(widths()).toEqual(before);
    expect(cells(0).every(td => td.style.width !== '300px')).toBe(true);
  });

  it('the query result keeps its own widths when it is shown again (re-sorted, run again)', async () => {
    await show(['id', 'name', 'accounts']);
    await show(['accounts'], { isQueryResult: true });
    widen(0, 300);
    await show(['accounts'], { isQueryResult: true, sort: { columnIndex: 0, direction: 'asc' } });
    expect(header(0).style.width).toBe('300px');
  });

  it('a column added before another: each width stays with its column', async () => {
    await show(['id', 'name', 'accounts']);
    widen(1, 250); // "name"
    await show(['id', 'added', 'name', 'accounts']);
    expect(header(2).style.width).toBe('250px'); // still "name"
    expect(header(1).style.width).not.toBe('250px');
    expect(cells(2).every(td => td.style.width === '250px')).toBe(true);
    expect(cells(1).every(td => td.style.width !== '250px')).toBe(true);
  });

  it('a column removed: the next one doesn\'t take its width', async () => {
    await show(['id', 'name', 'accounts']);
    widen(0, 280); // "id"
    await show(['name', 'accounts']);
    expect(header(0).style.width).not.toBe('280px');
    expect(cells(0).every(td => td.style.width !== '280px')).toBe(true);
  });
});
