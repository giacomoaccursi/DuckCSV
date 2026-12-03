/**
 * Webview: an error while a table is on screen.
 *
 * Every error replaced the table with the panel-wide error: typing "a" into
 * a number column of a Parquet file (refused, the cell put back) made the
 * whole grid disappear until something else redrew it. With a table on
 * screen an error is a notice above it, the table stays; the panel-wide
 * error is for a file that could not be opened.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'fs';

const HTML = `
  <div id="app">
    <div id="errorContainer" class="error-container hidden"><div class="error-message"><span id="errorText"></span></div></div>
    <div id="errorNotice" class="error-notice hidden" role="alert"><span id="errorNoticeText"></span><button id="errorNoticeClose" class="error-notice-close" aria-label="Dismiss">×</button></div>
    <div id="loadingContainer" class="loading-container hidden"><span class="loading-text"></span></div>
    <div id="tableContainer" class="table-container"><table><thead id="tableHeader"></thead><tbody id="tableBody"></tbody></table></div>
    <span id="stats"></span>
  </div>`;

const REFUSED = '"a" doesn\'t fit column "YTDreturn" (DOUBLE) of this Parquet file, whose column types are kept. To change types, Save As CSV.';

describe('An error while a table is on screen', () => {
  let ui;
  let state;
  const shown = (id) => !document.getElementById(id).classList.contains('hidden');

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    const dom = new JSDOM(HTML);
    global.window = dom.window;
    global.document = dom.window.document;
    global.HTMLElement = dom.window.HTMLElement;
    ui = await import('../../media/src/ui/ui.js');
    state = (await import('../../media/src/core/state.js')).state;
  });

  it('a refused edit: the table stays, the reason is shown above it', () => {
    state.headers = ['id', 'YTDreturn'];
    ui.showError(REFUSED);
    expect(shown('tableContainer')).toBe(true);
    expect(shown('errorContainer')).toBe(false);
    expect(shown('errorNotice')).toBe(true);
    expect(document.getElementById('errorNoticeText').textContent).toBe(REFUSED);
  });

  it('the notice can be dismissed, and goes away by itself', () => {
    state.headers = ['id'];
    ui.showError('first');
    document.getElementById('errorNoticeClose').click();
    expect(shown('errorNotice')).toBe(false);
    ui.showError('second');
    expect(shown('errorNotice')).toBe(true);
    vi.advanceTimersByTime(15_000);
    expect(shown('errorNotice')).toBe(false);
  });

  it('an error under the loading overlay (a reload) brings the table back with the notice', () => {
    state.headers = ['id'];
    ui.showLoading('Saving...');
    expect(shown('tableContainer')).toBe(false);
    ui.showError('the engine stopped');
    expect(shown('loadingContainer')).toBe(false);
    expect(shown('tableContainer')).toBe(true);
    expect(shown('errorNotice')).toBe(true);
  });

  it('no table yet (the file could not be opened): the error fills the panel', () => {
    state.headers = [];
    ui.showError('Cannot read "x.csv": permission denied.');
    expect(shown('tableContainer')).toBe(false);
    expect(shown('errorContainer')).toBe(true);
    expect(document.getElementById('errorText').textContent).toMatch(/permission denied/);
  });

  it('every panel has the notice (shared page shell)', () => {
    const shell = readFileSync(new URL('../../src/panels/htmlBuilder.ts', import.meta.url), 'utf8');
    expect(shell).toMatch(/<div id="errorNotice" class="error-notice hidden" role="alert">/);
    expect(shell).toMatch(/id="errorNoticeClose"/);
  });
});
