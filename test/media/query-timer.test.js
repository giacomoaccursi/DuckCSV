/**
 * Webview: how long a query takes, next to the query bar (like Athena's
 * "Run time"). Counting while it runs, kept with its result — also while the
 * result is sorted or filtered — and gone when the query is cleared. A failed
 * or stopped query says so, with its time.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

describe('Query timer', () => {
  let mods;
  let timer;
  let sent;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date(2026, 10, 29, 10, 0, 0));
    vi.resetModules();
    const dom = new JSDOM(`
      <div id="app">
        <div class="query-bar"><textarea id="queryInput"></textarea><span id="queryTimer" class="query-timer" role="timer" hidden></span>
          <button id="queryRunBtn"></button><button id="queryClearBtn"></button></div>
        <div id="queryError" class="query-error hidden"><span id="queryErrorText"></span></div>
        <div id="tableContainer"><div class="table-wrapper"><table><thead id="tableHeader"></thead><tbody id="tableBody"></tbody></table></div></div>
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
      timer: await import('../../media/src/query/query-timer.js'),
      query: await import('../../media/src/query/query.js'),
      dataPage: await import('../../media/src/data/data-page.js'),
    };
    timer = document.getElementById('queryTimer');
  });

  afterEach(() => { vi.useRealTimers(); });

  const page = (extra) => ({
    headers: ['id'], columnTypes: ['INTEGER'], rows: [['1']], rowids: [0],
    totalRows: 1000, filteredRows: 1000, delimiter: 'Comma', fileName: 'a.csv', fileSize: 0, tableName: 'a',
    sort: { columnIndex: -1, direction: 'none' }, filters: {}, searchTerm: '', isDirty: false, ...extra,
  });

  it('counts while the query runs, then keeps its time with the number of rows', () => {
    mods.query.setQueryRunning(true);
    expect(timer.hidden).toBe(false);
    expect(timer.textContent).toBe('Running 0.0 s');
    vi.advanceTimersByTime(1250);
    expect(timer.textContent).toBe('Running 1.2 s');
    vi.advanceTimersByTime(30);
    mods.dataPage.applyDataPage(page({ isQueryResult: true, filteredRows: 59, totalRows: 59 }));
    expect(timer.textContent).toBe('✓ 1.28 s · 59 rows');
    expect(timer.title).toBe('Query ran in 1.28 s (finished at 10:00:01)');
    expect(timer.classList.contains('query-timer-done')).toBe(true);
    // it no longer moves
    vi.advanceTimersByTime(5000);
    expect(timer.textContent).toBe('✓ 1.28 s · 59 rows');
  });

  it('stays while the result is sorted or filtered; goes when the query is cleared', () => {
    mods.query.setQueryRunning(true);
    vi.advanceTimersByTime(400);
    mods.dataPage.applyDataPage(page({ isQueryResult: true, filteredRows: 1, totalRows: 1 }));
    const shown = timer.textContent;
    expect(shown).toBe('✓ 0.40 s · 1 row');
    mods.dataPage.applyDataPage(page({ isQueryResult: true, filteredRows: 1, totalRows: 1, sort: { columnIndex: 0, direction: 'desc' } }));
    expect(timer.textContent).toBe(shown);
    mods.query.clearQuery();
    expect(timer.hidden).toBe(true);
    expect(timer.textContent).toBe('');
    expect(sent.at(-1)).toEqual({ type: 'clearQuery' });
  });

  it('the file\'s own rows shown again (not a result) remove a result\'s time; "Stopped" stays', () => {
    mods.query.setQueryRunning(true);
    mods.dataPage.applyDataPage(page({ isQueryResult: true }));
    mods.dataPage.applyDataPage(page());
    expect(timer.hidden).toBe(true);
    mods.query.setQueryRunning(true);
    vi.advanceTimersByTime(2000);
    mods.query.setQueryRunning(false); // stopped: the engine restarts and shows the file again
    mods.dataPage.applyDataPage(page());
    expect(timer.textContent).toBe('Stopped after 2.00 s');
  });

  it('a failed query says so, with its time; a new query starts from zero', () => {
    mods.query.setQueryRunning(true);
    vi.advanceTimersByTime(1500);
    // as main.js does on 'queryError'
    mods.query.setQueryRunning(false);
    mods.timer.failQueryTimer();
    mods.query.showQueryError('Binder Error: column "x" not found');
    expect(timer.textContent).toBe('Failed after 1.50 s');
    expect(timer.classList.contains('query-timer-failed')).toBe(true);
    mods.query.setQueryRunning(true);
    expect(timer.textContent).toBe('Running 0.0 s');
  });

  it('a stopped query says so', () => {
    mods.query.setQueryRunning(true);
    vi.advanceTimersByTime(65_000);
    expect(timer.textContent).toBe('Running 1 min 05 s');
    mods.query.setQueryRunning(false); // the Run button while running: stop
    expect(timer.textContent).toBe('Stopped after 1 min 05 s');
  });

  it('durations are written for reading', () => {
    const { formatDuration } = mods.timer;
    expect(formatDuration(0)).toBe('0.00 s');
    expect(formatDuration(42)).toBe('0.04 s');
    expect(formatDuration(980)).toBe('0.98 s');
    expect(formatDuration(12_345)).toBe('12.3 s');
    expect(formatDuration(12_345, true)).toBe('12.3 s');
    expect(formatDuration(1234, true)).toBe('1.2 s');
    expect(formatDuration(125_000)).toBe('2 min 05 s');
  });

  it('the preview and the workspace have the timer in their query bar', async () => {
    const { readFileSync } = await import('fs');
    const html = readFileSync(new URL('../../src/panels/htmlBuilder.ts', import.meta.url), 'utf8');
    expect(html).toMatch(/<span id="queryTimer" class="query-timer" role="timer" hidden><\/span>/);
  });
});
