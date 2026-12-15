/**
 * Webview: a JSON file's tree (media/src/json/json-tree.js) — its rows read
 * a page at a time, opened and closed, its lists shown as tables, search,
 * and the switch between the tree and the table.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

let sent;
let tree;

function post(data) {
  window.dispatchEvent(new window.MessageEvent('message', { data }));
}

/** Answer the last request of `type` with `reply`. */
function answer(type, reply) {
  const request = [...sent].reverse().find(m => m.type === type);
  post({ ...reply, requestId: request.requestId });
  return request;
}

/** A row as read: "key: value 3 keys Table" (the twisty left out). */
const rowTexts = () => [...document.querySelectorAll('.json-row')].map(r =>
  [...r.children].filter(c => !c.classList.contains('json-twisty')).map(c => c.textContent).filter(Boolean).join(' ').replace(' :', ':'));
const rowOf = (text) => [...document.querySelectorAll('.json-row')].find(r => r.textContent.includes(text));
const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
const key = (k, extra = {}) => document.getElementById('jsonTree').dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true, ...extra }));
async function scrollTo(top) {
  const el = document.getElementById('jsonTree');
  el.scrollTop = top;
  el.dispatchEvent(new window.Event('scroll'));
  await new Promise(resolve => setTimeout(resolve, 5));
}
const barButtons = () => [...document.querySelectorAll('#jsonActions button')].map(b => b.textContent);

const ROOT = { key: '$', kind: 'object', count: 3, keys: ['name', 'orders', 'server'] };
const TOP = [
  { key: 'name', kind: 'string', value: 'shop' },
  { key: 'orders', kind: 'array', count: 450, itemKind: 'object' },
  { key: 'server', kind: 'object', count: 2, keys: ['port', 'tls'] },
];
const order = (i) => ({ key: i, kind: 'object', count: 2, keys: ['id', 'lines'] });

