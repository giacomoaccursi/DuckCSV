/**
 * Webview: a JSON file as nested tables (media/src/json/json-grid.js) — a
 * list of objects as a table, an object as its keys and values, what is in
 * a cell opened in it; and every change made in place: values, items, keys,
 * a key in every item (the columns).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

let sent;

/** A message from the extension: a copy, as VS Code gives it. */
function post(data) {
  window.dispatchEvent(new window.MessageEvent('message', { data: JSON.parse(JSON.stringify(data)) }));
}

/** Answer the last request of `type` (for `path`, if given) with `reply`. */
function answer(type, reply, path) {
  const request = [...sent].reverse().find(m => m.type === type && (!path || JSON.stringify(m.path) === JSON.stringify(path)));
  post({ ...reply, requestId: request.requestId });
  return request;
}

const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
const dblclick = (el) => el.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
const menu = (el) => el.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true }));
const menuLabels = () => [...document.querySelectorAll('.context-menu-item')].map(b => b.textContent);
const choose = (label) => click([...document.querySelectorAll('.context-menu-item')].find(b => b.textContent === label));
const grid = () => document.getElementById('jsonGrid');
const key = (k, extra = {}) => grid().dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true, ...extra }));
/** The cell of a path (its value's, or its row's). */
const cell = (path) => [...grid().querySelectorAll('td[data-p]')].find(td => td.dataset.p === JSON.stringify(path));
const missing = (path) => [...grid().querySelectorAll('td[data-missing]')].find(td => td.dataset.missing === JSON.stringify(path));
const header = (name) => [...grid().querySelectorAll('th.jg-col')].find(th => th.dataset.col === name);
const inputs = () => [...grid().querySelectorAll('.jg-input')];
function type(text, k = 'Enter', input = inputs()[0]) {
  input.value = text;
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  if (k) { input.dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true })); }
}
/** The rows of the outer table, as text (the buttons left out). */
function rows(table = grid().querySelector('table')) {
  return [...table.rows].filter(r => r.closest('table') === table).map(r => [...r.cells].filter(c => !c.classList.contains('jg-fill') && !c.classList.contains('jg-addcol')).map(c => {
    const copy = c.cloneNode(true);
    copy.querySelectorAll('button, table, .jg-more, .jg-add').forEach(b => b.remove());
    return copy.textContent.trim();
  }));
}
const lastEdit = () => [...sent].reverse().find(m => m.type === 'jsonEdit');

const ROOT = { key: '$', kind: 'array', count: 450, itemKind: 'object' };
const order = (i, extra = {}) => ({
  key: i, kind: 'object', count: 3, keys: ['id', 'customer', 'lines'],
  cells: [
    { key: 'id', kind: 'number', value: String(i + 1) },
    { key: 'customer', kind: 'object', count: 2, keys: ['name', 'city'], preview: `{name: "C${i}", city: "Rome"}` },
    { key: 'lines', kind: 'array', count: 2, itemKind: 'object', preview: '[{…}, {…}]' },
    ...(extra.note ? [{ key: 'note', kind: 'string', value: extra.note }] : []),
  ],
});
const ORDERS = Array.from({ length: 20 }, (_, i) => order(i, i === 1 ? { note: 'gift' } : {}));

