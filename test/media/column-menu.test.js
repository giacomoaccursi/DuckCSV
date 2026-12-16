/**
 * Webview: a column header's menu — insert, rename, move, delete the
 * column; not where columns can't change.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

let sent;

async function setup(bodyAttributes = '', extra = '') {
  vi.resetModules();
  const dom = new JSDOM(`<body ${bodyAttributes}><div id="app">${extra}
    <div id="tableContainer"><table id="csvTable"><thead id="tableHeader"></thead><tbody id="tableBody"></tbody></table></div>
    <div id="loadingContainer"></div><span id="stats"></span><input id="searchInput" />
  </div></body>`, { pretendToBeVisual: true });
  global.window = dom.window;
  global.document = dom.window.document;
  global.HTMLElement = dom.window.HTMLElement;
  global.Event = dom.window.Event;
  global.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  sent = [];
  global.acquireVsCodeApi = () => ({ postMessage: (m) => sent.push(m), getState: () => undefined, setState: () => {} });
  const { state } = await import('../../media/src/core/state.js');
  state.headers = ['a', 'b', 'c'];
  return import('../../media/src/ui/context-menu.js');
}

function header(index) {
  const th = document.createElement('th');
  th.className = 'sortable-header';
  th.dataset.columnIndex = String(index);
  document.getElementById('tableHeader').appendChild(th);
  return th;
}

describe("a column header's menu", () => {
  beforeEach(() => { sent = []; });

  it('insert, rename, move, delete; the ends say where it can\'t move', async () => {
    const { buildContextMenuItems } = await setup();
    const { items } = buildContextMenuItems({ target: header(0) });
    expect(items.map(i => [i.label, i.disabled])).toEqual([
      ['Insert column left', false], ['Insert column right', false], ['Rename column…', false],
      ['Move column left', true], ['Move column right', false], ['Delete column', false],
    ]);
    items.find(i => i.label === 'Rename column…').action();
    expect(sent.at(-1)).toEqual({ type: 'columnAction', action: 'rename', columnIndex: 0 });
    expect(buildContextMenuItems({ target: header(2) }).items.find(i => i.label === 'Move column right').disabled).toBe(true);
  });

  it('a column of JSON opens as JSON', async () => {
    const { buildContextMenuItems } = await setup();
    const { state } = await import('../../media/src/core/state.js');
    state.jsonColumns = ['b'];
    const items = buildContextMenuItems({ target: header(1) }).items;
    expect(items[0].label).toBe('Open column as JSON');
    items[0].action();
    expect(sent.at(-1)).toEqual({ type: 'openColumnAsJson', columnIndex: 1 });
    expect(buildContextMenuItems({ target: header(0) }).items[0].label).toBe('Insert column left');
  });

  it("all disabled, saying why: read-only, a query's result, a JSON file", async () => {
    for (const [attributes, extra, why] of [
      ['data-readonly="true"', '', 'This table is read-only'],
      ['data-query-active="true"', '', "Clear the query to change the table's columns"],
      ['', '<div id="jsonTree"></div>', "A JSON file's columns are its keys: change them in the tree"],
    ]) {
      const { buildContextMenuItems } = await setup(attributes, extra);
      const { items } = buildContextMenuItems({ target: header(1) });
      expect(items.every(i => i.disabled && i.title === why)).toBe(true);
    }
  });
});
