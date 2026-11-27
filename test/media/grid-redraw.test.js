/**
 * Webview: a new grid (dataPage) arriving while the table is hidden by the
 * loading overlay (Save, reload) must be drawn with the table visible.
 *
 * The virtual scroller measures the scroll container to decide which rows to
 * draw: measured while hidden (display: none, scrollTop and height read as 0)
 * it drew the rows at the top, then the table came back scrolled further down
 * and stayed empty until the user scrolled.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

const HTML = `
  <div id="app">
    <div id="loadingContainer" class="loading-container hidden"><span class="loading-text"></span></div>
    <div id="tableContainer" class="table-container hidden">
      <div class="table-wrapper" style="height:400px;overflow:auto">
        <table><thead id="tableHeader"></thead><tbody id="tableBody"></tbody></table>
      </div>
    </div>
    <span id="stats"></span><input id="searchInput" />
  </div>`;

const payload = () => ({
  headers: ['id'], columnTypes: ['BIGINT'], rows: Array.from({ length: 50 }, (_, i) => [String(i)]),
  rowids: Array.from({ length: 50 }, (_, i) => i),
  totalRows: 50_000, filteredRows: 50_000, delimiter: 'Comma', fileName: 'big.csv', fileSize: 0, tableName: 'big',
  sort: { columnIndex: -1, direction: 'none' }, filters: {}, searchTerm: '', isDirty: false,
});

describe('Drawing a new grid after the loading overlay', () => {
  let mods;

  beforeEach(async () => {
    vi.resetModules();
    const dom = new JSDOM(HTML, { pretendToBeVisual: true });
    global.window = dom.window;
    global.document = dom.window.document;
    global.HTMLElement = dom.window.HTMLElement;
    global.Event = dom.window.Event;
    global.requestAnimationFrame = (cb) => setTimeout(cb, 0);
    global.acquireVsCodeApi = () => ({ postMessage: () => {}, getState: () => undefined, setState: () => {} });
    mods = {
      ui: await import('../../media/src/ui/ui.js'),
      dataPage: await import('../../media/src/data/data-page.js'),
      bus: await import('../../media/src/core/event-bus.js'),
    };
  });

  const tableHidden = () => document.getElementById('tableContainer').classList.contains('hidden');

  it('the table is visible when the rows are drawn (after Saving...)', () => {
    let hiddenWhileDrawing;
    mods.bus.on('data:pageApplied', () => { hiddenWhileDrawing = tableHidden(); });

    mods.dataPage.applyDataPage(payload()); // the grid before the save
    mods.ui.showLoading('Saving...');        // Save: the overlay hides the table
    expect(tableHidden()).toBe(true);

    mods.dataPage.applyDataPage(payload()); // the grid sent after the save
    expect(hiddenWhileDrawing).toBe(false);
    expect(tableHidden()).toBe(false);
  });

  it('also on the first load and on reloads (Loading...)', () => {
    let hiddenWhileDrawing;
    mods.bus.on('data:pageApplied', () => { hiddenWhileDrawing = tableHidden(); });
    mods.ui.showLoading('Loading big.csv...');
    mods.dataPage.applyDataPage(payload());
    expect(hiddenWhileDrawing).toBe(false);
  });
});
