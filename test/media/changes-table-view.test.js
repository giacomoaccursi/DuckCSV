/**
 * Webview: the changes view of a Parquet file (its real page). Only the
 * columns in sight drawn and their cells asked for; the cells that differ
 * marked; only the columns changed on demand (kept for next time).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

let sent;
let state;

async function page() {
  vi.resetModules();
  const vscode = await import('vscode');
  const { changesHtml } = await import('../../src/panels/ChangesPanel.ts');
  const html = changesHtml({ cspSource: 'vscode-resource:', asWebviewUri: (u) => u }, vscode.Uri.file('/ext'));
  const dom = new JSDOM(html, { pretendToBeVisual: true });
  global.window = dom.window;
  global.document = dom.window.document;
  global.requestAnimationFrame = (cb) => { cb(); return 0; };
  global.ResizeObserver = class { observe() {} };
  // Room for 10 rows; each side 400 px across
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientHeight', { configurable: true, get() { return this.id === 'cvBody' ? 220 : 0; } });
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientWidth', { configurable: true, get() { return this.classList.contains('cv-pane') ? 400 : 0; } });
  sent = [];
  global.acquireVsCodeApi = () => ({ postMessage: (m) => sent.push(m), getState: () => state, setState: (s) => { state = s; } });
  await import('../../media/src/changes/changes-main.js');
  return (data) => window.dispatchEvent(new dom.window.MessageEvent('message', { data }));
}

// 30 columns of 80 px each: c0 … c29
const columns = Array.from({ length: 30 }, (_, i) => ({ name: `c${i}`, type: 'VARCHAR' }));
const cell = (row, column) => (row === 5 && column === 1 ? 'changed' : `r${row}c${column}`);
const files = {
  a: (row, column) => `r${row}c${column}`,
  b: cell,
};
const diff = {
  type: 'diff', fileName: 'big.parquet', time: 0, lines: { a: 20, b: 20 }, changes: [[5, 6, 5, 6]],
  table: { columns: { a: columns, b: columns }, changedColumns: ['c1'], changedIn: { 0: ['c1'] } },
};

/** Answer the view's requests for rows: only the columns asked for. */
function answer(post) {
  const requests = sent.filter(m => m.type === 'lines');
  sent = sent.filter(m => m.type !== 'lines');
  for (const { requestId, want } of requests) {
    post({
      type: 'lines', requestId,
      got: want.map(([side, from, to, cols]) => [side, from, Array.from({ length: to - from }, (_, i) => cols.map(c => files[side](from + i, c))), cols]),
    });
  }
  return requests;
}

const cellsOf = (side, line) => [...document.querySelectorAll(`.cv-pane[data-side=${side}] .cv-rows .cv-row`)]
  .find(row => row.querySelector('.cv-num')?.textContent === String(line + 1))?.querySelectorAll('.cv-cell');

describe('The changes view of a Parquet file', () => {
  let post;
  beforeEach(async () => { state = undefined; post = await page(); });

  it('only the columns in sight (and half a screen each way) drawn and asked for; the cells changed marked', () => {
    post(diff);
    const [request] = answer(post);
    // 400 px wide: 5 columns in sight, and up to 600 px (half a screen more; none to the left)
    expect(request.want.map(([, , , cols]) => cols)).toEqual(request.want.map(() => [0, 1, 2, 3, 4, 5, 6, 7]));
    const removed = cellsOf('a', 5);
    expect([...removed].map(c => c.textContent)).toEqual(['r5c0', 'r5c1', 'r5c2', 'r5c3', 'r5c4', 'r5c5', 'r5c6', 'r5c7']);
    // The rest a space as wide as their columns
    expect(document.querySelector('.cv-pane[data-side=a] .cv-rows .cv-spacer').style.width).toBe(`${22 * 80}px`);
    expect(document.querySelector('.cv-pane[data-side=a] .cv-removed mark').textContent).toBe('r5c1');
    expect(document.querySelector('.cv-pane[data-side=b] .cv-added mark').textContent).toBe('changed');
    // The header: the column changed told
    expect(document.querySelector('.cv-pane[data-side=b] .cv-col-changed').textContent).toBe('c1 VARCHAR');
  });

  it('only the columns changed (and the first): on demand, kept for next time', () => {
    post(diff);
    answer(post);
    document.getElementById('cvOnly').click();
    expect(state).toEqual({ onlyChanged: true });
    expect([...document.querySelectorAll('.cv-pane[data-side=b] .cv-col')].map(c => c.firstChild.textContent.trim())).toEqual(['c0', 'c1']);
  });

  it('what happened to the columns, in the counts: added, removed, a new type; only moved', () => {
    const before = [{ name: 'id', type: 'BIGINT' }, { name: 'age', type: 'INTEGER' }, { name: 'old', type: 'VARCHAR' }];
    const after = [{ name: 'id', type: 'BIGINT' }, { name: 'age', type: 'VARCHAR' }, { name: 'note', type: 'VARCHAR' }, { name: 'more', type: 'VARCHAR' }];
    post({ ...diff, changes: [], table: { columns: { a: before, b: after }, changedColumns: [], changedIn: {} } });
    expect(document.getElementById('cvStats').textContent).toBe('Columns: 2 added, 1 removed, 1 with a new type');
    post({ ...diff, changes: [], table: { columns: { a: before, b: [before[1], before[0], before[2]] }, changedColumns: [], changedIn: {} } });
    expect(document.getElementById('cvStats').textContent).toBe('Columns: moved');
    post({ ...diff, changes: [], table: { columns: { a: before, b: before }, changedColumns: [], changedIn: {} } });
    expect(document.getElementById('cvStats').textContent).toBe('No differences');
  });
});
