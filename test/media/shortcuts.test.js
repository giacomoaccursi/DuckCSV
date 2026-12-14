/**
 * Keyboard shortcuts on every platform: the overlay shows ⌘ / ⇧ on macOS and
 * Ctrl / Shift elsewhere (the webview accepts both everywhere), and the
 * "open preview" keybinding is Ctrl+K V outside macOS.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

const HTML = `
  <div id="app">
    <div id="queryHint" class="query-hint" hidden></div>
    <div class="query-bar"><textarea id="queryInput"></textarea></div>
    <button id="shortcutsBtn"></button>
    <div class="table-wrapper" style="height:400px;overflow:auto">
      <table><thead id="tableHeader"></thead><tbody id="tableBody"></tbody></table>
    </div>
    <span id="stats"></span><input id="searchInput" />
  </div>`;

function setup(userAgent) {
  vi.resetModules();
  const dom = new JSDOM(HTML, { pretendToBeVisual: true });
  Object.defineProperty(dom.window.navigator, 'userAgent', { value: userAgent, configurable: true });
  global.window = dom.window;
  global.document = dom.window.document;
  // Node has its own read-only navigator
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
  global.HTMLElement = dom.window.HTMLElement;
  global.Event = dom.window.Event;
  global.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  global.acquireVsCodeApi = () => ({ postMessage: () => {}, getState: () => undefined, setState: () => {} });
}

describe('Shortcuts overlay', () => {
  async function shownKeys(userAgent) {
    setup(userAgent);
    const { bindShortcutsButton } = await import('../../media/src/ui/shortcuts-overlay.js');
    bindShortcutsButton();
    document.getElementById('shortcutsBtn').click();
    return [...document.querySelectorAll('.shortcuts-keys')].map(k => k.textContent);
  }

  it('uses ⌘ and ⇧ on macOS', async () => {
    const keys = await shownKeys('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)');
    expect(keys.slice(0, 5)).toEqual(['⌘ S', '⌘ ⇧ S', '⌘ Z', '⌘ ⇧ Z', '⌘ C']);
    expect(keys).toContain('⌘ Enter');
    expect(keys).toContain('⌘ ⇧ Enter');
    expect(keys.join(' ')).not.toContain('Ctrl');
  });

  it('uses Ctrl and Shift on Windows and Linux, and Ctrl Y redoes', async () => {
    for (const ua of ['Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Mozilla/5.0 (X11; Linux x86_64)']) {
      const keys = await shownKeys(ua);
      expect(keys.slice(0, 6)).toEqual(['Ctrl S', 'Ctrl Shift S', 'Ctrl Z', 'Ctrl Shift Z', 'Ctrl Y', 'Ctrl C']);
      expect(keys).toContain('Ctrl Enter');
      expect(keys).toContain('Ctrl Shift Enter');
      expect(keys.join(' ')).not.toMatch(/[⌘⇧]/);
    }
  });

  it.each([['Macintosh; Intel Mac OS X 14_0', 'Cmd'], ['Windows NT 10.0; Win64; x64', 'Ctrl']])(
    "the Run button names its key (%s: %s+Enter), and says Stop while a query runs", async (os, key) => {
      setup(`Mozilla/5.0 (${os})`);
      const { readFileSync } = await import('fs');
      const page = readFileSync('src/panels/htmlBuilder.ts', 'utf8');
      const written = /id="queryRunBtn"[^>]*data-tooltip="([^"]*)"/.exec(page)[1];
      document.getElementById('app').insertAdjacentHTML('afterbegin', `<button id="queryRunBtn" data-tooltip="${written}"></button>`);
      const { showPlatformKeys } = await import('../../media/src/core/platform.js');
      const { setQueryRunning, resetQueryState } = await import('../../media/src/query/query.js');
      showPlatformKeys();
      const run = document.getElementById('queryRunBtn');
      const idle = `Run query inline, replacing the current view (${key}+Enter)`;
      expect(run.dataset.tooltip).toBe(idle);
      resetQueryState();
      setQueryRunning(true);
      expect(run.dataset.tooltip).toBe('Stop query');
      setQueryRunning(false);
      resetQueryState();
      expect(run.dataset.tooltip).toBe(idle);
      expect(run.title).toBe(''); // no second tooltip over ours
    });

  it('lists the keys of editing a cell and of the query bar', async () => {
    setup('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)');
    const { bindShortcutsButton } = await import('../../media/src/ui/shortcuts-overlay.js');
    bindShortcutsButton();
    document.getElementById('shortcutsBtn').click();
    const rows = [...document.querySelectorAll('.shortcuts-row')].map(r => r.textContent);
    expect(rows).toEqual(expect.arrayContaining([
      'EnterEdit cell (a list, struct or map: inspect it)',
      'Enter  TabConfirm the edit',
      'EscCancel the edit, close the inspector',
      'EscClear the query and its result (in the query bar)',
    ]));
  });

  it.each([
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)', ['Save to original file (Cmd+S)', 'Save to a different file (Cmd+Shift+S)']],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64)', ['Save to original file (Ctrl+S)', 'Save to a different file (Ctrl+Shift+S)']],
  ])("the toolbar's tooltips name this platform's keys (%s)", async (userAgent, expected) => {
    setup(userAgent);
    document.getElementById('app').insertAdjacentHTML('afterbegin',
      '<button id="saveBtn" data-tooltip="Save to original file (Cmd+S)"></button>' +
      '<button id="saveAsBtn" data-tooltip="Save to a different file (Cmd+Shift+S)"></button>');
    const { showPlatformKeys } = await import('../../media/src/core/platform.js');
    showPlatformKeys();
    expect(['saveBtn', 'saveAsBtn'].map(id => document.getElementById(id).dataset.tooltip)).toEqual(expected);
  });

  it('the "open preview" shortcut is Cmd+K V on macOS and Ctrl+K V elsewhere', async () => {
    const fs = await import('fs');
    const { contributes } = JSON.parse(fs.readFileSync('package.json', 'utf8'));
    const preview = contributes.keybindings.find(k => k.command === 'duckcsv.preview');
    expect({ key: preview.key, mac: preview.mac }).toEqual({ key: 'ctrl+k v', mac: 'cmd+k v' });
  });
});
