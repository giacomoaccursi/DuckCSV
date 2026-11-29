/**
 * Tests for virtual-scroll logic.
 * Uses jsdom to simulate a scroll container.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { JSDOM } from 'jsdom';

// We test the logic by creating a minimal DOM and the scroller
// Since createVirtualScroller needs a real DOM, we set up jsdom

describe('VirtualScroller', () => {
  let document;
  let createVirtualScroller;

  beforeEach(async () => {
    const dom = new JSDOM(`
      <div id="container" style="height:330px;overflow:auto;">
        <table>
          <thead id="header"><tr><th>H</th></tr></thead>
          <tbody id="body"></tbody>
        </table>
      </div>
    `);
    document = dom.window.document;
    global.document = document;
    global.window = dom.window;

    // Dynamic import after setting up globals
    const mod = await import('../../media/src/ui/virtual-scroll.js');
    createVirtualScroller = mod.createVirtualScroller;
  });

  it('creates scroller with correct initial range', () => {
    const container = document.getElementById('container');
    const tbody = document.getElementById('body');
    const rendered = [];

    const scroller = createVirtualScroller({
      scrollContainer: container,
      tbody,
      totalItems: 100,
      itemHeight: 33,
      bufferSize: 5,
      columnCount: 1,
      renderItem: (index) => {
        rendered.push(index);
        const tr = document.createElement('tr');
        tr.dataset.rowIndex = index;
        return tr;
      },
      recycleItem: () => {},
      onRangeChange: () => {},
    });

    const range = scroller.getVisibleRange();
    expect(range.start).toBe(0);
    expect(range.end).toBeGreaterThan(0);
  });

  it('update changes totalItems', () => {
    const container = document.getElementById('container');
    const tbody = document.getElementById('body');

    const scroller = createVirtualScroller({
      scrollContainer: container,
      tbody,
      totalItems: 50,
      itemHeight: 33,
      bufferSize: 5,
      columnCount: 1,
      renderItem: () => document.createElement('tr'),
      recycleItem: () => {},
    });

    scroller.update(200);
    // After update, the scroller should still work
    const range = scroller.getVisibleRange();
    expect(range.start).toBeGreaterThanOrEqual(0);
  });

  it('scrollToRow sets scroll position', () => {
    const container = document.getElementById('container');
    const tbody = document.getElementById('body');

    const scroller = createVirtualScroller({
      scrollContainer: container,
      tbody,
      totalItems: 1000,
      itemHeight: 33,
      bufferSize: 5,
      columnCount: 1,
      renderItem: () => document.createElement('tr'),
      recycleItem: () => {},
    });

    scroller.scrollToRow(50);
    expect(container.scrollTop).toBe(50 * 33);
  });
});

/**
 * Scrolling fills only the rows that come into view. Refilling every row on
 * every scroll step froze wide tables: a Parquet file with 205 columns took
 * ~300 ms per step (~70 rows × 205 cells), and again for every block that
 * arrived while scrolling.
 */
describe('VirtualScroller: only rows coming into view are filled', () => {
  let document;
  let window;
  let createVirtualScroller;
  let filled;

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
    filled = [];
  });

  function make(total = 1000) {
    const container = document.getElementById('container');
    Object.defineProperty(container, 'clientHeight', { get: () => 330 });
    const tbody = document.getElementById('body');
    const fill = (tr, index) => { filled.push(index); tr.dataset.rowIndex = index; tr.textContent = `row ${index}`; };
    const scroller = createVirtualScroller({
      scrollContainer: container, tbody, totalItems: total, itemHeight: 33, bufferSize: 5, columnCount: 1,
      renderItem: (index) => { const tr = document.createElement('tr'); fill(tr, index); return tr; },
      recycleItem: fill,
    });
    const scrollTo = (row) => { container.scrollTop = row * 33; container.dispatchEvent(new window.Event('scroll')); };
    const shown = () => [...tbody.querySelectorAll('tr[data-row-index]')].map(tr => Number(tr.dataset.rowIndex));
    const texts = () => [...tbody.querySelectorAll('tr[data-row-index]')].map(tr => tr.textContent);
    return { scroller, scrollTo, shown, texts, tbody };
  }
  const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

  it('scrolling down one row fills one row; the others keep their element', () => {
    const { scrollTo, shown, texts, tbody } = make();
    scrollTo(10);
    const before = [...tbody.querySelectorAll('tr[data-row-index]')];
    filled.length = 0;
    scrollTo(11); // one row out at the top, one in at the bottom
    expect(filled).toEqual([shown().at(-1)]);
    const after = [...tbody.querySelectorAll('tr[data-row-index]')];
    expect(after.slice(0, -1)).toEqual(before.slice(1)); // same elements, not refilled
    expect(texts()).toEqual(shown().map(i => `row ${i}`));
  });

  it('down, up and a jump: always the right rows, in order, between the spacers', () => {
    const { scrollTo, shown, texts, tbody } = make();
    for (const row of [3, 10, 25, 24, 20, 400, 398, 0, 990]) {
      scrollTo(row);
      const rows = shown();
      expect(rows).toEqual(range(rows[0], rows.at(-1)));
      expect(rows[0]).toBe(Math.max(0, row - 5));
      expect(texts()).toEqual(rows.map(i => `row ${i}`));
      expect(tbody.firstElementChild.className).toBe('vs-spacer-top');
      expect(tbody.lastElementChild.className).toBe('vs-spacer-bottom');
    }
  });

  it('scrolling up three rows fills three rows', () => {
    const { scrollTo } = make();
    scrollTo(50);
    filled.length = 0;
    scrollTo(47);
    expect(filled.sort((a, b) => a - b)).toEqual([42, 43, 44]);
  });

  it('a block that arrives refreshes only its visible rows', () => {
    const { scroller, scrollTo, shown } = make();
    scrollTo(100);
    filled.length = 0;
    scroller.softRefresh(90, 10); // rows 90..99 arrived; 95..99 are shown
    expect(filled).toEqual([95, 96, 97, 98, 99]);
    filled.length = 0;
    scroller.softRefresh(); // without a range: every visible row (e.g. after an edit)
    expect(filled).toEqual(shown());
  });

  it('refresh() refills every row (new column widths)', () => {
    const { scroller, shown } = make();
    filled.length = 0;
    scroller.refresh();
    expect(filled).toEqual(shown());
  });

  it('the row being edited is never refilled while in view, nor shown as another row', () => {
    const { scroller, scrollTo, tbody } = make();
    scrollTo(20);
    const edited = tbody.querySelector('tr[data-row-index="22"]');
    edited.textContent = 'editing…';
    scroller.lockRow(22);
    scrollTo(21);
    expect(tbody.querySelector('tr[data-row-index="22"]') === edited).toBe(true);
    expect(edited.textContent).toBe('editing…');
    scroller.softRefresh();
    expect(edited.textContent).toBe('editing…');
    scrollTo(300); // out of view: the element is let go, not reused
    expect([...tbody.querySelectorAll('tr')].includes(edited)).toBe(false);
    scroller.unlockRow();
    scrollTo(20);
    expect(tbody.querySelector('tr[data-row-index="22"]').textContent).toBe('row 22');
  });
});
