/**
 * Webview: the filter dropdown's values while searching them.
 *
 * The answers to a search and the column's own values were one list: a
 * search with fewer than 100 matches marked the column as fully loaded (once
 * the search was cleared, the values after the 100th could no longer be
 * reached), scrolling down a search's matches appended the column's next
 * values to them (values not matching the search), and the answer to an
 * earlier search, arriving late, replaced the one asked for.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

const PAGE = 100;
const names = (from, to) => Array.from({ length: to - from }, (_, i) => `v${String(from + i).padStart(3, '0')}`);

describe('The filter dropdown while searching values', () => {
  let mod;
  let sent;

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    const dom = new JSDOM(`<table><thead><tr><th><button class="filter-btn"></button></th></tr></thead></table>`);
    global.window = dom.window;
    global.document = dom.window.document;
    global.HTMLElement = dom.window.HTMLElement;
    global.Event = dom.window.Event;
    sent = [];
    global.acquireVsCodeApi = () => ({ postMessage: (m) => sent.push(m), getState: () => undefined, setState: () => {} });
    mod = await import('../../media/src/ui/filter-dropdown.js');
    mod.openFilterDropdown(0, document.querySelector('.filter-btn'));
    mod.onColumnValuesReceived({ columnIndex: 0, values: names(0, PAGE), totalCount: PAGE });
  });

  afterEach(() => {
    mod.closeFilterDropdown();
    vi.useRealTimers();
  });

  const shown = () => [...document.querySelectorAll('.filter-values-list .filter-value-text')].map(el => el.textContent);
  const list = () => document.querySelector('.filter-values-list');
  const lastSent = () => sent[sent.length - 1];

  function search(term) {
    const box = document.querySelector('.filter-search');
    box.value = term;
    box.dispatchEvent(new window.Event('input'));
    vi.advanceTimersByTime(1000);
  }

  /** jsdom has no layout: every list is scrolled to its bottom */
  const scrollDown = () => list().dispatchEvent(new window.Event('scroll'));

  it('a search with few matches: once cleared, the column values after the first page can still be loaded', () => {
    search('v00');
    mod.onColumnValuesReceived({ columnIndex: 0, values: names(0, 10), totalCount: 10, term: 'v00' });
    expect(shown()).toEqual(names(0, 10));
    search('');
    expect(shown()).toEqual(names(0, PAGE));
    sent = [];
    scrollDown();
    expect(lastSent()).toEqual({ type: 'getColumnValues', columnIndex: 0, afterValue: 'v099' });
  });

  it('scrolling down a search\'s matches loads more matches, not the column\'s next values', () => {
    search('v');
    mod.onColumnValuesReceived({ columnIndex: 0, values: names(0, PAGE), totalCount: PAGE, term: 'v' });
    sent = [];
    scrollDown();
    expect(lastSent()).toEqual({ type: 'searchColumnValues', columnIndex: 0, term: 'v', afterValue: 'v099' });
    mod.onColumnValuesReceived({ columnIndex: 0, values: names(100, 130), totalCount: 30, isAppend: true, term: 'v' });
    expect(shown()).toEqual(names(0, 130));
    // All loaded: scrolling asks for nothing more
    sent = [];
    scrollDown();
    expect(sent).toEqual([]);
  });

  it('the answer to an earlier search arriving late is ignored', () => {
    search('v01');
    search('v02');
    mod.onColumnValuesReceived({ columnIndex: 0, values: names(20, 30), totalCount: 10, term: 'v02' });
    mod.onColumnValuesReceived({ columnIndex: 0, values: names(10, 20), totalCount: 10, term: 'v01' });
    expect(shown()).toEqual(names(20, 30));
    search('');
    mod.onColumnValuesReceived({ columnIndex: 0, values: names(20, 30), totalCount: 10, term: 'v02' });
    expect(shown()).toEqual(names(0, PAGE));
  });
});
