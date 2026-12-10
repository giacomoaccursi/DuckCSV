/**
 * Webview: scrolling a table of millions of rows. Chromium cuts a too tall
 * element: Chrome at 33,554,432 px (measured), VS Code's webview at 2^24,
 * 16,777,216 (the user's 1M-row file stopped at row 508,399, cut in the
 * middle: 2^24 / 33). The grid's rows are 33 px: past about 508,000 rows the
 * scroll bar ended before the table did — the rows after could never be
 * shown. Taller than that, a pixel of scroll moves more than a pixel of rows.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { JSDOM } from 'jsdom';

/** What VS Code's webview does with heights: at most this tall. */
const BROWSER_MAX_HEIGHT = 16_777_216;
const ROW = 33;
const VIEW = 330;

describe('Scrolling millions of rows', () => {
  let document;
  let window;
  let createVirtualScroller;

  beforeEach(async () => {
    const dom = new JSDOM(`
      <div id="container" style="height:330px;overflow:auto;">
        <table><thead id="header"><tr><th>H</th></tr></thead><tbody id="body"></tbody></table>
      </div>`);
    document = dom.window.document;
    window = dom.window;
    global.document = document;
    global.window = dom.window;
    ({ createVirtualScroller } = await import('../../media/src/ui/virtual-scroll.js'));
  });

  /** A scroll container laid out like Chromium lays it out (no header height in jsdom). */
  function make(total, endHeight = 0) {
    const container = document.getElementById('container');
    const tbody = document.getElementById('body');
    const px = (td) => (td ? parseFloat(td.style.height) || 0 : 0);
    const spacerTop = () => px(tbody.querySelector('.vs-spacer-top td'));
    const spacerBottom = () => px(tbody.querySelector('.vs-spacer-bottom td'));
    const rows = () => [...tbody.querySelectorAll('tr[data-row-index]')];
    const wanted = () => spacerTop() + rows().length * ROW + spacerBottom() + endHeight;
    const scrollHeight = () => Math.min(wanted(), BROWSER_MAX_HEIGHT);
    let top = 0;
    Object.defineProperty(container, 'clientHeight', { get: () => VIEW });
    Object.defineProperty(container, 'scrollHeight', { get: scrollHeight });
    Object.defineProperty(container, 'scrollTop', {
      get: () => top,
      set: (v) => { top = Math.max(0, Math.min(v, scrollHeight() - VIEW)); },
    });
    // The row saying the grid ends, after the last one
    const endItem = endHeight ? () => {
      const tr = document.createElement('tr');
      tr.className = 'grid-end';
      tr.getBoundingClientRect = () => ({ height: endHeight, top: 0, bottom: endHeight, left: 0, right: 0, width: 0 });
      return tr;
    } : undefined;
    const scroller = createVirtualScroller({
      scrollContainer: container, tbody, totalItems: total, itemHeight: ROW, bufferSize: 5, columnCount: 1, endItem,
      renderItem: (index) => { const tr = document.createElement('tr'); tr.dataset.rowIndex = index; return tr; },
      recycleItem: (tr, index) => { tr.dataset.rowIndex = index; },
    });
    const scroll = (to) => { container.scrollTop = to; container.dispatchEvent(new window.Event('scroll')); };
    /** Rows in view, as the browser would show them: [index, y in the view]. */
    const inView = () => rows()
      .map((tr, k) => [Number(tr.dataset.rowIndex), spacerTop() + k * ROW - top])
      .filter(([, y]) => y > -ROW && y < VIEW);
    return { scroller, scroll, inView, rows, wanted, spacerTop, spacerBottom, container };
  }

  it.each([1_000_000, 2_000_000, 5_000_000, 100_000_000])('%d rows: the end of the scroll bar shows the last rows', (total) => {
    const { scroll, inView, wanted } = make(total);
    scroll(Infinity);
    const view = inView();
    // The last row, its bottom at the bottom of the view
    expect(view.at(-1)[0]).toBe(total - 1);
    expect(view.at(-1)[1] + ROW).toBeCloseTo(VIEW, 0);
    expect(view.map(([i]) => i)).toEqual(Array.from({ length: view.length }, (_, k) => view[0][0] + k));
    // Never taller than the browser makes it
    expect(wanted()).toBeLessThanOrEqual(BROWSER_MAX_HEIGHT);
  });

  it('2,000,000 rows and a row saying the grid ends: at the end of the scroll bar, the last row just above it', () => {
    const { scroll, inView, spacerTop, spacerBottom, rows, container } = make(2_000_000, 40);
    scroll(Infinity);
    const view = inView();
    expect(view.at(-1)[0]).toBe(1_999_999);
    expect(view.at(-1)[1] + ROW).toBeCloseTo(VIEW - 40, 0);
    // the end row right after it, at the bottom of the view
    const endY = spacerTop() + rows().length * ROW + spacerBottom() - container.scrollTop;
    expect(endY).toBeCloseTo(VIEW - 40, 0);
  });

  it('2,000,000 rows: any row can be scrolled to, and is shown in view', () => {
    const { scroller, container, inView } = make(2_000_000);
    for (const row of [0, 7, 1_016_800, 1_500_000, 1_999_990, 1_999_999, 300]) {
      scroller.scrollToRow(row);
      container.dispatchEvent(new window.Event('scroll'));
      const shown = inView().filter(([, y]) => y >= 0 && y + ROW <= VIEW).map(([i]) => i);
      expect(shown, `row ${row}`).toContain(row);
    }
  });

  it('2,000,000 rows: scrolling down a little at a time goes through the rows in order, none skipped by much', () => {
    const { scroll, inView, spacerTop, spacerBottom } = make(2_000_000);
    let previous = -1;
    for (let y = 0; y < 15_000_000; y += 617_283) {
      for (const step of [0, 1, 50, 100]) {
        scroll(y + step);
        const view = inView();
        expect(spacerTop()).toBeGreaterThanOrEqual(0);
        expect(spacerBottom()).toBeGreaterThanOrEqual(0);
        // The view is full of consecutive rows
        expect(view[0][1]).toBeLessThanOrEqual(0);
        expect(view.at(-1)[1] + ROW).toBeGreaterThanOrEqual(VIEW);
        expect(view.map(([i]) => i)).toEqual(Array.from({ length: view.length }, (_, k) => view[0][0] + k));
        expect(view[0][0]).toBeGreaterThanOrEqual(previous);
        previous = view[0][0];
      }
    }
  });

  it('2,000,000 rows: scrolling the rows by a row (an arrow key at the edge of the view) moves one row', () => {
    const { scroller, scroll, inView, container } = make(2_000_000);
    scroll(7_000_000);
    const [row, y] = inView()[0];
    scroller.scrollRowsBy(ROW);
    container.dispatchEvent(new window.Event('scroll'));
    expect(inView()[0][0]).toBe(row + 1);
    expect(inView()[0][1]).toBeCloseTo(y, 3);
  });

  it('a table the browser can make tall enough scrolls a pixel of rows per pixel, as before', () => {
    const { scroller, container, scroll, inView } = make(400_000);
    scroller.scrollToRow(200_000);
    expect(container.scrollTop).toBe(200_000 * ROW);
    scroll(399_990 * ROW);
    expect(inView()[0]).toEqual([399_990, 0]);
  });
});
