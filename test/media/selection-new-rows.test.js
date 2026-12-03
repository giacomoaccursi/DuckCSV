/**
 * Webview: the selection when other rows are shown.
 *
 * The selection (and its statistics) outlived the rows it was made on: with
 * columns 3–5 of the file selected, running "select accounts from …" kept
 * them selected on a one-column result (Cmd+C copied empty columns with empty
 * headers), and after a sort or a filter the sum and average shown were still
 * those of the rows selected before. Other columns (a query's result, back to
 * the table): the selection goes. The same columns (sorted, filtered,
 * searched, rows added or removed): it stays where it is, as in a
 * spreadsheet, within the rows there are, a whole column still whole; its
 * statistics are computed again.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

describe('The selection when other rows are shown', () => {
  let mods;
  let changes;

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
      bus: await import('../../media/src/core/event-bus.js'),
      selection: await import('../../media/src/ui/selection.js'),
      dataPage: await import('../../media/src/data/data-page.js'),
    };
    changes = 0;
    mods.bus.on('selection:changed', () => { changes++; });
  });

  function show(headers, rows, extra = {}) {
    mods.dataPage.applyDataPage({
      headers, columnTypes: headers.map(() => 'DOUBLE'),
      rows: Array.from({ length: rows }, (_, r) => headers.map((_, c) => String(r * 10 + c))),
      rowids: Array.from({ length: rows }, (_, r) => r),
      totalRows: rows, filteredRows: rows, delimiter: 'Comma', fileName: 'prova.parquet', fileSize: 0, tableName: 'prova',
      sort: { columnIndex: -1, direction: 'none' }, filters: {}, searchTerm: '', isDirty: false, ...extra,
    }, { setOriginalHeaders: true });
  }

  const FILE = ['id', 'a', 'b', 'c', 'd', 'e'];
  const selectColumns = (from, to) => {
    mods.selection.handleHeaderClickForSelection(from, {});
    mods.selection.getSelection().endCol = to;
    document.dispatchEvent(new window.Event('mouseup'));
  };

  it('a query with other columns: the selection goes (and its statistics with it)', () => {
    show(FILE, 20);
    selectColumns(3, 5);
    changes = 0;
    show(['accounts'], 20, { isQueryResult: true });
    expect(mods.selection.getSelection()).toBeNull();
    expect(changes).toBeGreaterThan(0);
  });

  it('back to the table from a query with the same columns: the selection goes too (other rows)', () => {
    show(FILE, 20, { isQueryResult: true });
    mods.selection.selectCell(2, 1);
    show(FILE, 20);
    expect(mods.selection.getSelection()).toBeNull();
  });

  it('sorted: the selection stays where it is, its statistics computed again', () => {
    show(FILE, 20);
    mods.selection.selectCell(2, 1);
    mods.selection.getSelection().endRow = 6;
    changes = 0;
    show(FILE, 20, { sort: { columnIndex: 1, direction: 'desc' } });
    expect(mods.selection.getSelection()).toMatchObject({ startRow: 2, endRow: 6, startCol: 1, endCol: 1 });
    expect(changes).toBeGreaterThan(0);
  });

  it('filtered to fewer rows: within the rows there are; a whole column stays whole when they come back', () => {
    show(FILE, 20);
    mods.selection.selectCell(5, 1);
    mods.selection.getSelection().endRow = 15;
    show(FILE, 8, { filters: { 2: ['x'] } });
    expect(mods.selection.getSelection()).toMatchObject({ startRow: 5, endRow: 7 });

    selectColumns(2, 2);
    show(FILE, 20); // filter cleared
    expect(mods.selection.getSelection()).toMatchObject({ startRow: 0, endRow: 19, startCol: 2, endCol: 2 });
  });

  it('nothing left to select (no rows): the selection goes', () => {
    show(FILE, 20);
    mods.selection.selectCell(1, 1);
    show(FILE, 0, { searchTerm: 'nothing' });
    expect(mods.selection.getSelection()).toBeNull();
  });

  it('rows deleted: within the rows left, statistics computed again', () => {
    show(FILE, 20);
    mods.selection.selectCell(10, 2);
    mods.selection.getSelection().endRow = 19;
    changes = 0;
    mods.dataPage.onRowMutation({ totalRows: 12, filteredRows: 12 });
    expect(mods.selection.getSelection()).toMatchObject({ startRow: 10, endRow: 11 });
    expect(changes).toBeGreaterThan(0);
  });
});
