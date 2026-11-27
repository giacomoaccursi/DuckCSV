/**
 * Webview: the file info panel (format, schema, metadata).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

describe('File info panel', () => {
  let inspector;

  beforeEach(async () => {
    vi.resetModules();
    const dom = new JSDOM('<div id="app"></div>', { pretendToBeVisual: true });
    global.window = dom.window;
    global.document = dom.window.document;
    global.HTMLElement = dom.window.HTMLElement;
    global.acquireVsCodeApi = () => ({ postMessage: () => {}, getState: () => undefined, setState: () => {} });
    inspector = await import('../../media/src/ui/inspector.js');
  });

  const info = {
    title: 'data.parquet',
    sections: [
      { title: 'File', rows: [['Rows', '5,000'], ['Compression', 'SNAPPY']] },
      { title: 'Key-value metadata', rows: [['ARROW:schema', 'x'.repeat(500)], ['owner', '<b>team</b>']] },
    ],
  };

  it('shows every section and row as text', () => {
    inspector.openInfoPanel(info);
    const panel = document.querySelector('.file-info');
    expect(panel.querySelector('.nested-inspector-title').textContent).toBe('data.parquet');
    expect([...panel.querySelectorAll('.file-info-section')].map(s => s.textContent)).toEqual(['File', 'Key-value metadata']);
    expect([...panel.querySelectorAll('.file-info-label')].map(l => l.textContent)).toEqual(['Rows', 'Compression', 'ARROW:schema', 'owner']);
    expect(panel.querySelector('b')).toBeNull(); // values are text, never markup
  });

  it('long values open on demand; Esc closes', () => {
    inspector.openInfoPanel(info);
    const details = document.querySelector('.file-info-value details');
    expect(details.querySelector('summary').textContent.length).toBe(121);
    expect(details.querySelector('pre').textContent).toBe('x'.repeat(500));
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
    expect(document.querySelector('.file-info')).toBeNull();
  });
});
