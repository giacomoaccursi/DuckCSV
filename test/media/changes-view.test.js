/**
 * Webview: the changes view of a large text file (its real page). The
 * lines in sight asked for, then shown, what changed in them marked; F7
 * from change to change; side by side or unified (kept); a fold opened;
 * out of date after a change, compared again on demand.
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
  // Room for 10 rows (and the first line kept in sight)
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientHeight', { configurable: true, get() { return this.id === 'cvBody' ? 220 : 0; } });
  sent = [];
  global.acquireVsCodeApi = () => ({ postMessage: (m) => sent.push(m), getState: () => state, setState: (s) => { state = s; } });
  await import('../../media/src/changes/changes-main.js');
  return (data) => window.dispatchEvent(new dom.window.MessageEvent('message', { data }));
}

/** Answer the view's requests for lines from these files. */
function answer(post, files) {
  const requests = sent.filter(m => m.type === 'lines');
  sent = sent.filter(m => m.type !== 'lines');
  for (const { requestId, want } of requests) {
    post({ type: 'lines', requestId, got: want.map(([side, from, to]) => [side, from, files[side].slice(from, to)]) });
  }
}

const a = Array.from({ length: 100 }, (_, i) => `${i},name ${i},city`);
const b = [...a];
b[50] = '50,name 50,town';
b.splice(80, 1);
const diff = {
  type: 'diff', fileName: 'big.csv', time: 0, lines: { a: 100, b: 99 },
  changes: [[50, 51, 50, 51], [80, 81, 80, 80]], header: { a: a[0], b: b[0] },
};
const rows = () => [...document.querySelectorAll('.cv-rows')].map(box => [...box.querySelectorAll('.cv-row')].map(row => row.textContent));

describe('The changes view', () => {
  let post;
  beforeEach(async () => { state = undefined; post = await page(); });

  it('asks for the lines in sight, shows them; the first change first, what changed marked', () => {
    expect(sent).toEqual([{ type: 'ready' }]);
    post(diff);
    expect(document.getElementById('cvStats').textContent).toBe('Lines: 1 changed, 1 removed');
    expect(document.getElementById('cvAt').textContent).toBe('1 of 2');
    expect(sent.some(m => m.type === 'lines')).toBe(true);
    answer(post, { a, b });
    const [left, right] = rows();
    // Scrolled to it, 3 lines above it in sight
    expect(left.slice(0, 4)).toEqual(['4847,name 47,city', '4948,name 48,city', '5049,name 49,city', '5150,name 50,city']);
    expect(right).toContain('5150,name 50,town');
    expect([...document.querySelectorAll('.cv-removed mark')].map(m => m.textContent)).toEqual(['city']);
    expect([...document.querySelectorAll('.cv-added mark')].map(m => m.textContent)).toEqual(['town']);
    // The first line kept in sight
    expect(document.querySelector('.cv-head').textContent).toBe('10,name 0,city');
  });

  it('F7 to the next change, Shift+F7 back; unified, kept for next time', () => {
    post(diff);
    answer(post, { a, b });
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'F7', bubbles: true }));
    expect(document.getElementById('cvAt').textContent).toBe('2 of 2');
    answer(post, { a, b });
    expect(rows()[1]).toContain('');
    expect(document.querySelector('.cv-removed.cv-current').textContent).toBe('8180,name 80,city');
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'F7', shiftKey: true, bubbles: true }));
    expect(document.getElementById('cvAt').textContent).toBe('1 of 2');
    document.getElementById('cvUnified').click();
    expect(state).toEqual({ mode: 'unified' });
    answer(post, { a, b });
    const [unified] = rows();
    const at = unified.indexOf('51−50,name 50,city');
    expect(unified[at + 1]).toBe('51+50,name 50,town');
  });

  it('a fold opened: its lines shown in place', () => {
    post(diff);
    answer(post, { a, b });
    const fold = document.querySelector('.cv-fold');
    expect(fold.textContent).toBe('⋯ 23 unchanged lines ⋯');
    const height = parseInt(document.querySelector('.cv-sizer').style.height, 10);
    fold.click();
    answer(post, { a, b });
    expect(parseInt(document.querySelector('.cv-sizer').style.height, 10)).toBe(height + 22 * 20);
    expect(rows()[0]).not.toContain('⋯ 23 unchanged lines ⋯');
    // The rows above it where they were
    expect(rows()[0][0]).toBe('4847,name 47,city');
  });

  it('a change put back: » on its first row, or Revert for the one gone to; not while out of date', () => {
    post({ ...diff, revertable: true });
    answer(post, { a, b });
    const back = document.querySelectorAll('.cv-pane[data-side=b] .cv-revert');
    // One per change in sight (on its first row), on the side of what Save would write
    expect([...back].map(button => button.dataset.revert)).toEqual(['0', '1']);
    expect(document.querySelector('.cv-pane[data-side=a] .cv-revert')).toBeNull();
    back[0].click();
    expect(sent).toContainEqual({ type: 'revert', change: 0 });
    // While it is put back: no second one
    const before = sent.length;
    document.getElementById('cvRevert').click();
    expect(sent.length).toBe(before);
    // It could not: said why, and it can be tried again
    post({ type: 'revertFailed', message: 'This change has more than 5,000 rows: undo, or discard all changes.' });
    expect(document.getElementById('cvNotice').textContent).toMatch(/^Could not revert the change: This change has more than 5,000 rows/);
    expect(document.getElementById('cvRevert').disabled).toBe(false);
    expect([...document.querySelectorAll('.cv-pane[data-side=b] .cv-revert')].map(button => button.disabled)).toEqual([false, false]);
    // Out of date: not until compared again
    post({ type: 'stale', reason: 'changed' });
    expect(document.getElementById('cvRevert').disabled).toBe(true);
  });

  it('a diff whose changes can\'t be put back one by one: no », no Revert', () => {
    post(diff);
    answer(post, { a, b });
    expect(document.querySelector('.cv-revert')).toBeNull();
    expect(document.getElementById('cvRevert').classList.contains('hidden')).toBe(true);
  });

  it('Discard all: asked of its preview', () => {
    post(diff);
    document.getElementById('cvDiscard').click();
    expect(sent).toContainEqual({ type: 'discard' });
  });

  it('out of date after a change: said, compared again on demand', () => {
    post(diff);
    post({ type: 'stale', reason: 'changed' });
    const notice = document.getElementById('cvNotice');
    expect(notice.classList.contains('hidden')).toBe(false);
    expect(notice.textContent).toMatch(/^Changed since/);
    notice.querySelector('button').click();
    expect(sent).toContainEqual({ type: 'refresh' });
    // Compared again: the notice gone
    post({ ...diff, time: 1 });
    expect(notice.classList.contains('hidden')).toBe(true);
  });

  it('its preview closed: not compared again; said if its changes were not saved', () => {
    post(diff);
    post({ type: 'stale', reason: 'saved' });
    post({ type: 'previewClosed', unsaved: false });
    const notice = document.getElementById('cvNotice');
    expect(notice.textContent).toMatch(/^Saved since/);
    expect(notice.querySelector('button')).toBeNull();
    expect(document.getElementById('cvRefresh').disabled).toBe(true);
    expect(document.getElementById('cvDiscard').disabled).toBe(true);
    post({ type: 'previewClosed', unsaved: true });
    expect(notice.textContent).toBe('Its preview was closed: these changes were not saved.');
  });
});
