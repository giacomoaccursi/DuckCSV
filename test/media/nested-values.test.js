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
import { formatCompact, parseType, shortType } from '../../media/src/ui/nested-format.js';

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

describe('Types as a tree of fields (Schema tab)', () => {
  it('structs, lists of structs, maps, quoted names, parameters', () => {
    expect(parseType('STRUCT("level" INTEGER, "a ""b""" VARCHAR, tags VARCHAR[], amt DECIMAL(18,3))[]')).toEqual({
      type: 'STRUCT[]',
      fields: [
        { name: 'level', type: 'INTEGER' },
        { name: 'a "b"', type: 'VARCHAR' },
        { name: 'tags', type: 'VARCHAR[]' },
        { name: 'amt', type: 'DECIMAL(18,3)' },
      ],
    });
    expect(parseType('MAP(VARCHAR, STRUCT(calls STRUCT(id BIGINT)[]))')).toEqual({
      type: 'MAP',
      fields: [
        { name: 'key', type: 'VARCHAR' },
        { name: 'value', type: 'STRUCT', fields: [{ name: 'calls', type: 'STRUCT[]', fields: [{ name: 'id', type: 'BIGINT' }] }] },
      ],
    });
    expect(parseType('TIMESTAMP WITH TIME ZONE')).toEqual({ type: 'TIMESTAMP WITH TIME ZONE' });
    expect(parseType('INTEGER[3][]')).toEqual({ type: 'INTEGER[3][]' });
    expect(parseType('STRUCT(a INTEGER')).toEqual({ type: 'STRUCT', fields: [{ name: 'a', type: 'INTEGER' }] });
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
    // the header keeps the short type; the whole one is on hover and in the Schema tab
    expect(panel.querySelector('.nested-inspector-type').textContent).toBe('STRUCT · 2 fields');
    expect(panel.querySelector('.nested-inspector-type').title).toBe(CUSTOMER);
    const keys = [...panel.querySelectorAll('.nested-key')].map(k => k.textContent);
    expect(keys).toEqual(['name: ', 'address: ', 'city: ']);
    expect([...panel.querySelectorAll('.nested-string')].map(s => s.textContent)).toEqual(['"Ann"', '"Rome"']);

    [...panel.querySelectorAll('button')].find(b => b.textContent === 'Copy JSON').click();
    expect(sent.at(-1)).toEqual({ type: 'copyToClipboard', text: JSON.stringify({ name: 'Ann', address: { city: 'Rome' } }, null, 2) });
  });

  it('a huge type stays out of the header: the Schema tab lists its fields, filtered by name', () => {
    const fields = Array.from({ length: 150 }, (_, i) => `field${i} VARCHAR`).join(', ');
    const TYPE = `STRUCT(accountCcy VARCHAR, balances STRUCT(amt DOUBLE, "level" INTEGER)[], ${fields})[]`;
    show({ columnTypes: ['INTEGER', TYPE, 'INTEGER[]'] });
    mods.cells.inspectCell(cell(0, 1), { canEdit: true });
    const panel = document.querySelector('.nested-inspector');
    expect(panel.querySelector('.nested-inspector-head').textContent).not.toContain('field10');
    expect(panel.querySelector('.nested-inspector-type').textContent).toBe('STRUCT[] · 2 fields');
    const tabs = [...panel.querySelectorAll('.nested-inspector-tab')];
    expect(tabs.map(t => t.textContent)).toEqual(['Value', 'Schema']);
    expect(tabs[0].classList.contains('active')).toBe(true);

    tabs[1].click();
    const schema = panel.querySelector('.nested-schema');
    expect(schema.hidden).toBe(false);
    expect(panel.querySelector('.nested-inspector-body:not(.nested-schema)').hidden).toBe(true);
    const names = () => [...schema.querySelectorAll('.nested-field')].filter(f => !f.hidden && !f.parentElement.closest('[hidden]')).map(f => f.dataset.name);
    expect(names().length).toBe(154);
    expect(schema.querySelector('.nested-count').textContent).toBe('154 fields');

    const filter = schema.querySelector('.nested-schema-filter');
    filter.value = 'LEVEL';
    filter.dispatchEvent(new window.Event('input'));
    expect(names()).toEqual(['balances', 'level']);
    expect(schema.querySelector('details[data-name="balances"]').open).toBe(true);
    filter.value = 'balances'; // a matching struct shows all its fields
    filter.dispatchEvent(new window.Event('input'));
    expect(names()).toEqual(['balances', 'amt', 'level']);
    filter.value = '';
    filter.dispatchEvent(new window.Event('input'));
    expect(names().length).toBe(154);

    [...schema.querySelectorAll('button')].find(b => b.textContent === 'Copy type').click();
    expect(sent.at(-1)).toEqual({ type: 'copyToClipboard', text: TYPE });
    // Edit as JSON goes back to the value
    [...panel.querySelectorAll('button')].find(b => b.textContent === 'Edit as JSON').click();
    expect(schema.hidden).toBe(true);
    expect(panel.querySelector('textarea')).not.toBeNull();
  });

  it('the inspector body scrolls inside the panel (it can not grow past it)', async () => {
    const { readFileSync } = await import('fs');
    const css = readFileSync(new URL('../../media/styles.css', import.meta.url), 'utf8');
    const rule = /\.nested-inspector-body \{([^}]*)\}/.exec(css)[1];
    expect(rule).toMatch(/overflow: auto/);
    expect(rule).toMatch(/min-height: 0/);
  });

  it('Edit changes values in the tree itself, which still opens and closes; Save sends the whole value', () => {
    show({
      columnTypes: ['INTEGER', 'STRUCT(name VARCHAR, age INTEGER, vip BOOLEAN, note VARCHAR, tags VARCHAR[])', 'INTEGER[]'],
      nested: { 1: ['{"name":"Ann","age":30,"vip":false,"note":null,"tags":["a","b"]}', ''], 2: ['[1,2]', '[]'] },
    });
    mods.cells.inspectCell(cell(0, 1), { canEdit: true });
    const panel = document.querySelector('.nested-inspector');
    [...panel.querySelectorAll('button')].find(b => b.textContent === 'Edit').click();
    const body = panel.querySelector('.nested-inspector-body');
    expect(body.classList.contains('nested-editing')).toBe(true);
    // collapsible as when reading
    expect(body.querySelectorAll('details.nested-node').length).toBe(2);
    const field = (label) => body.querySelector(`[aria-label="${label}"]`);
    const type = (input, text) => { input.value = text; input.dispatchEvent(new window.Event('input')); };

    type(field('name'), 'Zoe');
    type(field('note'), '42'); // a null takes what is typed: here a number
    type(field('tags › 1'), 'c');
    field('vip').value = 'true';
    field('vip').dispatchEvent(new window.Event('change'));

    const save = [...body.querySelectorAll('button')].find(b => b.textContent === 'Save');
    type(field('age'), 'thirty');
    expect(field('age').classList.contains('invalid')).toBe(true);
    expect(save.disabled).toBe(true);
    expect(body.querySelector('.nested-editor-error').textContent).toBe('1 value is not a number');
    save.click();
    expect(sent.filter(m => m.type === 'editCell')).toEqual([]);

    type(field('age'), '31');
    expect(save.disabled).toBe(false);
    save.click();
    expect(sent.at(-1)).toEqual({
      type: 'editCell', rowid: 0, columnIndex: 1,
      value: JSON.stringify({ name: 'Zoe', age: 31, vip: true, note: 42, tags: ['a', 'c'] }),
    });
    expect(document.querySelector('.nested-inspector')).toBeNull();
  });

  it('Cancel goes back to the tree, with the value unchanged', () => {
    show();
    mods.cells.inspectCell(cell(0, 2), { canEdit: true });
    const panel = document.querySelector('.nested-inspector');
    [...panel.querySelectorAll('button')].find(b => b.textContent === 'Edit').click();
    const input = panel.querySelector('[aria-label="0"]');
    input.value = '7';
    input.dispatchEvent(new window.Event('input'));
    [...panel.querySelectorAll('button')].find(b => b.textContent === 'Cancel').click();
    const body = panel.querySelector('.nested-inspector-body');
    expect(body.classList.contains('nested-editing')).toBe(false);
    expect(body.querySelector('.nested-input')).toBeNull();
    expect([...body.querySelectorAll('.nested-number')].map(n => n.textContent)).toEqual(['1', '2']);
    expect(sent.filter(m => m.type === 'editCell')).toEqual([]);
  });

  it('typed values keep their JSON type', () => {
    const { parseLeaf } = mods.inspector;
    expect(parseLeaf('007', 'string')).toEqual({ ok: true, value: '007' });
    expect(parseLeaf('', 'string')).toEqual({ ok: true, value: '' });
    expect(parseLeaf(' 1.5e3 ', 'number')).toEqual({ ok: true, value: 1500 });
    expect(parseLeaf('', 'number')).toEqual({ ok: true, value: null });
    expect(parseLeaf('12abc', 'number')).toEqual({ ok: false, value: null });
    expect(parseLeaf('-3', 'null')).toEqual({ ok: true, value: -3 });
    expect(parseLeaf('false', 'null')).toEqual({ ok: true, value: false });
    expect(parseLeaf('Rome', 'null')).toEqual({ ok: true, value: 'Rome' });
    expect(parseLeaf('  ', 'null')).toEqual({ ok: true, value: null });
  });

  it('Edit as JSON fills the panel: the text takes the height, the buttons stay in view', async () => {
    show();
    mods.cells.inspectCell(cell(0, 1), { canEdit: true });
    const panel = document.querySelector('.nested-inspector');
    [...panel.querySelectorAll('button')].find(b => b.textContent === 'Edit as JSON').click();
    const body = panel.querySelector('.nested-inspector-body');
    expect(body.classList.contains('nested-editing-raw')).toBe(true);
    expect(body.querySelector('.nested-editor-bar button')).not.toBeNull();
    const { readFileSync } = await import('fs');
    const css = readFileSync(new URL('../../media/styles.css', import.meta.url), 'utf8');
    expect(css).toMatch(/\.nested-inspector-body\.nested-editing-raw \{ display: flex; flex-direction: column;/);
    expect(css).toMatch(/\.nested-editing-raw \.nested-editor \{ flex: 1;/);
    expect(css).toMatch(/\.nested-editor-bar \{\s*position: sticky;/);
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
    expect([...document.querySelectorAll('.nested-inspector button')].map(b => b.textContent)).not.toContain('Edit');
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