beforeEach(async () => {
  vi.resetModules();
  const dom = new JSDOM(`<body data-readonly="true"><div id="app">
    <div class="toolbar"><button id="jsonTreeBtn">Tree</button><button id="jsonTableBtn">Table</button></div>
    <div id="jsonBar"><div id="jsonPath"></div><div id="jsonActions"></div><input id="jsonSearch" /></div>
    <div id="jsonNotice" class="hidden"></div>
    <div id="jsonResults" class="hidden"></div>
    <div id="jsonTree" tabindex="0"><div class="json-tree-sizer"><div class="json-tree-rows"></div></div></div>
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
  tree = await import('../../media/src/json/json-tree.js');
  post({ type: 'jsonView', root: ROOT, fileName: 'shop.json', table: null, view: 'tree', reset: true });
  const first = answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 3, nodes: TOP });
  expect(first).toMatchObject({ path: [], from: 0, limit: tree.PAGE });
});

describe('the tree', () => {
  it('shows the root open, its items with their kinds and sizes', () => {
    expect(document.body.dataset.jsonView).toBe('tree');
    expect(rowTexts()).toEqual([
      'shop.json: 3 keys',
      'name: "shop"',
      'orders: 450 items Table',
      'server: {port, tls} 2 keys',
    ]);
    expect(document.getElementById('jsonTableBtn').disabled).toBe(true);
  });

  it('opens a list a page at a time, and reads more on request', async () => {
    click(rowOf('orders'));
    const request = answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 450, nodes: Array.from({ length: 200 }, (_, i) => order(i)) });
    expect(request.path).toEqual(['orders']);
    // Drawn when scrolled to
    expect(rowOf('more:')).toBeUndefined();
    await scrollTo(200 * tree.ROW_HEIGHT);
    expect(rowOf('more:').textContent).toContain('250 more: show 200');
    click(rowOf('more:').querySelector('button'));
    const next = answer('jsonChildren', { type: 'jsonChildren', from: 200, count: 450, nodes: Array.from({ length: 200 }, (_, i) => order(200 + i)) });
    expect(next).toMatchObject({ path: ['orders'], from: 200, limit: 200 });
    // Only the rows on screen are drawn
    expect(document.querySelectorAll('.json-row').length).toBeLessThan(100);
    expect(document.querySelector('.json-tree-sizer').style.height).toBe(`${(4 + 400 + 1) * tree.ROW_HEIGHT}px`);
  });

  it('a click closes an open item; the keys move and open', () => {
    click(rowOf('server'));
    answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 2, nodes: [{ key: 'port', kind: 'number', value: '80' }, { key: 'tls', kind: 'boolean', value: 'true' }] });
    expect(rowTexts()).toContain('port: 80');
    click(rowOf('server'));
    expect(rowTexts()).not.toContain('port: 80');

    key('ArrowRight');
    expect(rowTexts()).toContain('port: 80');
    key('ArrowDown');
    expect(document.querySelector('.json-row.selected').textContent).toContain('port');
    key('ArrowLeft');
    expect(document.querySelector('.json-row.selected').textContent).toContain('server');
    expect(document.getElementById('jsonPath').textContent).toBe('$.server');
  });

  it('the bar: copy the path or the value, a list as a table, the lists of every item as one', () => {
    click(rowOf('orders'));
    answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 450, nodes: [order(0), order(1)] });
    expect(barButtons()).toEqual(['Copy path', 'Copy value', 'Show as table']);
    click([...document.querySelectorAll('#jsonActions button')].find(b => b.textContent === 'Copy path'));
    expect(sent.at(-1)).toEqual({ type: 'copyToClipboard', text: '$.orders' });

    click(rowOf('0:'));
    answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 2, nodes: [{ key: 'id', kind: 'number', value: '1' }, { key: 'lines', kind: 'array', count: 3, itemKind: 'object' }] });
    click(rowOf('lines'));
    expect(barButtons()).toEqual(['Copy path', 'Copy value', 'Show as table', 'Table of all: $.orders[*].lines']);
    click([...document.querySelectorAll('#jsonActions button')].at(-1));
    expect(sent.at(-1)).toEqual({ type: 'jsonShowTable', path: ['orders', '*', 'lines'] });
    // The table's view at once (its loading screen); the extension sends the table
    expect(document.body.dataset.jsonView).toBe('table');
  });

  it('switches to the table shown, and back to its list in the tree', () => {
    post({ type: 'jsonView', root: ROOT, fileName: 'shop.json', table: ['orders'], view: 'table', reset: false });
    expect(document.body.dataset.jsonView).toBe('table');
    expect(document.getElementById('jsonPath').textContent).toBe('Table of $.orders');
    expect(document.getElementById('jsonTableBtn').disabled).toBe(false);
    click(document.querySelector('#jsonActions button'));
    expect(document.body.dataset.jsonView).toBe('tree');
    const reveal = answer('jsonReveal', { type: 'jsonRevealed', path: ['orders'], levels: [{ from: 0, count: 3, nodes: TOP }] });
    expect(reveal.path).toEqual(['orders']);
    expect(document.querySelector('.json-row.selected').textContent).toContain('orders');
    click(document.getElementById('jsonTableBtn'));
    expect(document.body.dataset.jsonView).toBe('table');
  });

  it('searches, lists the matches, and opens one in the tree', async () => {
    const input = document.getElementById('jsonSearch');
    input.value = 'bari';
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(document.getElementById('jsonResults').textContent).toContain('Searching');
    const match = { path: ['orders', 301, 'city'], text: 'Bari', inKey: false };
    answer('jsonSearch', { type: 'jsonSearchResult', matches: [match], more: false });
    expect(document.getElementById('jsonResults').textContent).toBe('1 match$.orders[301].cityBari');
    click(document.querySelector('.json-result'));
    answer('jsonReveal', { type: 'jsonRevealed', path: match.path, levels: [
      { from: 0, count: 3, nodes: TOP },
      { from: 251, count: 450, nodes: Array.from({ length: 199 }, (_, i) => order(251 + i)) },
      { from: 0, count: 1, nodes: [{ key: 'city', kind: 'string', value: 'Bari' }] },
    ] });
    expect(document.getElementById('jsonPath').textContent).toBe('$.orders[301].city');
    expect(rowTexts()).toContain('… 251 before: show 200 more');

    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.getElementById('jsonResults').classList.contains('hidden')).toBe(true);
    expect(sent.at(-1)).toMatchObject({ type: 'jsonSearch', query: '' });
  });

  it('a request that failed is said, and the tree kept', () => {
    click(rowOf('server'));
    answer('jsonChildren', { type: 'jsonFailed', message: '"shop.json" can\'t be read as JSON: expected ":" at line 9, column 3.' });
    expect(document.getElementById('jsonNotice').textContent).toMatch(/line 9/);
    expect(document.getElementById('jsonNotice').classList.contains('hidden')).toBe(false);
    expect(rowTexts()[0]).toBe('shop.json: 3 keys');
  });

  it('long values are cut, and say so', () => {
    post({ type: 'jsonView', root: { key: '$', kind: 'string', value: 'abc', bytes: 90_000 }, fileName: 's.json', table: null, view: 'tree', reset: true });
    expect(rowTexts()).toEqual(['s.json: "abc…"']);
    expect(document.querySelector('.json-str').title).toMatch(/90,000 bytes/);
  });
});

describe('paths', () => {
  it('writes them, and finds the lists of every item', () => {
    expect(tree.pathText(['a b', 0, 'c'])).toBe('$["a b"][0].c');
    expect(tree.everyItemPath(['orders', 3, 'lines'])).toEqual(['orders', '*', 'lines']);
    expect(tree.everyItemPath(['orders', 3])).toBeNull();
    expect(tree.everyItemPath(['config', 'users'])).toBeNull();
    expect(tree.everyItemPath([0, 'a', 2, 'b'])).toEqual([0, 'a', '*', 'b']);
  });
});