async function setup(readonly = false) {
  vi.resetModules();
  const dom = new JSDOM(`<body${readonly ? ' data-readonly="1"' : ''}><div id="app">
    <div class="toolbar"><button id="jsonTreeBtn">Tree</button><button id="jsonGridBtn">Grid</button><button id="jsonTableBtn">Table</button><button id="jsonListsBtn">▾</button></div>
    <div id="jsonBar"><div id="jsonPath"></div><div id="jsonActions"></div><span id="jsonInfo"></span></div>
    <div id="jsonNotice" class="hidden"></div>
    <div id="jsonResults" class="hidden"></div>
    <div id="jsonTree" tabindex="0"><div class="json-tree-sizer"><div class="json-tree-rows"></div></div></div>
    <div id="jsonGrid" tabindex="0"></div>
    <div id="tableContainer"><table><thead id="tableHeader"></thead><tbody id="tableBody"></tbody></table></div>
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
  post({ type: 'jsonView', root: ROOT, fileName: 'orders.json', fileSize: 4096, table: null, view: 'tree', reset: true });
  answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 450, nodes: ORDERS.map(({ cells, ...n }) => n) });
  click(document.getElementById('jsonGridBtn'));
  const first = answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 450, nodes: ORDERS });
  expect(first).toMatchObject({ path: [], from: 0, limit: 20, cells: true });
}

beforeEach(() => setup());

describe('the grid', () => {
  it('a list of objects is a table: a row per item, a column per key, a cell an item lacks marked', () => {
    expect(document.body.dataset.jsonView).toBe('grid');
    const table = rows();
    expect(table[0]).toEqual(['#', 'id', '▸customer', '▸lines', 'note']);
    expect(table[1]).toEqual(['0', '1', '▸{name: "C0", city: "Rome"}2 keys', '▸[{…}, {…}]2 items', '—']);
    expect(table[2][4]).toBe('"gift"');
    expect(table).toHaveLength(21);
    expect(grid().querySelector('.jg-more').textContent).toBe('… 430 more: show 20 · show 100');
  });

  it('a long string cut by its cell: whole in its tooltip', () => {
    const OBJ = { key: '$', kind: 'object', count: 1, keys: ['text'] };
    post({ type: 'jsonView', root: OBJ, fileName: 'notes.json', table: null, reset: true });
    const long = 'a long note '.repeat(10);
    answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 1, nodes: [{ key: 'text', kind: 'string', value: long }] }, []);
    expect(grid().querySelector('.json-str').title).toBe(long);
  });

  it('a table that is not shown: back to the grid; Alt+T from the table too', () => {
    click(cell([1, 'lines']));
    click([...document.querySelectorAll('#jsonActions button')].find(b => b.textContent === 'Show as table'));
    expect(document.body.dataset.jsonView).toBe('table');
    post({ type: 'jsonView', root: ROOT, fileName: 'orders.json', table: null, view: 'tree', reset: false });
    expect(document.body.dataset.jsonView).toBe('grid');
    click(cell([1, 'lines']));
    click([...document.querySelectorAll('#jsonActions button')].find(b => b.textContent === 'Show as table'));
    post({ type: 'jsonView', root: ROOT, fileName: 'orders.json', table: [1, 'lines'], view: 'table', reset: false });
    document.dispatchEvent(new window.KeyboardEvent('keydown', { code: 'KeyT', altKey: true, bubbles: true }));
    expect(document.body.dataset.jsonView).toBe('grid');
  });

  it('a value on one line: its line breaks shown as ↵', async () => {
    const OBJ = { key: '$', kind: 'object', count: 1, keys: ['text'] };
    post({ type: 'jsonView', root: OBJ, fileName: 'notes.json', table: null, reset: true });
    answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 1, nodes: [{ key: 'text', kind: 'string', value: 'one\ntwo' }] }, []);
    expect(rows()).toEqual([['text', '"one↵two"']]);
  });

  it('more items on request', () => {
    click([...grid().querySelectorAll('.jg-more button')].find(b => b.textContent === 'show 100'));
    expect(sent.at(-1)).toMatchObject({ type: 'jsonChildren', path: [], from: 0, limit: 120, cells: true });
    answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 450, nodes: Array.from({ length: 120 }, (_, i) => order(i)) });
    expect(rows()).toHaveLength(121);
    expect(grid().querySelector('.jg-more').textContent).toBe('… 330 more: show 20 · show 100');
  });

  it('a list or object in a cell opens in it; a column opens in every row', () => {
    click(cell([0, 'customer']).querySelector('.jg-twisty'));
    answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 2, nodes: [{ key: 'name', kind: 'string', value: 'C0' }, { key: 'city', kind: 'string', value: 'Rome' }] }, [0, 'customer']);
    const inner = cell([0, 'customer']).querySelector('table');
    expect(rows(inner)).toEqual([['name', '"C0"'], ['city', '"Rome"']]);
    // The column's ▸: every row's
    click(header('lines').querySelector('.jg-twisty'));
    // Read together: one request
    const asked = sent.at(-1);
    expect(asked.type).toBe('jsonRead');
    expect(asked.reads.map(r => r.path)).toEqual(Array.from({ length: 20 }, (_, i) => [i, 'lines']));
    expect(header('lines').querySelector('.jg-twisty').textContent).toBe('▾');
  });

  it('an object is a table of its keys and values', async () => {
    const OBJ = { key: '$', kind: 'object', count: 2, keys: ['name', 'server'] };
    post({ type: 'jsonView', root: OBJ, fileName: 'settings.json', table: null, reset: true });
    answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 2, nodes: [{ key: 'name', kind: 'string', value: 'shop' }, { key: 'server', kind: 'object', count: 1, keys: ['port'], preview: '{port: 80}' }] }, []);
    expect(rows()).toEqual([['name', '"shop"'], ['server', '▸{port: 80}1 key']]);
    expect(grid().querySelector('.jg-add').textContent).toBe('+ Add key');
  });

  it('the bar: the path of the cell selected, and what to do with it', () => {
    click(cell([1, 'note']));
    expect(document.getElementById('jsonPath').textContent).toBe('orders.json[1].note');
    expect(cell([1, 'note']).classList.contains('selected')).toBe(true);
    const buttons = () => [...document.querySelectorAll('#jsonActions button')].map(b => b.textContent);
    expect(buttons()).toEqual(['Copy path', 'Copy value', 'Show in tree', 'Collapse all']);
    click(cell([1, 'lines']));
    expect(buttons()).toEqual(['Copy path', 'Copy value', 'Show as table', 'Show in tree', 'Expand all', 'Collapse all']);
    click([...document.querySelectorAll('#jsonActions button')].find(b => b.textContent === 'Copy path'));
    expect(sent.at(-1)).toEqual({ type: 'copyToClipboard', text: '$[1].lines' });
    click([...document.querySelectorAll('#jsonActions button')].find(b => b.textContent === 'Show as table'));
    expect(sent.at(-1)).toEqual({ type: 'jsonShowTable', path: [1, 'lines'] });
  });

  it('Show in tree: the tree, opened there', () => {
    click(cell([1, 'note']));
    click([...document.querySelectorAll('#jsonActions button')].find(b => b.textContent === 'Show in tree'));
    expect(document.body.dataset.jsonView).toBe('tree');
    expect(sent.at(-1)).toMatchObject({ type: 'jsonReveal', path: [1, 'note'] });
  });

  it("moved with the keys: the cell's own ×, not the one under the mouse; the mouse moved: under it again", () => {
    click(cell([0, 'id']));
    key('ArrowDown');
    // (styles.css shows the selected cell's × while the grid says it is moved with the keys)
    expect(grid().dataset.keys).toBe('1');
    grid().dispatchEvent(new window.MouseEvent('mousemove', { bubbles: true }));
    expect(grid().dataset.keys).toBeUndefined();
  });

  it('arrows move between cells; Enter opens a list, or edits a value', () => {
    click(cell([0, 'id']));
    key('ArrowRight');
    expect(document.getElementById('jsonPath').textContent).toBe('orders.json[0].customer');
    key('ArrowDown');
    expect(document.getElementById('jsonPath').textContent).toBe('orders.json[1].customer');
    key('Enter');
    expect(sent.at(-1)).toMatchObject({ type: 'jsonChildren', path: [1, 'customer'] });
    key('ArrowLeft');
    key('Enter');
    expect(inputs()[0].value).toBe('2');
  });

  it('search finds a value and shows it in the grid', () => {
    const search = document.getElementById('searchInput');
    search.value = 'gift';
    search.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    answer('jsonSearch', { type: 'jsonSearchResult', matches: [{ path: [1, 'note'], text: 'gift', inKey: false }], more: false });
    click(document.querySelector('.json-result'));
    answer('jsonReveal', { type: 'jsonRevealed', path: [1, 'note'], levels: [
      { from: 0, count: 450, nodes: ORDERS.map(({ cells, ...n }) => n) },
      { from: 0, count: 4, nodes: ORDERS[1].cells },
    ] });
    expect(document.body.dataset.jsonView).toBe('grid');
    expect(document.getElementById('jsonPath').textContent).toBe('orders.json[1].note');
  });
});

describe('changing the file from the grid', () => {
  it('a value edited in its cell: what is typed is its JSON (a string in quotes), else the text; shown at once', () => {
    dblclick(cell([1, 'note']));
    expect(inputs()[0].value).toBe('"gift"');
    expect([inputs()[0].selectionStart, inputs()[0].selectionEnd]).toEqual([1, 5]);
    type('42');
    expect(lastEdit()).toMatchObject({ op: 'set', path: [1, 'note'], value: '42' });
    expect(cell([1, 'note']).textContent).toBe('42×');
    dblclick(cell([1, 'note']));
    type('"42"');
    expect(lastEdit()).toMatchObject({ op: 'set', path: [1, 'note'], value: '"42"' });
    dblclick(cell([1, 'note']));
    type('to the door');
    expect(lastEdit()).toMatchObject({ op: 'set', path: [1, 'note'], value: '"to the door"' });
    expect(cell([1, 'note']).textContent).toBe('"to the door"×');
    dblclick(cell([0, 'id']));
    type('true');
    expect(lastEdit()).toMatchObject({ op: 'set', path: [0, 'id'], value: 'true' });
    const before = sent.length;
    dblclick(cell([0, 'id']));
    type('1', 'Escape');
    expect(inputs()).toHaveLength(0);
    expect(sent.length).toBe(before);
  });

  it('a quote at one end only: a string; text selected past the editor, or its own menu: still editing', () => {
    dblclick(cell([0, 'id']));
    type('368453"');
    expect(lastEdit()).toMatchObject({ op: 'set', path: [0, 'id'], value: '"368453"' });
    dblclick(cell([1, 'id']));
    type('"77', null);
    // Text selected from the editor to past it: the click it ends in is not a click away
    inputs()[0].dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
    click(cell([1, 'customer']));
    expect(inputs()).toHaveLength(1);
    // Its own menu (copy, paste): not the grid's, still editing
    const menuEvent = new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    inputs()[0].dispatchEvent(menuEvent);
    expect(menuEvent.defaultPrevented).toBe(false);
    expect(document.querySelectorAll('.context-menu-item')).toHaveLength(0);
    expect(inputs()).toHaveLength(1);
    inputs()[0].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(lastEdit()).toMatchObject({ op: 'set', path: [1, 'id'], value: '"77"' });
  });

  it('Tab: the value applied, the next cell of the row edited', () => {
    dblclick(cell([1, 'id']));
    type('20', 'Tab');
    expect(lastEdit()).toMatchObject({ op: 'set', path: [1, 'id'], value: '20' });
    // A list: not edited in its cell; the one after it is
    expect(inputs()).toHaveLength(0);
  });

  it('− deletes an item, × a key of an item; Undo is offered', () => {
    click(cell([2]).querySelector('[data-act="remove"]'));
    expect(lastEdit()).toMatchObject({ op: 'remove', path: [2] });
    click(cell([1, 'note']).querySelector('[data-act="remove"]'));
    expect(lastEdit()).toMatchObject({ op: 'remove', path: [1, 'note'] });
    post({ type: 'jsonEdited', requestId: lastEdit().requestId, refresh: [1], reset: true, select: [1], replaced: false });
    expect(document.getElementById('jsonNotice').textContent).toBe('Deleted orders.json[1].note.Undo');
  });

  it('+ in a cell an item lacks: typed in quotes in a column of strings; added at once', () => {
    click(missing([0, 'note']).querySelector('[data-act="addCell"]'));
    expect(inputs()[0].value).toBe('""');
    type('"call first"');
    expect(lastEdit()).toMatchObject({ op: 'insert', path: [0], key: 'note', value: '"call first"' });
    expect(cell([0, 'note']).textContent).toBe('"call first"×');
  });

  it('a change refused: said, and what is shown read again', () => {
    dblclick(cell([0, 'id']));
    type('7');
    expect(cell([0, 'id']).textContent).toBe('7×');
    const before = sent.length;
    post({ type: 'jsonFailed', requestId: lastEdit().requestId, message: 'No.' });
    expect(document.getElementById('jsonNotice').textContent).toBe('No.');
    expect(sent.slice(before).filter(m => m.type === 'jsonChildren').map(m => m.path)).toEqual([[]]);
  });

  it('+ Add item: a row to type it in, the keys of the others; the columns typed only', () => {
    click(grid().querySelector('[data-act="addItem"]'));
    expect(inputs().map(i => i.placeholder)).toEqual(['id', 'customer', 'lines', 'note']);
    expect(inputs().map(i => i.value)).toEqual(['', '', '', '""']);
    type('21', null, inputs()[0]);
    type('"new"', 'Enter', inputs()[3]);
    expect(lastEdit()).toMatchObject({ op: 'insert', path: [], index: 450, value: '{"id": 21, "note": "new"}' });
  });

  it('a new item with nothing typed: left out when clicked away, added with Enter', () => {
    const before = sent.filter(m => m.type === 'jsonEdit').length;
    click(grid().querySelector('[data-act="addItem"]'));
    click(cell([0, 'id']));
    expect(inputs()).toHaveLength(0);
    click(missing([0, 'note']).querySelector('[data-act="addCell"]'));
    click(cell([1, 'id']));
    expect(sent.filter(m => m.type === 'jsonEdit').length).toBe(before);
    click(grid().querySelector('[data-act="addItem"]'));
    type('7', null, inputs()[0]);
    click(cell([1, 'id']));
    expect(lastEdit()).toMatchObject({ op: 'insert', path: [], value: '{"id": 7}' });
  });

  it('Insert above, below, duplicate from the menu of a row', () => {
    menu(cell([3]));
    expect(menuLabels()).toEqual(['Insert Item Above', 'Insert Item Below', 'Duplicate Item', 'Delete Item', 'Edit Item as JSON…', 'Copy Path', 'Copy Value', 'Show in Tree']);
    choose('Insert Item Below');
    const row = grid().querySelector('tr.jg-new');
    expect([...row.parentElement.children].indexOf(row)).toBe(5);
    type('', 'Enter', inputs()[0]);
    expect(lastEdit()).toMatchObject({ op: 'insert', path: [], index: 4, value: '{}' });
  });

  it("an item removed: gone at once, what is open below the items after it moved with them", () => {
    click(cell([5, 'customer']).querySelector('.jg-twisty'));
    answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 0, nodes: [] }, [5, 'customer']);
    click(cell([2]).querySelector('[data-act="remove"]'));
    expect(cell([2, 'id']).textContent).toBe('4×');
    expect(cell([4, 'customer']).querySelector('.jg-twisty').textContent).toBe('▾');
    const removed = lastEdit();
    const before = sent.length;
    post({ type: 'jsonEdited', requestId: removed.requestId, refresh: [], reset: true, select: [2], replaced: false, root: { ...ROOT, count: 449 } });
    // Read again: the list it was in, not what is open in the items, which moved
    const again = sent.slice(before).filter(m => m.type === 'jsonChildren' && m.cells).map(m => m.path);
    expect(again).toEqual([[]]);
  });

  it('after a change: what it is in read again; after an undo, what is in that too', () => {
    const name = (i) => [{ key: 'name', kind: 'string', value: `C${i}` }, { key: 'city', kind: 'string', value: 'Rome' }];
    for (const i of [0, 1]) {
      click(cell([i, 'customer']).querySelector('.jg-twisty'));
      answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 2, nodes: name(i) }, [i, 'customer']);
    }
    dblclick(cell([0, 'customer', 'name']));
    type('"Ann"');
    let before = sent.length;
    post({ type: 'jsonEdited', requestId: lastEdit().requestId, refresh: [0, 'customer'], reset: false, drop: 'name', select: [0, 'customer', 'name'], replaced: false });
    const asked = () => sent.slice(before).flatMap(m => (m.type === 'jsonRead' ? m.reads : m.type === 'jsonChildren' ? [m] : [])).filter(m => m.cells).map(m => m.path);
    expect(asked()).toEqual([[], [0, 'customer']]);
    before = sent.length;
    post({ type: 'jsonEdited', refresh: [], reset: true, select: [], replaced: false });
    expect(asked()).toEqual([[], [0, 'customer'], [1, 'customer']]);
  });

  it('read together, answered once: drawn once; a cell opened drawn alone, not the whole grid', () => {
    click(header('lines').querySelector('.jg-twisty'));
    const loading = () => [...grid().querySelectorAll('.jg-note')].filter(n => n.textContent === 'Loading…').length;
    expect(loading()).toBe(20);
    const asked = sent.at(-1);
    post({ type: 'jsonRead', requestId: asked.requestId, results: asked.reads.map(() => ({ count: 0, nodes: [] })) });
    expect(loading()).toBe(0);
    // One cell opened: the rest of the grid not drawn again
    const other = cell([5, 'id']);
    click(cell([3, 'customer']).querySelector('.jg-twisty'));
    expect(cell([5, 'id'])).toBe(other);
    answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 1, nodes: [{ key: 'name', kind: 'string', value: 'C3' }] }, [3, 'customer']);
    expect(cell([5, 'id'])).toBe(other);
    expect(cell([3, 'customer', 'name']).textContent).toBe('"C3"');
  });

  it('drawn in place, the rest of the grid left as it is: a row added at the end, a new row typed in, a column renamed', () => {
    const other = cell([5, 'id']);
    // A row removed: drawn at once; read again, the row coming in at the end added, the others left
    click(cell([2]).querySelector('[data-act="remove"]'));
    const kept = cell([5, 'id']);
    post({ type: 'jsonEdited', requestId: lastEdit().requestId, refresh: [], reset: true, select: [2], replaced: false });
    answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 449, nodes: ORDERS.filter((_, i) => i !== 2).map((n, i) => ({ ...n, key: i })).concat([{ ...order(20), key: 19 }]) }, []);
    expect(cell([5, 'id'])).toBe(kept);
    expect(cell([19, 'id']).textContent).toBe('21×');
    expect(rows()).toHaveLength(21);
    // A new row typed in, and given up: in place
    const now = cell([5, 'id']);
    click(grid().querySelector('[data-act="addItem"]'));
    expect(grid().querySelectorAll('tr.jg-new')).toHaveLength(1);
    expect(cell([5, 'id'])).toBe(now);
    key('Escape', { target: inputs()[0] });
    inputs()[0]?.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(grid().querySelectorAll('tr.jg-new')).toHaveLength(0);
    expect(cell([5, 'id'])).toBe(now);
    // A column's key typed in its header: in place
    dblclick(header('note'));
    expect(inputs()).toHaveLength(1);
    expect(cell([5, 'id'])).toBe(now);
    inputs()[0].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(header('note').querySelector('.jg-col-name').textContent).toBe('note');
    expect(cell([5, 'id'])).toBe(now);
    expect(other).not.toBe(now);
  });

  it('a row removed or added in place: those after it numbered again, what is open in them too', () => {
    click(cell([5, 'customer']).querySelector('.jg-twisty'));
    answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 1, nodes: [{ key: 'name', kind: 'string', value: 'C5' }] }, [5, 'customer']);
    const sixth = cell([6, 'id']);
    click(cell([2]).querySelector('[data-act="remove"]'));
    // The same cell, numbered again
    expect(cell([5, 'id'])).toBe(sixth);
    expect(cell([5, 'id']).textContent).toBe('7×');
    expect([...rows()[6]][0]).toBe('5');
    expect(cell([4, 'customer', 'name']).textContent).toBe('"C5"');
    expect(rows()).toHaveLength(20);
    // A row added below the 3rd: those after it one further; no more rows than shown
    click(grid().querySelector('[data-act="addItem"]'));
    menu(cell([3]));
    choose('Insert Item Below');
    type('77', 'Enter', inputs()[0]);
    expect(lastEdit()).toMatchObject({ op: 'insert', path: [], index: 4, value: '{"id": 77}' });
    expect(cell([4, 'id']).textContent).toBe('77×');
    expect(cell([6, 'id'])).toBe(sixth);
    expect(cell([5, 'customer', 'name']).textContent).toBe('"C5"');
    expect(rows()).toHaveLength(21);
  });

  it('a column renamed or deleted in place: its cells and header only', () => {
    const other = cell([3, 'id']);
    dblclick(header('note'));
    type('remark');
    expect(header('remark').querySelector('.jg-col-name').textContent).toBe('remark');
    expect(cell([1, 'remark']).textContent).toBe('"gift"×');
    expect(cell([1, 'remark']).querySelector('.jg-cell-btn').title).toBe('Delete remark from this item');
    expect(missing([0, 'remark']).title).toBe('This item has no remark');
    expect(cell([3, 'id'])).toBe(other);
    click(header('remark').querySelector('[data-act="removeColumn"]'));
    expect(header('remark')).toBeUndefined();
    expect(missing([0, 'remark'])).toBeUndefined();
    expect(rows()[1]).toHaveLength(4);
    expect(cell([3, 'id'])).toBe(other);
  });

  it('undone or done again (not here): what is read again drawn, in place or whole', async () => {
    const renamed = ORDERS.map(n => ({ ...n, cells: n.cells.map(c => (c.key === 'note' ? { ...c, key: 'remark' } : c)) }));
    dblclick(header('note'));
    type('remark');
    post({ type: 'jsonEdited', requestId: lastEdit().requestId, refresh: [], reset: true, select: [], replaced: false });
    answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 450, nodes: renamed }, []);
    expect(header('remark')).toBeDefined();
    // Undone: the names it had
    post({ type: 'jsonEdited', refresh: [], reset: true, select: [], replaced: false });
    answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 450, nodes: ORDERS }, []);
    await new Promise(r => setTimeout(r, 300));
    expect(header('note')).toBeDefined();
    expect(header('remark')).toBeUndefined();
  });

  it('a column: renamed by a double-click on it, deleted from every item, added to every item', async () => {
    dblclick(header('note'));
    type('remark');
    expect(lastEdit()).toMatchObject({ op: 'renameKeyInItems', path: [], key: 'note', newKey: 'remark' });
    expect(header('note')).toBeUndefined();
    click(header('remark').querySelector('[data-act="removeColumn"]'));
    expect(lastEdit()).toMatchObject({ op: 'removeKeyFromItems', path: [], key: 'remark' });
    expect(header('remark')).toBeUndefined();
    click(grid().querySelector('[data-act="addColumn"]'));
    document.querySelector('.json-dialog-key').value = 'paid';
    document.querySelector('.json-dialog-value').value = 'false';
    click(document.querySelector('.json-dialog-apply'));
    await vi.waitFor(() => expect(lastEdit()).toMatchObject({ op: 'addKeyToItems', path: [], key: 'paid', value: 'false' }));
  });

  it('the menu of a column header', () => {
    menu(header('lines'));
    expect(menuLabels()).toEqual(['Open in Every Row', 'Rename Key in Every Item', 'Add a Key to Every Item…', 'Delete lines from Every Item', 'Copy Key']);
    choose('Open in Every Row');
    menu(header('lines'));
    expect(menuLabels()[0]).toBe('Close in Every Row');
    expect(header('lines').querySelector('.jg-twisty').title).toBe('Close it in every row shown');
  });

  it('Delete removes what is selected', () => {
    click(cell([0, 'id']));
    key('Delete');
    expect(lastEdit()).toMatchObject({ op: 'remove', path: [0, 'id'] });
  });

  it('a key of an object renamed, a key added', async () => {
    const OBJ = { key: '$', kind: 'object', count: 1, keys: ['name'] };
    post({ type: 'jsonView', root: OBJ, fileName: 'settings.json', table: null, reset: true });
    answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 1, nodes: [{ key: 'name', kind: 'string', value: 'shop' }] }, []);
    dblclick(grid().querySelector('td[data-key]'));
    type('title');
    expect(lastEdit()).toMatchObject({ op: 'rename', path: ['name'], key: 'title' });
    click(grid().querySelector('[data-act="addKey"]'));
    type('port', null, inputs()[0]);
    type('8080', 'Enter', inputs()[1]);
    expect(lastEdit()).toMatchObject({ op: 'insert', path: [], key: 'port', value: '8080' });
  });
});

describe('a copy to look at only', () => {
  beforeEach(() => setup(true));

  it('no − × +, and nothing edited', () => {
    expect(grid().querySelectorAll('.jg-del, .jg-plus, .jg-add')).toHaveLength(0);
    dblclick(cell([0, 'id']));
    expect(inputs()).toHaveLength(0);
  });
});
