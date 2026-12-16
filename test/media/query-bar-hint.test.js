/**
 * Webview: above the query bar, the name of the file's table in SQL (only
 * when it differs from the file name, i.e. in the preview).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

const HTML = `
  <div id="app">
    <div id="queryHint" class="query-hint" hidden></div>
    <div class="query-bar"><textarea id="queryInput"></textarea></div>
    <button id="shortcutsBtn"></button>
    <div class="table-wrapper" style="height:400px;overflow:auto">
      <table><thead id="tableHeader"></thead><tbody id="tableBody"></tbody></table>
    </div>
    <span id="stats"></span><input id="searchInput" />
  </div>`;

function setup(userAgent) {
  vi.resetModules();
  const dom = new JSDOM(HTML, { pretendToBeVisual: true });
  Object.defineProperty(dom.window.navigator, 'userAgent', { value: userAgent, configurable: true });
  global.window = dom.window;
  global.document = dom.window.document;
  // Node has its own read-only navigator
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
  global.HTMLElement = dom.window.HTMLElement;
  global.Event = dom.window.Event;
  global.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  global.acquireVsCodeApi = () => ({ postMessage: () => {}, getState: () => undefined, setState: () => {} });
}

const payload = (fileName, tableName) => ({
  headers: ['id'], columnTypes: ['BIGINT'], rows: [['1']], rowids: [0],
  totalRows: 1, filteredRows: 1, delimiter: 'Comma', fileName, fileSize: 0, tableName,
  sort: { columnIndex: -1, direction: 'none' }, filters: {}, searchTerm: '', isDirty: false,
});

describe('Query bar hint', () => {
  beforeEach(() => setup('Mozilla/5.0 (Macintosh)'));

  it('tells which table the file is in SQL', async () => {
    const { applyDataPage } = await import('../../media/src/data/data-page.js');
    applyDataPage(payload('Sales 2024.csv', 'sales_2024'));
    const hint = document.getElementById('queryHint');
    expect(hint.hidden).toBe(false);
    expect(hint.textContent).toBe('In SQL queries, Sales 2024.csv is the table sales_2024');
    expect([...hint.querySelectorAll('code')].map(c => c.textContent)).toEqual(['Sales 2024.csv', 'sales_2024']);
    expect(document.getElementById('queryInput').getAttribute('placeholder')).toContain('FROM sales_2024');
  });

  it("names a CSV's columns of JSON as tables of their own, and offers them to complete", async () => {
    const { applyDataPage } = await import('../../media/src/data/data-page.js');
    applyDataPage({ ...payload('orders', 'orders'), jsonTables: [{ column: 'payload', table: 'orders_payload' }, { column: 'meta', table: 'orders_meta' }] });
    const hint = document.getElementById('queryHint');
    expect(hint.hidden).toBe(false);
    // Several: by their pattern, one line; their names on hover
    expect(hint.textContent).toBe('In SQL queries, each JSON column is also a table: orders_‹column›');
    expect(hint.title).toBe('payload → orders_payload\nmeta → orders_meta');
    applyDataPage({ ...payload('orders.csv', 'orders_2'), jsonTables: [{ column: 'payload', table: 'orders_2_payload' }] }, { setOriginalHeaders: true });
    expect(hint.textContent).toBe('In SQL queries, orders.csv is the table orders_2 · its JSON column payload is also the table orders_2_payload');
    const { state } = await import('../../media/src/core/state.js');
    const { buildSchema } = await import('../../media/src/query/sql-autocomplete.js');
    expect(buildSchema(state).tables).toEqual(expect.arrayContaining(['orders_2', 'orders_2_payload']));
  });

  it('shows names as text, never as markup', async () => {
    const { applyDataPage } = await import('../../media/src/data/data-page.js');
    applyDataPage(payload('<img src=x onerror=alert(1)>.csv', '_img_src_x_onerror_alert_1__'));
    const hint = document.getElementById('queryHint');
    expect(hint.querySelector('img')).toBeNull();
    expect(hint.textContent).toContain('<img src=x onerror=alert(1)>.csv');
  });

  it('is hidden where the name already is the table name (workspace), and updated on reload', async () => {
    const { applyDataPage } = await import('../../media/src/data/data-page.js');
    applyDataPage(payload('people.csv', 'people'));
    applyDataPage(payload('people', 'people'));
    const hint = document.getElementById('queryHint');
    expect(hint.hidden).toBe(true);
    expect(hint.textContent).toBe('');
    applyDataPage(payload('people.csv', 'people_2'));
    expect(hint.textContent).toBe('In SQL queries, people.csv is the table people_2');
  });
});
