/**
 * Webview: shrinking a column of a table scrolled to its right end. The table
 * got narrower, so the browser brought the scroll position back with it: the
 * last column stayed at the edge of the view and the columns on the left
 * moved right, instead of the border following the pointer. While a column
 * is resized, the table keeps the width it had (room left after the last
 * column), so nothing else moves.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

const VIEW = 800;
const COLUMN = 300;

describe('Shrinking a column at the right end of a wide table', () => {
  let mods;
  let window;
  let wrapper;
  let table;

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
    };
    mods.dataPage.applyDataPage({
      headers: ['a', 'b', 'c', 'd'], columnTypes: ['VARCHAR', 'VARCHAR', 'VARCHAR', 'VARCHAR'],
      rows: [['1', '2', '3', '4']], rowids: [0],
      totalRows: 1, filteredRows: 1, delimiter: 'Comma', fileName: 'wide.csv', fileSize: 0, tableName: 'wide',
      sort: { columnIndex: -1, direction: 'none' }, filters: {}, searchTerm: '', isDirty: false,
    }, { setOriginalHeaders: true });
    mods.renderer.renderHeader();
    mods.renderer.renderRows();

    // Laid out as the browser would: each column COLUMN wide (or as resized),
    // the view VIEW wide, the scroll position kept within the table and its margin
    wrapper = document.querySelector('.table-wrapper');
    table = document.getElementById('csvTable');
    const ths = () => [...document.querySelectorAll('#tableHeader tr:last-child th.sortable-header')];
    for (const th of ths()) {
      Object.defineProperty(th, 'offsetWidth', { get: () => parseFloat(th.style.width) || COLUMN });
    }
    Object.defineProperty(table, 'offsetWidth', { get: () => ths().reduce((sum, th) => sum + th.offsetWidth, 0) });
    const scrollWidth = () => table.offsetWidth + (parseFloat(table.style.marginRight) || 0);
    let left = 0;
    Object.defineProperty(wrapper, 'clientWidth', { get: () => VIEW });
    Object.defineProperty(wrapper, 'scrollWidth', { get: scrollWidth });
    Object.defineProperty(wrapper, 'scrollLeft', {
      get: () => Math.max(0, Math.min(left, scrollWidth() - VIEW)),
      set: (v) => { left = v; },
    });
  });

  const header = (i) => document.querySelector(`#tableHeader tr:last-child th[data-column-index="${i}"]`);

  /** Drag the right border of column i by dx pixels, released or not. */
  function drag(i, steps, release = true) {
    const handle = header(i).querySelector('.resize-handle');
    mods.resize.initResize({ target: handle, pageX: 1000, preventDefault() {}, stopPropagation() {} });
    for (const dx of steps) {
      const move = new window.Event('mousemove');
      move.pageX = 1000 + dx;
      document.dispatchEvent(move);
    }
    if (release) { document.dispatchEvent(new window.Event('mouseup')); }
  }

  it('scrolled to the right end: the columns on the left stay where they are', () => {
    wrapper.scrollLeft = 1e9;
    expect(wrapper.scrollLeft).toBe(4 * COLUMN - VIEW);
    drag(2, [-30, -60, -100], false);
    expect(header(2).style.width).toBe(`${COLUMN - 100}px`);
    // Not brought back: the scroll position (and the columns on the left) as they were
    expect(wrapper.scrollLeft).toBe(4 * COLUMN - VIEW);
    expect(table.style.marginRight).toBe('100px');
  });

  it('released: the room stays (nothing jumps); widening again takes it back first', () => {
    wrapper.scrollLeft = 1e9;
    drag(2, [-100]);
    expect(wrapper.scrollLeft).toBe(4 * COLUMN - VIEW);
    expect(table.style.marginRight).toBe('100px');
    drag(1, [40]);
    expect(table.style.marginRight).toBe('60px');
    drag(1, [200]);
    expect(table.style.marginRight).toBe('0px');
  });

  it("a header narrower than its name and buttons is cut at the column's border", async () => {
    // jsdom lays nothing out: the stylesheet itself (Chrome showed the last column's buttons past its border)
    const { readFileSync } = await import('fs');
    const css = readFileSync(new URL('../../media/styles.css', import.meta.url), 'utf8');
    const header = /#csvTable thead th\.sortable-header \{([^}]*)\}/.exec(css)[1];
    expect(header).toMatch(/overflow: hidden/);
  });

  it('the row number under the pointer stays opaque: the columns scrolled under it do not show through', async () => {
    // VS Code's hover color is see-through in dark themes: on its own, the
    // sticky row number showed the cells scrolled beneath it
    const { readFileSync } = await import('fs');
    const css = readFileSync(new URL('../../media/styles.css', import.meta.url), 'utf8');
    const hover = /#csvTable tbody tr:hover td\.row-number \{([^}]*)\}/.exec(css)[1];
    expect(hover).toMatch(/background-color: var\(--header-bg\)/);
    expect(hover).toMatch(/background-image: linear-gradient\(var\(--hover-bg\), var\(--hover-bg\)\)/);
  });

  it('the grid drawn again (another sort, a query…): no room left after the last column', () => {
    wrapper.scrollLeft = 1e9;
    drag(2, [-100]);
    mods.renderer.renderHeader();
    expect(table.style.marginRight).toBe('');
  });
});
