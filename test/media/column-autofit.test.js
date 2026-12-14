/**
 * Webview: double-click on a column's right border gives the column the width
 * of its longest value among the rows loaded (or of its header), at most the
 * view's.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

const CHAR = 7; // what the fake canvas measures per character
const PADDING = 24; // the cells' 12 px on each side
const BORDER = 2; // the cells' 1 px, and one to spare
const VIEW = 1000;
const ROW_NUMBER = 60;
const HEADER = 150; // where a header's last button ends

describe('Double-click on a column border', () => {
  let mods;
  let sent;
  let window;

  beforeEach(async () => {
    vi.resetModules();
    const dom = new JSDOM(`
      <style>th { padding: 0; } td { padding: 8px 12px; border-right: 1px solid red; }</style>
      <div id="app">
        <div id="tableContainer"><div class="table-wrapper" style="height:400px;overflow:auto">
          <table id="csvTable"><thead id="tableHeader"></thead><tbody id="tableBody"></tbody></table>
        </div></div>
        <div id="loadingContainer"></div><span id="stats"></span><input id="searchInput" />
      </div>`, { pretendToBeVisual: true });
    window = dom.window;
    global.window = window;
    global.document = window.document;
    global.HTMLElement = window.HTMLElement;
    global.Event = window.Event;
    global.getComputedStyle = window.getComputedStyle.bind(window);
    global.requestAnimationFrame = (cb) => setTimeout(cb, 0);
    window.HTMLCanvasElement.prototype.getContext = () => ({ measureText: (t) => ({ width: t.length * CHAR }) });
    sent = [];
    global.acquireVsCodeApi = () => ({ postMessage: (m) => sent.push(m), getState: () => undefined, setState: () => {} });
    mods = {
      dataPage: await import('../../media/src/data/data-page.js'),
      renderer: await import('../../media/src/ui/renderer.js'),
      resize: await import('../../media/src/ui/resize.js'),
      header: await import('../../media/src/shared/bind-header.js'),
      state: await import('../../media/src/core/state.js'),
    };
    mods.header.bindHeaderInteractions(document.getElementById('tableHeader'), {
      state: mods.state.state, sendMessage: (m) => sent.push(m), initResize: mods.resize.initResize,
      autoFitColumn: mods.resize.autoFitColumn, handleSelectAll() {}, handleHeaderClickForSelection() {}, openFilterDropdown() {},
    });
  });

  function show(values, { type = 'VARCHAR', nested } = {}) {
    mods.dataPage.applyDataPage({
      headers: ['a', 'b'], columnTypes: ['VARCHAR', type],
      rows: values.map(v => ['x', v]), rowids: values.map((_, i) => i), nested,
      totalRows: values.length, filteredRows: values.length, delimiter: 'Comma', fileName: 'a.csv', fileSize: 0, tableName: 'a',
      sort: { columnIndex: -1, direction: 'none' }, filters: {}, searchTerm: '', isDirty: false,
    }, { setOriginalHeaders: true });
    mods.renderer.renderHeader();
    mods.renderer.renderRows();
    const wrapper = document.querySelector('.table-wrapper');
    Object.defineProperty(wrapper, 'clientWidth', { value: VIEW, configurable: true });
    document.querySelectorAll('.row-number-header').forEach(th => { Object.defineProperty(th, 'offsetWidth', { value: ROW_NUMBER }); });
    document.querySelectorAll('#tableHeader .profile-btn').forEach(b => { b.getBoundingClientRect = () => ({ right: HEADER }); });
  }
  const border = (row, i) => document.querySelector(`#tableHeader ${row} th[data-column-index="${i}"] .resize-handle`);
  function doubleClick(row = 'tr:last-child', i = 1) {
    border(row, i).dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
  }
  const width = (i = 1) => parseFloat(document.querySelector(`#tableHeader tr:last-child th[data-column-index="${i}"]`).style.width);

  it('as wide as its longest value, rows loaded but out of view too; the other columns as they were', () => {
    const before = () => document.querySelector('#tableHeader tr:last-child th[data-column-index="0"]').style.width;
    show([...Array(500).fill('short'), 'v'.repeat(60)]);
    const other = before();
    doubleClick();
    expect(width()).toBe(60 * CHAR + PADDING + BORDER);
    expect(before()).toBe(other);
    expect(document.querySelector('td.editable-cell[data-column-index="1"]').style.width).toBe(`${width()}px`);
    expect(sent).toEqual([]); // nothing sorted
  });

  it('short values: as wide as the header with its buttons (a wide column shrinks)', () => {
    show(['v'.repeat(100)]);
    doubleClick();
    expect(width()).toBeGreaterThan(700);
    show(['1', '2']);
    doubleClick();
    expect(width()).toBe(HEADER);
  });

  it('very long values: no wider than the view beside the row numbers', () => {
    show(['v'.repeat(400)]);
    doubleClick();
    expect(width()).toBe(VIEW - ROW_NUMBER);
  });

  it('the border in the letters row does the same', () => {
    show(['v'.repeat(60)]);
    doubleClick('.column-select-row');
    expect(width()).toBe(60 * CHAR + PADDING + BORDER);
  });

  it('a nested value: as it is shown, and line breaks as the one space the cell shows', () => {
    show(['{a=1}'], { type: 'STRUCT(a VARCHAR)', nested: { 1: [JSON.stringify({ a: 'v'.repeat(40) })] } });
    const shown = document.querySelector('td.editable-cell[data-column-index="1"]').textContent;
    doubleClick();
    expect(width()).toBe(shown.length * CHAR + PADDING + BORDER);
    show([`${'v'.repeat(30)}\r\n   ${'w'.repeat(30)}`]);
    doubleClick();
    expect(width()).toBe(61 * CHAR + PADDING + BORDER);
  });
});
