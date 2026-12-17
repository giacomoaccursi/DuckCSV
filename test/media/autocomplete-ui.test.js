/**
 * Webview: the suggestion list of the query bar.
 *
 *  - it opens under the word being typed (not at the start of the bar),
 *    moved left at the right edge, above the word when there is no room below
 *  - after a query result is shown, suggestions keep the file's columns
 *  - a function is inserted with its parentheses, the cursor inside
 *  - each suggestion shows what it is (column, table, function, keyword)
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { placeSuggestions } from '../../media/src/query/caret-position.js';

describe('Where the suggestions open', () => {
  const viewport = { width: 1000, height: 800 };
  const list = { width: 200, height: 150 };
  const bar = { left: 100, top: 50 };

  it('under the word: its position in the bar, one line down', () => {
    expect(placeSuggestions(bar, { left: 340, top: 4, lineHeight: 18 }, { left: 0, top: 0 }, list, viewport))
      .toEqual({ left: 440, top: 50 + 4 + 18 + 2 });
  });

  it('a word further right opens the list further right', () => {
    const near = placeSuggestions(bar, { left: 10, top: 4, lineHeight: 18 }, { left: 0, top: 0 }, list, viewport);
    const far = placeSuggestions(bar, { left: 300, top: 4, lineHeight: 18 }, { left: 0, top: 0 }, list, viewport);
    expect(far.left - near.left).toBe(290);
  });

  it('on the second line of the query, under that line', () => {
    expect(placeSuggestions(bar, { left: 0, top: 22, lineHeight: 18 }, { left: 0, top: 0 }, list, viewport).top).toBe(50 + 22 + 18 + 2);
  });

  it('a scrolled query bar is taken into account', () => {
    expect(placeSuggestions(bar, { left: 500, top: 60, lineHeight: 18 }, { left: 100, top: 40 }, list, viewport))
      .toEqual({ left: 500, top: 50 + 20 + 18 + 2 });
  });

  it('never past the right edge of the window', () => {
    expect(placeSuggestions(bar, { left: 950, top: 4, lineHeight: 18 }, { left: 0, top: 0 }, list, viewport).left).toBe(1000 - 200 - 4);
  });

  it('above the word when there is no room below', () => {
    const low = { left: 100, top: 700 };
    expect(placeSuggestions(low, { left: 0, top: 4, lineHeight: 18 }, { left: 0, top: 0 }, list, viewport).top).toBe(704 - 150 - 2);
  });
});

describe('The suggestion list in the webview', () => {
  let mods;
  let input;

  beforeEach(async () => {
    vi.resetModules();
    const dom = new JSDOM(`
      <div id="app">
        <textarea id="queryInput"></textarea>
        <div class="table-wrapper"><table><thead id="tableHeader"></thead><tbody id="tableBody"></tbody></table></div>
        <div id="tableContainer"></div><div id="loadingContainer"></div>
        <span id="stats"></span><input id="searchInput" />
      </div>`, { pretendToBeVisual: true });
    global.window = dom.window;
    global.document = dom.window.document;
    global.HTMLElement = dom.window.HTMLElement;
    global.Event = dom.window.Event;
    global.requestAnimationFrame = (cb) => setTimeout(cb, 0);
    global.acquireVsCodeApi = () => ({ postMessage: () => {}, getState: () => undefined, setState: () => {} });
    mods = {
      dataPage: await import('../../media/src/data/data-page.js'),
      query: await import('../../media/src/query/query.js'),
      state: await import('../../media/src/core/state.js'),
    };
    input = document.getElementById('queryInput');
  });

  const page = (extra) => ({
    headers: ['id', 'first_name', 'amount'], columnTypes: ['BIGINT', 'VARCHAR', 'DOUBLE'], rows: [], rowids: [],
    totalRows: 0, filteredRows: 0, delimiter: 'Comma', fileName: 'people.csv', fileSize: 0, tableName: 'people',
    sort: { columnIndex: -1, direction: 'none' }, filters: {}, searchTerm: '', isDirty: false, ...extra,
  });

  function type(text) {
    input.value = text;
    input.setSelectionRange(text.length, text.length);
    mods.query.showAutocomplete(input);
    return [...document.querySelectorAll('.ac-item')].map(el => ({ text: el.firstChild.textContent, badge: el.querySelector('.ac-badge')?.textContent }));
  }

  it('after a query result is shown, the file columns are suggested (not the result columns)', () => {
    mods.dataPage.applyDataPage(page(), { setOriginalHeaders: true });
    mods.dataPage.applyDataPage(page({ headers: ['first_name', 'n'], isQueryResult: true }), { setOriginalHeaders: true });
    const items = type('SELECT * FROM people WHERE am').map(i => i.text);
    expect(items).toContain('amount');
    expect(type('SELECT n').map(i => i.text)).not.toContain('n');
  });

  it('each suggestion shows what it is', () => {
    mods.dataPage.applyDataPage(page(), { setOriginalHeaders: true });
    expect(type('SELECT * FROM pe')).toContainEqual({ text: 'people', badge: 'table' });
    expect(type('SELECT * FROM people WHERE am')).toContainEqual({ text: 'amount', badge: 'column' });
    expect(type('SELECT upp')).toContainEqual({ text: 'upper', badge: 'function' });
  });

  it('a long name (a table named after its file) is shown whole: the list is as wide as it, up to the window', async () => {
    const long = 'part_00000_6ce4537c_9e29_4e02_b727_0955d1b8641f_c000_snappy';
    mods.dataPage.applyDataPage(page({ tableName: long, fileName: `${long}.parquet` }), { setOriginalHeaders: true });
    type('SELECT * FROM p');
    const item = [...document.querySelectorAll('.ac-item')].find(el => el.firstChild.textContent === long);
    expect(item).toBeDefined();
    expect(item.firstChild.className).toBe('ac-name');
    expect(item.title).toBe(long); // whole on hover, if the window is narrower still
    const { readFileSync } = await import('fs');
    const css = readFileSync(new URL('../../media/styles.css', import.meta.url), 'utf8');
    const rule = /\.ac-dropdown \{([^}]*)\}/.exec(css)[1];
    expect(rule).toMatch(/width: max-content/);
    expect(rule).toMatch(/max-width: calc\(100vw - 8px\)/);
    expect(rule).not.toMatch(/max-width: 420px/);
  });

  it('a function is inserted with its parentheses, the cursor inside', () => {
    mods.dataPage.applyDataPage(page(), { setOriginalHeaders: true });
    type('SELECT upp');
    mods.query.handleAutocompleteKeydown(new window.KeyboardEvent('keydown', { key: 'Tab' }));
    expect(input.value).toBe('SELECT upper()');
    expect(input.selectionStart).toBe('SELECT upper('.length);
  });

  describe('the cursor moved elsewhere: the suggestions were for where it was', () => {
    const open = () => document.querySelectorAll('.ac-item').length > 0;
    async function bound() {
      const { bindQueryBar } = await import('../../media/src/shared/bind-query-bar.js');
      bindQueryBar({
        queryInput: input, sendMessage: () => {}, isQueryRunning: () => false, setQueryRunning: () => {},
        isQueryActive: () => false, clearQuery: () => {},
        closeAutocomplete: mods.query.closeAutocomplete, handleAutocompleteKeydown: mods.query.handleAutocompleteKeydown,
        showAutocomplete: mods.query.showAutocomplete,
      });
      mods.dataPage.applyDataPage(page(), { setOriginalHeaders: true });
    }

    it('a click in the query closes them', async () => {
      await bound();
      type('SELECT * FROM people WHERE am');
      expect(open()).toBe(true);
      input.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
      expect(open()).toBe(false);
    });

    it('the focus given back by the page (a query run, an error) doesn\'t open them; a sort of a result doesn\'t give it', async () => {
      await bound();
      input.value = 'SELECT * FROM people WHERE am';
      const { focusQuietly } = await import('../../media/src/core/utils.js');
      focusQuietly(input);
      expect(document.activeElement).toBe(input);
      expect(open()).toBe(false);
      // A result sorted (no query running): the focus left where it is
      input.blur();
      mods.dataPage.applyDataPage(page({ isQueryResult: true, sort: { columnIndex: 1, direction: 'asc' } }), { setOriginalHeaders: true });
      expect(document.activeElement).not.toBe(input);
      expect(open()).toBe(false);
    });

    it('clicking into the query (it takes the focus) doesn\'t open them', async () => {
      await bound();
      input.value = 'SELECT * FROM people WHERE am';
      input.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
      input.dispatchEvent(new window.FocusEvent('focus'));
      expect(open()).toBe(false);
      // ...going to it with the keyboard still does
      await new Promise(resolve => setTimeout(resolve, 0));
      input.dispatchEvent(new window.FocusEvent('focus'));
      expect(open()).toBe(true);
    });

    it('moving the cursor along the line with the keyboard closes them', async () => {
      await bound();
      for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End']) {
        type('SELECT * FROM people WHERE am');
        input.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true }));
        expect(open(), key).toBe(false);
      }
      // up and down still choose a suggestion
      type('SELECT * FROM people WHERE am');
      input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      expect(open()).toBe(true);
    });
  });

  it('a column is inserted followed by a space', () => {
    mods.dataPage.applyDataPage(page(), { setOriginalHeaders: true });
    type('SELECT * FROM people WHERE am');
    mods.query.handleAutocompleteKeydown(new window.KeyboardEvent('keydown', { key: 'Enter' }));
    expect(input.value).toBe('SELECT * FROM people WHERE amount ');
  });
});
