/**
 * Webview: the grid while and after saving. "Saving…" covers it; after a
 * save the extension sends the table again, which shows it. After a copy
 * (Save As of a Parquet file: the tab stays on its file) or a failed save it
 * sends nothing: the grid stayed hidden, the table still there.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

describe('The grid around a save', () => {
  let mods;

  beforeEach(async () => {
    vi.resetModules();
    const dom = new JSDOM(`
      <span id="saveStatus" class="save-status"></span>
      <div id="loadingContainer" class="hidden"><span class="loading-text"></span></div>
      <div id="errorContainer" class="hidden"></div>
      <div id="tableContainer"><table><thead id="tableHeader"></thead><tbody id="tableBody"></tbody></table></div>`);
    global.window = dom.window;
    global.document = dom.window.document;
    mods = {
      save: await import('../../media/src/ui/save-status.js'),
      state: (await import('../../media/src/core/state.js')).state,
    };
    mods.state.headers = ['id', 'name']; // a table is shown
  });

  const shown = (id) => !document.getElementById(id).classList.contains('hidden');

  it('saving: the grid covered', () => {
    mods.save.onSaveMessage({ type: 'saving', saving: true });
    expect(shown('loadingContainer')).toBe(true);
    expect(shown('tableContainer')).toBe(false);
  });

  it.each([
    ['a copy saved', { type: 'savedCopy', fileName: 'orders.csv' }, /Copy saved: orders\.csv/],
    ['a save failed', { type: 'saveFailed', message: 'disk full' }, /Not saved: disk full/],
    ['saved', { type: 'saved', fileName: 'orders.parquet' }, /Saved/],
  ])('%s: the grid shown again, the outcome next to Save', (_, outcome, status) => {
    mods.save.onSaveMessage({ type: 'saving', saving: true });
    mods.save.onSaveMessage(outcome);
    mods.save.onSaveMessage({ type: 'saving', saving: false });
    expect(shown('tableContainer')).toBe(true);
    expect(shown('loadingContainer')).toBe(false);
    expect(document.getElementById('saveStatus').textContent).toMatch(status);
  });

  it('no table yet (the file could not be opened): nothing to show again', () => {
    mods.state.headers = [];
    document.getElementById('tableContainer').classList.add('hidden');
    mods.save.onSaveMessage({ type: 'saving', saving: true });
    mods.save.onSaveMessage({ type: 'saving', saving: false });
    expect(shown('tableContainer')).toBe(false);
  });
});
