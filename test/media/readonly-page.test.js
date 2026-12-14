/**
 * Webview: a read-only page (a JSON file's preview, a query's side panel).
 * Cells are not edited, but a whole value (list, struct, long text) opens
 * with a double-click or Enter — it only did from the menu.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

describe.each([['read-only', true], ['editable', false]])('a %s page', (_name, readonly) => {
  let sent;

  beforeEach(async () => {
    vi.resetModules();
    const dom = new JSDOM(`<body${readonly ? ' data-readonly="true"' : ''}>
      <div id="app">
        <div id="tableContainer"><div class="table-wrapper" style="height:400px;overflow:auto">
          <table id="csvTable"><thead id="tableHeader"></thead><tbody id="tableBody"></tbody></table>
        </div></div>
        <div id="loadingContainer"></div><span id="stats"></span><input id="searchInput" />
      </div></body>`, { pretendToBeVisual: true });
    global.window = dom.window;
    global.document = dom.window.document;
    global.HTMLElement = dom.window.HTMLElement;
    global.Event = dom.window.Event;
    global.requestAnimationFrame = (cb) => setTimeout(cb, 0);
    sent = [];
    global.acquireVsCodeApi = () => ({ postMessage: (m) => sent.push(m), getState: () => undefined, setState: () => {} });
    await import('../../media/src/main.js');
    window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'dataPage', data: {
      headers: ['id', 'o'], columnTypes: ['BIGINT', 'STRUCT(x BIGINT)'],
      rows: [['1', "{'x': 5}"]], rowids: [0], nested: { 1: ['{"x":5}'] },
      totalRows: 1, filteredRows: 1, delimiter: 'JSON', fileName: 'a.json', fileSize: 9, tableName: 'a',
      sort: { columnIndex: -1, direction: 'none' }, filters: {}, searchTerm: '', isDirty: false,
    } } }));
  });

  const cell = (col) => document.querySelector(`td.editable-cell[data-rowid="0"][data-column-index="${col}"]`);
  const doubleClick = (td) => td.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
  const buttons = () => [...document.querySelectorAll('.nested-inspector button')].map(b => b.textContent);

  it('a double-click opens a nested value, to edit only if the page is editable', () => {
    doubleClick(cell(1));
    expect(document.querySelector('.nested-inspector')).not.toBeNull();
    expect(buttons().some(t => /edit/i.test(t))).toBe(!readonly);
  });

  it('a plain cell is edited only if the page is editable, and its tooltip says so', () => {
    expect(cell(0).title).toBe(readonly ? '' : 'Double-click to edit');
    doubleClick(cell(0));
    expect(document.querySelector('td textarea, td input') !== null).toBe(!readonly);
  });
});
