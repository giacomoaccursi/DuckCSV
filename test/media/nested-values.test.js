/**
 * Webview: nested values (lists, structs, maps).
 *
 *  - cells show a compact form of the value's JSON (strings quoted, null
 *    distinct), not DuckDB's text
 *  - headers show the short type, the full one on hover
 *  - double-click / Enter opens the inspector: the whole value as a tree,
 *    Copy JSON, Edit as JSON (only where the cell can be edited)
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { formatCompact, shortType } from '../../media/src/ui/nested-format.js';

describe('Compact form of nested values', () => {
  it('strings are quoted, keys bare when they can be, null stays null', () => {
    expect(formatCompact({ name: 'Ann', address: { city: 'Rome', zip: '00100' } })).toBe('{name: "Ann", address: {city: "Rome", zip: "00100"}}');
    expect(formatCompact([1, 2, 3])).toBe('[1, 2, 3]');
    expect(formatCompact(['red', null, 'NULL'])).toBe('["red", null, "NULL"]');
    expect(formatCompact({ 'first name': 1, città: true })).toBe('{"first name": 1, città: true}');
    expect(formatCompact([])).toBe('[]');
    expect(formatCompact({})).toBe('{}');
  });

  it('long values are cut with …', () => {
    const long = formatCompact(Array.from({ length: 1000 }, (_, i) => i));
    expect(long.length).toBeLessThanOrEqual(301);
    expect(long.endsWith('…')).toBe(true);
    expect(formatCompact({ a: 'x'.repeat(50) }, 20)).toBe('{a: "' + 'x'.repeat(15) + '…');
  });

  it('types are shortened in headers', () => {
    expect(shortType('STRUCT("name" VARCHAR, address STRUCT(city VARCHAR, zip VARCHAR))')).toBe('STRUCT');
    expect(shortType('STRUCT(sku VARCHAR, qty INTEGER)[]')).toBe('STRUCT[]');
    expect(shortType('MAP(VARCHAR, INTEGER)')).toBe('MAP');
    expect(shortType('INTEGER[]')).toBe('INTEGER[]');
    expect(shortType('DECIMAL(18,3)')).toBe('DECIMAL(18,3)');
    expect(shortType('VARCHAR')).toBe('VARCHAR');
  });
});

describe('Nested values in the grid', () => {
  let mods;
  let sent;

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
    sent = [];
    global.acquireVsCodeApi = () => ({ postMessage: (m) => sent.push(m), getState: () => undefined, setState: () => {} });
    mods = {
      dataPage: await import('../../media/src/data/data-page.js'),
      renderer: await import('../../media/src/ui/renderer.js'),
      cells: await import('../../media/src/ui/nested-cells.js'),
      inspector: await import('../../media/src/ui/inspector.js'),
      editing: await import('../../media/src/ui/editing.js'),
      state: await import('../../media/src/core/state.js'),
    };
  });

  const CUSTOMER = 'STRUCT("name" VARCHAR, address STRUCT(city VARCHAR))';
  function show(extra = {}) {
    mods.dataPage.applyDataPage({
      headers: ['id', 'customer', 'nums'],
      columnTypes: ['INTEGER', CUSTOMER, 'INTEGER[]'],
      rows: [['1', "{'name': Ann, 'address': {'city': Rome}}", '[1, 2]'], ['2', '', '[]']],
      rowids: [0, 1],
      nested: { 1: ['{"name":"Ann","address":{"city":"Rome"}}', ''], 2: ['[1,2]', '[]'] },
      totalRows: 2, filteredRows: 2, delimiter: 'Comma', fileName: 'orders.parquet', fileSize: 0, tableName: 'orders',
      sort: { columnIndex: -1, direction: 'none' }, filters: {}, searchTerm: '', isDirty: false, ...extra,
    }, { setOriginalHeaders: true });
    mods.renderer.renderHeader();
    mods.renderer.renderRows();
  }
  const cell = (rowid, col) => document.querySelector(`td.editable-cell[data-rowid="${rowid}"][data-column-index="${col}"]`);

  it('cells show the compact form; a NULL struct stays empty; the text is kept for copy and edits', () => {
    show();
    expect(cell(0, 1).textContent).toBe('{name: "Ann", address: {city: "Rome"}}');
    expect(cell(0, 1).classList.contains('nested-cell')).toBe(true);
    expect(cell(0, 1).dataset.fullText).toBe("{'name': Ann, 'address': {'city': Rome}}");
    expect(cell(1, 1).textContent).toBe('');
    expect(cell(1, 1).classList.contains('nested-cell')).toBe(false);
    expect(cell(0, 2).textContent).toBe('[1, 2]');
    expect(cell(0, 0).classList.contains('nested-cell')).toBe(false);
  });

  it('headers show the short type, the whole type on hover', () => {
    show();
    const types = [...document.querySelectorAll('.header-type')];
    expect(types.map(t => t.textContent)).toEqual(['INTEGER', 'STRUCT', 'INTEGER[]']);
    expect(types[1].title).toBe(CUSTOMER);
  });

  it('pages read while scrolling are shown the same way', () => {
    show({ totalRows: 2500, filteredRows: 2500 });
    mods.dataPage.onPageDataReceived({ // the second block (2000 rows each)
      offset: 2000, rows: [['2001', "{'name': Zed}", '[9]']], rowids: [2000],
      nested: { 1: ['{"name":"Zed"}'], 2: ['[9]'] },
    });
    expect(mods.dataPage.getDataWindow().getNested(2000, 1)).toBe('{"name":"Zed"}');
    expect(mods.dataPage.getDataWindow().getNested(2000, 0)).toBeUndefined();
  });

  it('the inspector shows the whole value as a tree; Copy JSON copies it', () => {
    show();
    expect(mods.cells.inspectCell(cell(0, 1), { canEdit: true })).toBe(true);
    const panel = document.querySelector('.nested-inspector');
    expect(panel.querySelector('.nested-inspector-title').textContent).toBe('customer · row 1');
    expect(panel.querySelector('.nested-inspector-type').textContent).toBe(CUSTOMER);
    const keys = [...panel.querySelectorAll('.nested-key')].map(k => k.textContent);
    expect(keys).toEqual(['name: ', 'address: ', 'city: ']);
    expect([...panel.querySelectorAll('.nested-string')].map(s => s.textContent)).toEqual(['"Ann"', '"Rome"']);

    [...panel.querySelectorAll('button')].find(b => b.textContent === 'Copy JSON').click();
    expect(sent.at(-1)).toEqual({ type: 'copyToClipboard', text: JSON.stringify({ name: 'Ann', address: { city: 'Rome' } }, null, 2) });
  });

  it('Edit as JSON sends the edit; invalid JSON is refused; Esc closes', () => {
    show();
    mods.cells.inspectCell(cell(0, 2), { canEdit: true });
    let panel = document.querySelector('.nested-inspector');
    [...panel.querySelectorAll('button')].find(b => b.textContent === 'Edit as JSON').click();
    const textarea = panel.querySelector('textarea');
    expect(JSON.parse(textarea.value)).toEqual([1, 2]);

    textarea.value = '[1, 2,';
    [...panel.querySelectorAll('button')].find(b => b.textContent === 'Save').click();
    expect(panel.querySelector('.nested-editor-error').textContent).toMatch(/Not valid JSON/);
    expect(sent.filter(m => m.type === 'editCell')).toEqual([]);

    textarea.value = '[1, 2, 99]';
    [...panel.querySelectorAll('button')].find(b => b.textContent === 'Save').click();
    expect(sent.at(-1)).toEqual({ type: 'editCell', rowid: 0, columnIndex: 2, value: '[1,2,99]' });
    expect(document.querySelector('.nested-inspector')).toBeNull();

    mods.cells.inspectCell(cell(0, 2), { canEdit: true });
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
    expect(document.querySelector('.nested-inspector')).toBeNull();
  });

  it('where cells can not be edited (workspace, read-only query columns) there is no Edit', () => {
    show();
    mods.cells.inspectCell(cell(0, 1), { canEdit: false });
    expect([...document.querySelectorAll('.nested-inspector button')].map(b => b.textContent)).not.toContain('Edit as JSON');
    mods.inspector.closeInspector();
    show({ isQueryResult: true, editableColumns: [true, false, true] });
    mods.cells.inspectCell(cell(0, 1), { canEdit: true });
    expect([...document.querySelectorAll('.nested-inspector button')].map(b => b.textContent)).not.toContain('Edit as JSON');
  });

  it('a confirmed edit shows the value as stored, with its new JSON', () => {
    show();
    mods.editing.onCellEditConfirm({ rowid: 0, columnIndex: 2, value: '[1, 2, 99]', nested: '[1,2,99]' });
    expect(mods.dataPage.getDataWindow().getRow(0)[2]).toBe('[1, 2, 99]');
    expect(mods.dataPage.getDataWindow().getNested(0, 2)).toBe('[1,2,99]');
  });
});
