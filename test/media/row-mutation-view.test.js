/**
 * Webview: the view after a row is added or deleted. The webview guessed that
 * the extension had cleared the filters and the search when as many rows were
 * shown as the table has: a search or filters every row matches were dropped
 * here (the search box emptied) while the extension kept them — the next
 * filter chosen then replaced them all. The extension now says which apply.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

describe('The view after rows are added or deleted', () => {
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
      state: (await import('../../media/src/core/state.js')).state,
    };
    // Every row is in Rome and has an "a": the search and the filter match them all
    mods.dataPage.applyDataPage({
      headers: ['name', 'city'], columnTypes: ['VARCHAR', 'VARCHAR'],
      rows: [['Ann', 'Rome'], ['Dan', 'Rome'], ['Sam', 'Rome']], rowids: [0, 1, 2],
      totalRows: 3, filteredRows: 3, delimiter: 'Comma', fileName: 'people.csv', fileSize: 0, tableName: 'people',
      sort: { columnIndex: -1, direction: 'none' }, filters: { 1: ['Rome'] }, searchTerm: 'a', isDirty: false,
    }, { setOriginalHeaders: true });
    mods.renderer.renderHeader();
    mods.renderer.renderRows();
  });

  const searchBox = () => document.getElementById('searchInput');

  it('a row deleted under a search and a filter every row matches: they stay', () => {
    expect(searchBox().value).toBe('a');
    mods.dataPage.onRowMutation({ totalRows: 2, filteredRows: 2, filters: { 1: ['Rome'] }, searchTerm: 'a' });
    expect(mods.state.filters).toEqual({ 1: ['Rome'] });
    expect(mods.state.searchTerm).toBe('a');
    expect(searchBox().value).toBe('a');
  });

  it('a row added at the end (the extension clears the filters and the search): they go', () => {
    mods.dataPage.onRowMutation({ totalRows: 4, filteredRows: 4, filters: {}, searchTerm: '' });
    expect(mods.state.filters).toEqual({});
    expect(mods.state.searchTerm).toBe('');
    expect(searchBox().value).toBe('');
  });
});
