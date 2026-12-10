/**
 * Webview: a drag released outside the window. Dragging a column's border (or
 * row numbers) beyond the edge of the screen and letting go there, the
 * webview never heard the button go up: back over the grid, the border still
 * followed the pointer until the next click. A move with no button pressed
 * ends the drag.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

describe('A drag released outside the window', () => {
  let mods;
  let window;

  beforeEach(async () => {
    vi.resetModules();
    const dom = new JSDOM(`
      <div id="app">
        <div id="tableContainer"><div class="table-wrapper" style="height:400px;overflow:auto">
          <table id="csvTable"><thead id="tableHeader"></thead><tbody id="tableBody"></tbody></table>
        </div></div>
        <div id="loadingContainer"></div><span id="stats"></span><input id="searchInput" />
      </div>`, { pretendToBeVisual: true });
    window = dom.window;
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
      selection: await import('../../media/src/ui/selection.js'),
    };
    mods.dataPage.applyDataPage({
      headers: ['a', 'b'], columnTypes: ['VARCHAR', 'VARCHAR'],
      rows: Array.from({ length: 30 }, (_, r) => [`a${r}`, `b${r}`]), rowids: Array.from({ length: 30 }, (_, r) => r),
      totalRows: 30, filteredRows: 30, delimiter: 'Comma', fileName: 'rows.csv', fileSize: 0, tableName: 'rows',
      sort: { columnIndex: -1, direction: 'none' }, filters: {}, searchTerm: '', isDirty: false,
    }, { setOriginalHeaders: true });
    mods.renderer.renderHeader();
    mods.renderer.renderRows();
  });

  const header = (i) => document.querySelector(`#tableHeader tr:last-child th[data-column-index="${i}"]`);
  const move = (target, x, buttons) => target.dispatchEvent(new window.MouseEvent('mousemove', { bubbles: true, clientX: x, buttons }));

  it('resizing a column: back over the grid with no button pressed, the border no longer follows', () => {
    const th = header(0);
    Object.defineProperty(th, 'offsetWidth', { get: () => parseFloat(th.style.width) || 200 });
    mods.resize.initResize({ target: th.querySelector('.resize-handle'), pageX: 500, preventDefault() {}, stopPropagation() {} });
    const step = (x, buttons) => {
      const e = new window.MouseEvent('mousemove', { bubbles: true, buttons });
      Object.defineProperty(e, 'pageX', { value: x });
      document.dispatchEvent(e);
    };
    step(600, 1);
    expect(th.style.width).toBe('300px');
    // Released outside the window: no mouseup; the pointer comes back
    step(550, 0);
    step(450, 0);
    expect(th.style.width).toBe('300px');
    expect(document.body.classList.contains('resizing')).toBe(false);
  });

  it('selecting rows by their numbers: back over the grid with no button pressed, the selection stays', () => {
    const number = (row) => document.querySelector(`tr[data-row-index="${row}"] td.row-number`);
    mods.selection.handleRowNumberClick({ target: number(2), button: 0 });
    move(number(5), 20, 1);
    expect(mods.selection.getSelection().endRow).toBe(5);
    move(number(9), 20, 0);
    move(number(12), 20, 0);
    expect(mods.selection.getSelection().endRow).toBe(5);
    expect(document.body.classList.contains('selecting')).toBe(false);
  });
});
