/**
 * Webview: the Changes button of a file's preview (its real page). Hidden
 * until the file has changes not saved that can be compared as text; a
 * click asks for them next to the file on disk. A page to look at only has
 * none.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

async function page(readOnly) {
  vi.resetModules();
  const vscode = await import('vscode');
  const { buildPreviewHtml } = await import('../../src/panels/buildPreviewHtml.ts');
  const html = buildPreviewHtml({ cspSource: 'vscode-resource:', asWebviewUri: (u) => u }, vscode.Uri.file('/ext'), readOnly);
  const dom = new JSDOM(html, { pretendToBeVisual: true });
  global.window = dom.window;
  global.document = dom.window.document;
  global.HTMLElement = dom.window.HTMLElement;
  global.Event = dom.window.Event;
  global.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  const sent = [];
  global.acquireVsCodeApi = () => ({ postMessage: (m) => sent.push(m), getState: () => undefined, setState: () => {} });
  await import('../../media/src/main.js');
  return { sent, post: (data) => window.dispatchEvent(new dom.window.MessageEvent('message', { data })) };
}

describe('The Changes button', () => {
  let sent;
  let post;
  beforeEach(async () => { ({ sent, post } = await page(false)); });

  const button = () => document.getElementById('changesBtn');
  const shown = () => !button().classList.contains('hidden');

  it('hidden until there are changes to save; a click asks for them', () => {
    expect(shown()).toBe(false);
    post({ type: 'dirty', dirty: true, comparable: true });
    expect(shown()).toBe(true);
    button().click();
    expect(sent).toContainEqual({ type: 'showChanges' });
    post({ type: 'dirty', dirty: false, comparable: true });
    expect(shown()).toBe(false);
  });

  it('Discard: shown while there are changes to save; a click asks for it', () => {
    const discard = document.getElementById('discardBtn');
    expect(discard.classList.contains('hidden')).toBe(true);
    post({ type: 'dirty', dirty: true, comparable: true });
    expect(discard.classList.contains('hidden')).toBe(false);
    discard.click();
    expect(sent).toContainEqual({ type: 'discardChanges' });
    post({ type: 'dirty', dirty: false, comparable: true });
    expect(discard.classList.contains('hidden')).toBe(true);
  });

  it('changes not to be compared as text (a Parquet file): not shown', () => {
    post({ type: 'dirty', dirty: true, comparable: false });
    expect(shown()).toBe(false);
  });

  it('next to Save', () => {
    expect(button().previousElementSibling.id).toBe('saveBtn');
  });
});

describe('A page to look at only', () => {
  it('has no Changes button', async () => {
    await page(true);
    expect(document.getElementById('changesBtn')).toBeNull();
    expect(document.getElementById('discardBtn')).toBeNull();
  });
});
