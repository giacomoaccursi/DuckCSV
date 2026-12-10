/**
 * Webview: selecting rows by dragging over their numbers beyond the view.
 * Held at the bottom (or top) edge, the grid scrolls by itself; the selection
 * stayed at the last row the pointer had moved over — the rows that scrolled
 * under the still pointer were not selected, as they are in a spreadsheet.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

describe('Dragging over row numbers past the edge of the view', () => {
  let mods;
  let window;

  beforeEach(async () => {
    vi.resetModules();
    const dom = new JSDOM(`
      <div id="app">
        <div id="tableContainer"><div class="table-wrapper" style="height:400px;overflow:auto">
          <table><thead id="tableHeader"></thead><tbody id="tableBody"></tbody></table>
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
      selection: await import('../../media/src/ui/selection.js'),
    };
    mods.dataPage.applyDataPage({
      headers: ['id', 'name'], columnTypes: ['INTEGER', 'VARCHAR'],
      rows: Array.from({ length: 100 }, (_, r) => [String(r), `n${r}`]),
      rowids: Array.from({ length: 100 }, (_, r) => 100 + r),
      totalRows: 100, filteredRows: 100, delimiter: 'Comma', fileName: 'rows.csv', fileSize: 0, tableName: 'rows',
      sort: { columnIndex: -1, direction: 'none' }, filters: {}, searchTerm: '', isDirty: false,
    }, { setOriginalHeaders: true });
    mods.renderer.renderHeader();
    mods.renderer.renderRows();
    // The view's place on screen: 400 px tall, the header's 40 px at the top
    const wrapper = document.querySelector('.table-wrapper');
    wrapper.getBoundingClientRect = () => ({ top: 0, bottom: 400, left: 0, right: 800, width: 800, height: 400 });
    Object.defineProperty(wrapper, 'clientHeight', { get: () => 382 });
    document.getElementById('tableHeader').getBoundingClientRect = () => ({ top: 0, bottom: 40, left: 0, right: 800 });
    vi.useFakeTimers();
  });

  afterEach(() => { vi.useRealTimers(); });

  const number = (row) => document.querySelector(`tr[data-row-index="${row}"] td.row-number`);
  const moveTo = (row, y) => number(row).dispatchEvent(new window.MouseEvent('mousemove', { clientX: 20, clientY: y, bubbles: true, buttons: 1 }));
  const selected = () => {
    const s = mods.selection.getSelection();
    return [s.startRow, s.endRow];
  };

  it('held at the bottom edge while the rows scroll: the selection follows the row under the pointer', () => {
    mods.selection.handleRowNumberClick({ target: number(2), button: 0 });
    moveTo(10, 390);
    expect(selected()).toEqual([2, 10]);
    // The pointer stays; rows scroll under it
    let under = number(14);
    const asked = [];
    document.elementFromPoint = (x, y) => { asked.push(y); return under; };
    vi.advanceTimersByTime(60);
    expect(selected()).toEqual([2, 14]);
    under = number(19);
    vi.advanceTimersByTime(50);
    expect(selected()).toEqual([2, 19]);
    // Asked within the rows' area (not the horizontal scroll bar below it)
    expect(Math.max(...asked)).toBeLessThan(382);

    // Released: the row the last step scrolled under the pointer, then no more
    under = number(20);
    document.dispatchEvent(new window.Event('mouseup'));
    expect(selected()).toEqual([2, 20]);
    under = number(15);
    vi.advanceTimersByTime(200);
    expect(selected()).toEqual([2, 20]);
  });

  it('held at the top edge: the row under the pointer is looked for below the header', () => {
    mods.selection.handleRowNumberClick({ target: number(20), button: 0 });
    moveTo(15, 5);
    const asked = [];
    document.elementFromPoint = (x, y) => { asked.push(y); return y > 40 ? number(12) : document.querySelector('thead'); };
    vi.advanceTimersByTime(60);
    expect(selected()).toEqual([20, 12]);
    expect(Math.min(...asked)).toBeGreaterThan(40);
    document.dispatchEvent(new window.Event('mouseup'));
  });

  it('nothing but a spacer under the pointer: the selection stays', () => {
    mods.selection.handleRowNumberClick({ target: number(2), button: 0 });
    moveTo(10, 390);
    document.elementFromPoint = () => document.querySelector('.vs-spacer-bottom td');
    vi.advanceTimersByTime(120);
    expect(selected()).toEqual([2, 10]);
    document.dispatchEvent(new window.Event('mouseup'));
  });
});
