/**
 * Webview: a JSON file's tree (media/src/json/json-tree.js) — its rows read
 * a page at a time, opened and closed, its lists shown as tables, search,
 * and the switch between the tree and the table.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

let sent;
let tree;

/** A message from the extension: a copy, as VS Code gives it. */
function post(data) {
  window.dispatchEvent(new window.MessageEvent('message', { data: JSON.parse(JSON.stringify(data)) }));
}

/** Answer the last request of `type` with `reply`. */
function answer(type, reply) {
  const request = [...sent].reverse().find(m => m.type === type);
  post({ ...reply, requestId: request.requestId });
  return request;
}

/** A row as read: "key: value 3 keys Table" (the twisty left out). */
const rowTexts = () => [...document.querySelectorAll('.json-row')].map(r =>
  [...r.children].filter(c => !c.classList.contains('json-twisty') && !c.classList.contains('json-row-act')).map(c => c.textContent).filter(Boolean).join(' ').replace(' :', ':'));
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
  const dom = new JSDOM(`<body><div id="app">
    <div class="toolbar"><button id="jsonTreeBtn">Tree</button><button id="jsonTableBtn">Table</button><button id="jsonListsBtn">▾</button></div>
    <div id="jsonBar"><div id="jsonPath"></div><div id="jsonActions"></div><span id="jsonInfo"></span></div>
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
  post({ type: 'jsonView', root: ROOT, fileName: 'shop.json', fileSize: 2048, table: null, view: 'tree', reset: true });
  const first = answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 3, nodes: TOP });
  expect(first).toMatchObject({ path: [], from: 0, limit: tree.PAGE });
});

describe('the tree', () => {
  it('shows the root open, its items with their kinds and sizes', () => {
    expect(document.body.dataset.jsonView).toBe('tree');
    expect(rowTexts()).toEqual([
      'shop.json: 3 keys',
      'name: "shop"',
      'orders: 450 items Show as table',
      'server: {port, tls} 2 keys',
    ]);
  });

  it("with no table yet, Table offers the file's lists; the one chosen is shown", () => {
    click(document.getElementById('jsonTableBtn'));
    answer('jsonLists', { type: 'jsonLists', lists: [
      { path: ['orders'], count: 450, itemKind: 'object' },
      { path: ['orders', '*', 'lines'], itemKind: 'object' },
    ] });
    const items = [...document.querySelectorAll('.context-menu-item')];
    expect(items.map(i => i.textContent)).toEqual(['[*] = every item, all in one table', 'shop.json.orders  ·  450 rows', 'shop.json.orders[*].lines']);
    expect(items[0].disabled).toBe(true);
    click(items[2]);
    expect(sent.at(-1)).toEqual({ type: 'jsonShowTable', path: ['orders', '*', 'lines'] });
  });

  it('opened in the tree, its list\'s table not read yet: Table asks for it (and so does Alt+T)', () => {
    post({ type: 'jsonView', root: ROOT, fileName: 'shop.json', table: ['orders'], view: 'tree', reset: false, tableLater: true });
    expect(document.body.dataset.jsonView).toBe('tree');
    click(document.getElementById('jsonTableBtn'));
    expect(sent.at(-1)).toEqual({ type: 'jsonShowTable', path: ['orders'] });
    // The table sent: Table shows it, nothing asked again
    post({ type: 'jsonView', root: ROOT, fileName: 'shop.json', table: ['orders'], view: 'table', reset: false });
    click(document.getElementById('jsonTreeBtn'));
    const before = sent.length;
    click(document.getElementById('jsonTableBtn'));
    expect(document.body.dataset.jsonView).toBe('table');
    expect(sent.slice(before).filter(m => m.type === 'jsonShowTable')).toEqual([]);
  });

  it('▾ offers them with a table shown too, the one shown ticked', () => {
    post({ type: 'jsonView', root: ROOT, fileName: 'shop.json', table: ['orders'], view: 'table', reset: false });
    click(document.getElementById('jsonListsBtn'));
    answer('jsonLists', { type: 'jsonLists', lists: [{ path: ['orders'], count: 450, itemKind: 'object' }] });
    expect(document.querySelector('.context-menu-item').textContent).toBe('✓ shop.json.orders  ·  450 rows');
  });

  it('a file with no lists says so', () => {
    click(document.getElementById('jsonTableBtn'));
    answer('jsonLists', { type: 'jsonLists', lists: [] });
    expect(document.querySelector('.context-menu-item').disabled).toBe(true);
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
    expect(document.getElementById('jsonPath').textContent).toBe('shop.json.server');
  });

  it('the bar: copy the path or the value, a list as a table, the lists of every item as one', () => {
    click(rowOf('orders'));
    answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 450, nodes: [order(0), order(1)] });
    expect(barButtons()).toEqual(['Copy path', 'Copy value', 'Expand', 'Collapse all', 'Show as table']);
    click([...document.querySelectorAll('#jsonActions button')].find(b => b.textContent === 'Copy path'));
    expect(sent.at(-1)).toEqual({ type: 'copyToClipboard', text: '$.orders' });

    click(rowOf('0:'));
    answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 2, nodes: [{ key: 'id', kind: 'number', value: '1' }, { key: 'lines', kind: 'array', count: 3, itemKind: 'object' }] });
    click(rowOf('lines'));
    expect(barButtons()).toEqual(['Copy path', 'Copy value', 'Expand', 'Collapse all', 'Show as table', 'Table shop.json.orders[*].lines']);
    click([...document.querySelectorAll('#jsonActions button')].at(-1));
    expect(sent.at(-1)).toEqual({ type: 'jsonShowTable', path: ['orders', '*', 'lines'] });
    // The table's view at once (its loading screen); the extension sends the table
    expect(document.body.dataset.jsonView).toBe('table');
  });

  it('switches to the table shown, and back to its list in the tree', () => {
    post({ type: 'jsonView', root: ROOT, fileName: 'shop.json', table: ['orders'], view: 'table', reset: false });
    expect(document.body.dataset.jsonView).toBe('table');
    expect(document.getElementById('jsonPath').textContent).toBe('Table shop.json.orders');
    expect(document.getElementById('jsonTableBtn').disabled).toBe(false);
    click(document.querySelector('#jsonActions button'));
    expect(document.body.dataset.jsonView).toBe('tree');
    const reveal = answer('jsonReveal', { type: 'jsonRevealed', path: ['orders'], levels: [{ from: 0, count: 3, nodes: TOP }] });
    expect(reveal.path).toEqual(['orders']);
    expect(document.querySelector('.json-row.selected').textContent).toContain('orders');
    click(document.getElementById('jsonTableBtn'));
    expect(document.body.dataset.jsonView).toBe('table');
  });

  it('from a list shown as the table, back to a list it is in', () => {
    post({ type: 'jsonView', root: ROOT, fileName: 'shop.json', table: ['orders', 3, 'lines'], tableLists: [[], ['orders']], view: 'table', reset: false });
    expect(document.getElementById('jsonPath').textContent).toBe('Table shop.json.orders[3].lines');
    expect(barButtons()).toEqual(['↑ Up', 'Show in tree', 'Expand columns']);
    click(document.querySelector('#jsonActions button'));
    expect(sent.at(-1)).toEqual({ type: 'jsonShowTable', path: ['orders'] });
  });

  it("the file's own list is called by the file's name, not $", () => {
    post({ type: 'jsonView', root: { key: '$', kind: 'array', count: 3 }, fileName: 'orders.json', table: [], tableLists: [], view: 'table', reset: true });
    expect(document.getElementById('jsonPath').textContent).toBe('Table orders.json');
    post({ type: 'jsonView', root: { key: '$', kind: 'array', count: 3 }, fileName: 'orders.json', table: ['*', 'lines'], tableLists: [[]], view: 'table', reset: false });
    expect(barButtons()[0]).toBe('↑ Up');
    expect(document.querySelector('#jsonActions button').title).toBe('Show orders.json, the list this one is in, as the table');
    expect(document.getElementById('jsonPath').textContent).toBe('Table orders.json[*].lines');
    expect(document.querySelector('#jsonPath .json-code').title).toMatch(/^\[\*\] = every item, all in one table/);
    click(document.getElementById('jsonListsBtn'));
    answer('jsonLists', { type: 'jsonLists', lists: [{ path: [], count: 3, itemKind: 'object' }, { path: ['*', 'lines'], itemKind: 'object' }] });
    expect([...document.querySelectorAll('.context-menu-item')].map(i => i.textContent)).toEqual(['[*] = every item, all in one table', 'orders.json  ·  3 rows', '✓ orders.json[*].lines']);
  });

  it("the table's nested columns opened up, and closed again", () => {
    post({ type: 'jsonView', root: ROOT, fileName: 'shop.json', table: ['orders'], view: 'table', reset: false });
    click([...document.querySelectorAll('#jsonActions button')].find(b => b.textContent === 'Expand columns'));
    expect(sent.at(-1)).toEqual({ type: 'jsonShowTable', path: ['orders'], flat: true });
    post({ type: 'jsonView', root: ROOT, fileName: 'shop.json', table: ['orders'], flat: true, view: 'table', reset: false });
    click([...document.querySelectorAll('#jsonActions button')].find(b => b.textContent === 'Collapse columns'));
    expect(sent.at(-1)).toEqual({ type: 'jsonShowTable', path: ['orders'], flat: false });
  });

  it('searches, lists the matches, and opens one in the tree', async () => {
    const input = document.getElementById('searchInput');
    input.value = 'bari';
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(document.getElementById('jsonResults').textContent).toContain('Searching');
    const match = { path: ['orders', 301, 'city'], text: 'Bari', inKey: false };
    answer('jsonSearch', { type: 'jsonSearchResult', matches: [match], more: false });
    expect(document.getElementById('jsonResults').textContent).toBe('1 matchshop.json.orders[301].cityBari');
    click(document.querySelector('.json-result'));
    answer('jsonReveal', { type: 'jsonRevealed', path: match.path, levels: [
      { from: 0, count: 3, nodes: TOP },
      { from: 251, count: 450, nodes: Array.from({ length: 199 }, (_, i) => order(251 + i)) },
      { from: 0, count: 1, nodes: [{ key: 'city', kind: 'string', value: 'Bari' }] },
    ] });
    expect(document.getElementById('jsonPath').textContent).toBe('shop.json.orders[301].city');
    expect(rowTexts()).toContain('… 251 before: show 200 more');

    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.getElementById('jsonResults').classList.contains('hidden')).toBe(true);
    expect(sent.at(-1)).toMatchObject({ type: 'jsonSearch', query: '' });
  });

  it("one search box: the tree's in the tree, the table's in the table, each keeping its text", async () => {
    const input = document.getElementById('searchInput');
    expect(input.placeholder).toBe('Search keys and values...');
    input.value = 'bari';
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 450));
    expect(sent.at(-1)).toMatchObject({ type: 'jsonSearch', query: 'bari' });
    expect(sent.some(m => m.type === 'search')).toBe(false);

    post({ type: 'jsonView', root: ROOT, fileName: 'shop.json', table: ['orders'], view: 'table', reset: false });
    expect(input.value).toBe('');
    expect(input.placeholder).toBe('Search...');
    input.value = 'rome';
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 350));
    expect(sent.at(-1)).toEqual({ type: 'search', term: 'rome' });
    click(document.getElementById('jsonTreeBtn'));
    expect(input.value).toBe('bari');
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

describe('changing the file from the tree', () => {
  const dblclick = (el) => el.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
  const editor = () => document.querySelector('.json-edit');
  const type = (text, k = 'Enter') => {
    editor().value = text;
    editor().dispatchEvent(new window.Event('input', { bubbles: true }));
    editor().dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true }));
  };
  const openServer = () => {
    click(rowOf('server'));
    answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 2, nodes: [{ key: 'port', kind: 'number', value: '80' }, { key: 'tls', kind: 'boolean', value: 'true' }] });
  };

  it('a value edited in its row: what is typed is its JSON (a string in quotes), else the text; shown at once', () => {
    dblclick(rowOf('name').querySelector('.json-str'));
    expect(editor().value).toBe('"shop"');
    // The string's text selected, its quotes not
    expect([editor().selectionStart, editor().selectionEnd]).toEqual([1, 5]);
    type('my "shop"');
    expect(sent.at(-1)).toMatchObject({ type: 'jsonEdit', op: 'set', path: ['name'], value: '"my \\"shop\\""' });
    expect(editor()).toBeNull();
    expect(rowTexts()[1]).toBe('name: "my "shop""');
    // A number typed without quotes: a number
    dblclick(rowOf('name').querySelector('.json-str'));
    type('42');
    expect(sent.at(-1)).toMatchObject({ op: 'set', path: ['name'], value: '42' });
    expect(rowTexts()[1]).toBe('name: 42');
    // In quotes: a string
    dblclick(rowOf('name').querySelector('.json-num'));
    type('"42"');
    expect(sent.at(-1)).toMatchObject({ op: 'set', path: ['name'], value: '"42"' });

    openServer();
    dblclick(rowOf('port'));
    expect(editor().value).toBe('80');
    type('[8080, 8081]');
    expect(sent.at(-1)).toMatchObject({ op: 'set', path: ['server', 'port'], value: '[8080, 8081]' });
    dblclick(rowOf('tls'));
    type('maybe');
    expect(sent.at(-1)).toMatchObject({ op: 'set', path: ['server', 'tls'], value: '"maybe"' });
  });

  it('text selected past the editor, or its own menu: still editing, nothing applied', () => {
    dblclick(rowOf('name').querySelector('.json-str'));
    const before = sent.length;
    editor().dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
    click(rowOf('orders'));
    expect(editor()).not.toBeNull();
    const menuEvent = new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    editor().dispatchEvent(menuEvent);
    expect(menuEvent.defaultPrevented).toBe(false);
    expect(editor()).not.toBeNull();
    expect(sent.length).toBe(before);
  });

  it('Escape leaves it as it was; an unchanged value is not sent', () => {
    const before = sent.length;
    dblclick(rowOf('name').querySelector('.json-str'));
    type('other', 'Escape');
    expect(editor()).toBeNull();
    dblclick(rowOf('name').querySelector('.json-str'));
    type('"shop"');
    expect(sent.length).toBe(before);
  });

  it('a key renamed by a double-click on it', () => {
    dblclick(rowOf('name').querySelector('.json-key'));
    expect(editor().value).toBe('name');
    type('title');
    expect(sent.at(-1)).toMatchObject({ op: 'rename', path: ['name'], key: 'title' });
  });

  it("moved with the keys: the selected row's + and −, not those under the mouse", () => {
    click(rowOf('name'));
    key('ArrowDown');
    expect(document.getElementById('jsonTree').dataset.keys).toBe('1');
    document.getElementById('jsonTree').dispatchEvent(new window.MouseEvent('mousemove', { bubbles: true }));
    expect(document.getElementById('jsonTree').dataset.keys).toBeUndefined();
  });

  it('Delete removes the value selected', () => {
    click(rowOf('name'));
    key('Delete');
    expect(sent.at(-1)).toMatchObject({ type: 'jsonEdit', op: 'remove', path: ['name'] });
  });

  it("after a change: what changed read again, what it made selected", () => {
    openServer();
    const edited = sent.length;
    post({ type: 'jsonEdited', refresh: ['server'], reset: false, drop: 'port', select: ['server', 'port'], replaced: false });
    const again = sent.slice(edited).filter(m => m.type === 'jsonChildren');
    expect(again.map(m => m.path)).toEqual([['server'], []]);
    answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 2, nodes: [{ key: 'port', kind: 'number', value: '9090' }, { key: 'tls', kind: 'boolean', value: 'true' }] });
    expect(rowTexts()).toContain('port: 9090');
    expect(document.getElementById('jsonPath').textContent).toBe('shop.json.server.port');
  });

  it('the menu: the changes that fit the value', () => {
    click(rowOf('orders'));
    answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 450, nodes: [order(0), order(1)] });
    rowOf('0:').dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true }));
    const labels = [...document.querySelectorAll('.context-menu-item')].map(b => b.textContent);
    expect(labels).toEqual(['Edit as JSON…', 'Add Key', 'Insert Item Before', 'Insert Item After', 'Duplicate', 'Delete', 'Copy Path', 'Copy Value']);
    click([...document.querySelectorAll('.context-menu-item')].find(b => b.textContent === 'Duplicate'));
    expect(sent.at(-1)).toMatchObject({ op: 'duplicate', path: ['orders', 0] });
  });

  it('a key added in its own row (+ on a row, or the menu): typed in place, its value as typed', () => {
    const editors = () => [...document.querySelectorAll('.json-edit')];
    const typeIn = (input, text, k) => {
      input.value = text;
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
      if (k) { input.dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true })); }
    };
    // + on the row of server: it opens, a row to type in at its end
    click(rowOf('server').querySelector('[data-act="add"]'));
    answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 2, nodes: [{ key: 'port', kind: 'number', value: '80' }, { key: 'tls', kind: 'boolean', value: 'true' }] });
    expect(editors().map(i => i.dataset.field)).toEqual(['key', 'value']);
    expect(document.activeElement).toBe(editors()[0]);
    const before = sent.length;
    typeIn(editors()[1], '"localhost"', 'Enter');
    expect(sent.length).toBe(before);
    expect(document.getElementById('jsonNotice').textContent).toBe('Write the key.');
    typeIn(editors()[0], 'host');
    typeIn(editors()[1], 'localhost', 'Enter');
    expect(sent.at(-1)).toMatchObject({ type: 'jsonEdit', op: 'insert', path: ['server'], key: 'host', value: '"localhost"', index: 2 });
    expect(editors()).toHaveLength(0);
    // Nothing typed: nothing added
    rowOf('server').dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true }));
    click([...document.querySelectorAll('.context-menu-item')].find(b => b.textContent === 'Add Key'));
    const asked = sent.length;
    editors()[0].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(editors()).toHaveLength(0);
    expect(sent.length).toBe(asked);
  });

  it("a real double-click (two clicks, the second one's count 2): the value edited, the key renamed, a list opened", () => {
    const twice = (el) => {
      el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, detail: 1 }));
      el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, detail: 2 }));
      // (its dblclick event, after: not done again)
      el.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
    };
    twice(rowOf('name').querySelector('.json-str'));
    expect(document.querySelector('.json-edit').value).toBe('"shop"');
    document.querySelector('.json-edit').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    twice(rowOf('name').querySelector('.json-key'));
    expect(document.querySelector('.json-edit').value).toBe('name');
    document.querySelector('.json-edit').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    // A closed object: its first click opens it, its second keeps it open
    twice(rowOf('server').querySelector('.json-summary'));
    expect(rowOf('server').getAttribute('aria-expanded')).toBe('true');
  });

  it('− deletes a row, Tab edits the next value, a double-click opens a list or object', () => {
    click(rowOf('server'));
    answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 2, nodes: [{ key: 'port', kind: 'number', value: '80' }, { key: 'tls', kind: 'boolean', value: 'true' }] });
    click(rowOf('port').querySelector('[data-act="remove"]'));
    expect(sent.at(-1)).toMatchObject({ type: 'jsonEdit', op: 'remove', path: ['server', 'port'] });
    dblclick(rowOf('port').querySelector('.json-num'));
    const editor = document.querySelector('.json-edit');
    editor.value = '81';
    editor.dispatchEvent(new window.Event('input', { bubbles: true }));
    editor.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    expect(sent.at(-1)).toMatchObject({ op: 'set', path: ['server', 'port'], value: '81' });
    expect(document.querySelector('.json-edit').value).toBe('true');
    expect(rowOf('tls').querySelector('.json-edit')).not.toBeNull();
    // A double-click on a closed object: open
    document.querySelector('.json-edit').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    click(rowOf('server'));
    dblclick(rowOf('server'));
    expect(rowOf('server').getAttribute('aria-expanded')).toBe('true');
  });

  it('a value edited as JSON: given whole by the extension', () => {
    rowOf('server').dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true }));
    click([...document.querySelectorAll('.context-menu-item')].find(b => b.textContent === 'Edit as JSON…'));
    answer('jsonValueText', { type: 'jsonValueText', text: '{"port": 80, "tls": true}' });
    expect(document.querySelector('.json-dialog-value').value).toBe('{"port": 80, "tls": true}');
    expect(document.querySelector('.json-dialog-title').textContent).toBe('Edit shop.json.server as JSON');
  });

  it("in the table: a change made from it keeps it; one undone from the tree reads it again", () => {
    post({ type: 'jsonView', root: ROOT, fileName: 'shop.json', table: ['orders'], view: 'table', reset: false });
    const before = sent.length;
    post({ type: 'jsonEdited', refresh: ['orders', 0], reset: true, select: ['orders', 0, 'id'], replaced: false, tableKept: true });
    expect(sent.slice(before).some(m => m.type === 'jsonShowTable')).toBe(false);
    post({ type: 'jsonEdited', refresh: [], reset: true, select: [], replaced: false, tableKept: false });
    expect(sent.slice(before).filter(m => m.type === 'jsonShowTable')).toEqual([{ type: 'jsonShowTable', path: ['orders'] }]);
  });

  it("a table shown before a change is read again when shown", () => {
    post({ type: 'jsonView', root: ROOT, fileName: 'shop.json', table: ['orders'], view: 'tree', reset: false });
    post({ type: 'jsonEdited', refresh: [], reset: false, select: ['name'], replaced: false });
    click(document.getElementById('jsonTableBtn'));
    expect(sent.at(-1)).toEqual({ type: 'jsonShowTable', path: ['orders'] });
  });
});

describe('finding your way', () => {
  const barButton = (label) => [...document.querySelectorAll('#jsonActions button')].find(b => b.textContent === label);

  it("the bar says the file's size and its root's size", () => {
    expect(document.getElementById('jsonInfo').textContent).toBe('2.0 KB · 3 keys');
  });

  it('Expand opens everything below, a page each, read together; Collapse all closes it', () => {
    const before = sent.length;
    click(barButton('Expand'));
    // One request for both
    const asked = sent.slice(before).filter(m => m.type.startsWith('json'));
    expect(asked).toMatchObject([{ type: 'jsonRead', reads: [{ path: ['orders'] }, { path: ['server'] }] }]);
    post({ type: 'jsonRead', requestId: asked[0].requestId, results: [
      { count: 450, nodes: [order(0)] },
      { count: 2, nodes: [{ key: 'port', kind: 'number', value: '80' }, { key: 'tls', kind: 'object', count: 1, keys: ['on'] }] },
    ] });
    // What it read is opened in turn
    expect(sent.at(-1)).toMatchObject({ type: 'jsonChildren', path: ['server', 'tls'] });
    click(barButton('Collapse all'));
    expect(rowTexts()).toHaveLength(4);
  });

  it('Alt+T switches to the table there is, and back', () => {
    post({ type: 'jsonView', root: ROOT, fileName: 'shop.json', table: ['orders'], view: 'tree', reset: false });
    document.dispatchEvent(new window.KeyboardEvent('keydown', { code: 'KeyT', key: 't', altKey: true, bubbles: true }));
    expect(document.body.dataset.jsonView).toBe('table');
    document.dispatchEvent(new window.KeyboardEvent('keydown', { code: 'KeyT', key: 't', altKey: true, bubbles: true }));
    expect(document.body.dataset.jsonView).toBe('tree');
  });

  it('a value deleted is said, with Undo', () => {
    click(rowOf('name'));
    key('Delete');
    answer('jsonEdit', { type: 'jsonEdited', refresh: [], reset: true, select: [], replaced: false, tableKept: false });
    const notice = document.getElementById('jsonNotice');
    expect(notice.textContent).toBe('Deleted shop.json.name.Undo');
    click(notice.querySelector('[data-act="undo"]'));
    expect(sent.at(-1)).toEqual({ type: 'undo' });
    expect(notice.classList.contains('hidden')).toBe(true);
  });

  it("the shortcuts list the tree's keys, the grid's, then the table's", async () => {
    const btn = document.createElement('button');
    btn.id = 'shortcutsBtn';
    document.body.appendChild(btn);
    const { bindShortcutsButton } = await import('../../media/src/ui/shortcuts-overlay.js');
    bindShortcutsButton();
    btn.click();
    expect([...document.querySelectorAll('.shortcuts-section')].map(s => s.textContent)).toEqual(['Tree', 'Grid', 'Table']);
    expect(document.querySelector('.shortcuts-desc').textContent).toBe('Move');
  });

  it('a value says how to edit it', () => {
    expect(rowOf('name').querySelector('.json-value').title).toBe('Double-click to edit · right-click for more');
  });
});

describe('values easier to read and to write', () => {
  const menu = (row, label) => {
    row.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true }));
    click([...document.querySelectorAll('.context-menu-item')].find(b => b.textContent === label));
  };

  it('a list or object closed shows how it starts', () => {
    click(rowOf('orders'));
    answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 2, nodes: [
      { ...order(0), preview: '{id: 1, lines: […]}' }, order(1),
    ] });
    expect(rowTexts()).toContain('0: {id: 1, lines: […]} 2 keys');
    expect(rowTexts()).toContain('1: {id, lines} 2 keys');
  });

  it('a long string, or one of several lines, is edited as text', () => {
    post({ type: 'jsonView', root: { key: '$', kind: 'object', count: 2 }, fileName: 'n.json', table: null, view: 'tree', reset: true });
    answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 2, nodes: [
      { key: 'note', kind: 'string', value: 'line 1\nline 2' },
      { key: 'long', kind: 'string', value: 'abc', bytes: 9000 },
    ] });
    click(rowOf('note'));
    key('F2');
    expect(document.querySelector('.json-dialog-value').value).toBe('line 1\nline 2');
    expect(document.querySelector('.json-dialog-label').textContent).toBe('Text');
    document.querySelector('.json-dialog-value').value = 'just "one" line';
    click(document.querySelector('.json-dialog-apply'));
    expect(sent.at(-1)).toMatchObject({ type: 'jsonEdit', op: 'set', path: ['note'], value: '"just \\"one\\" line"' });

    // Cut: read whole first
    click(rowOf('long'));
    key('F2');
    answer('jsonValueText', { type: 'jsonValueText', text: JSON.stringify('x'.repeat(9000)) });
    const box = document.querySelector('.json-dialog-value');
    expect(box.value).toHaveLength(9000);
    // A wide box, as tall as it can be, read from its start
    expect(document.querySelector('.json-dialog').classList.contains('json-dialog-wide')).toBe(true);
    expect(box.rows).toBe(30);
    expect([box.selectionStart, box.selectionEnd]).toEqual([0, 0]);
  });

  it('a new item of a list starts like its items: an object in its braces, inserted where asked', () => {
    click(rowOf('orders'));
    answer('jsonChildren', { type: 'jsonChildren', from: 0, count: 2, nodes: [order(0), order(1)] });
    menu(rowOf('0:'), 'Insert Item After');
    const editor = document.querySelector('.json-edit');
    expect(editor.value).toBe('{}');
    // Its row between the items, said with the place it goes to
    const texts = rowTexts();
    expect(texts.indexOf('1:')).toBe(texts.findIndex(t => t.startsWith('0:')) + 1);
    editor.value = '{"id": 9}';
    editor.dispatchEvent(new window.Event('input', { bubbles: true }));
    editor.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(sent.at(-1)).toMatchObject({ op: 'insert', path: ['orders'], index: 1, value: '{"id": 9}' });
    // Clicked away with nothing typed: nothing added
    menu(rowOf('0:'), 'Insert Item Before');
    const asked = sent.length;
    click(rowOf('orders'));
    expect(document.querySelector('.json-edit')).toBeNull();
    expect(sent.slice(asked).filter(m => m.type === 'jsonEdit')).toEqual([]);
  });
});

describe('from the table to the tree', () => {
  it("a cell's menu finds it in the tree, which opens there", async () => {
    post({ type: 'jsonView', root: ROOT, fileName: 'shop.json', table: ['orders'], view: 'table', reset: false });
    const { buildContextMenuItems } = await import('../../media/src/ui/context-menu.js');
    const td = document.createElement('td');
    td.className = 'editable-cell';
    td.dataset.rowid = '7';
    td.dataset.columnIndex = '2';
    document.getElementById('tableBody').appendChild(document.createElement('tr')).appendChild(td);
    const { items } = buildContextMenuItems({ target: td });
    items.find(i => i.label === 'Show in Tree').action();
    expect(sent.at(-1)).toEqual({ type: 'jsonShowRow', rowid: 7, columnIndex: 2 });
    post({ type: 'jsonRevealPath', path: ['orders', 7, 'lines'] });
    expect(document.body.dataset.jsonView).toBe('tree');
    expect(sent.at(-1)).toMatchObject({ type: 'jsonReveal', path: ['orders', 7, 'lines'] });
  });
});

describe('paths', () => {
  it('writes them, and finds the lists of every item', () => {
    expect(tree.pathText(['a b', 0, 'c'])).toBe('$["a b"][0].c');
    expect(tree.everyItemPath(['orders', 3, 'lines'])).toEqual(['orders', '*', 'lines']);
    expect(tree.everyItemPath(['orders', 3])).toBeNull();
    expect(tree.everyItemPath(['config', 'users'])).toBeNull();
    expect(tree.everyItemPath([0, 'a', 2, 'b'])).toEqual([0, 'a', '*', 'b']);
    expect(tree.filePath([], 'f.json')).toBe('f.json');
    expect(tree.filePath(['*', 'righe', '*', 'prodotto'], 'f.json')).toBe('f.json[*].righe[*].prodotto');
    expect(tree.filePath(['results', 3, 'first name'], 'f.json')).toBe('f.json.results[3]["first name"]');
  });
});
