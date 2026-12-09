/**
 * Webview: feedback on saving, next to the Save button. "Saving…" while it
 * runs; "✓ Saved 18:42" when the file was written (until the next edit);
 * "Not saved: <why>" when it wasn't (until the next attempt).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

describe('Save feedback', () => {
  let status;
  let mods;

  beforeEach(async () => {
    vi.resetModules();
    const dom = new JSDOM('<button id="saveBtn" disabled></button><span id="saveStatus" class="save-status" role="status"></span>');
    global.window = dom.window;
    global.document = dom.window.document;
    status = document.getElementById('saveStatus');
    mods = await import('../../media/src/ui/save-status.js');
  });

  it('saving, then saved with the time (the file and seconds on hover)', () => {
    mods.showSaving();
    expect(status.textContent).toBe('Saving…');
    mods.showSaved('orders.parquet', new Date(2026, 10, 28, 9, 5, 7));
    expect(status.textContent).toBe('✓ Saved 09:05');
    expect(status.title).toBe('orders.parquet saved at 09:05:07');
    expect(status.classList.contains('save-status-saved')).toBe(true);
  });

  it('a copy saved (Save As of a Parquet file): its name; a new edit clears it', () => {
    mods.showSavedCopy('orders.csv', new Date(2026, 10, 28, 9, 5, 7));
    expect(status.textContent).toBe('✓ Copy saved: orders.csv');
    expect(status.title).toBe('A copy saved as orders.csv at 09:05:07; this file is unchanged');
    mods.clearSavedStatus();
    expect(status.textContent).toBe('');
  });

  it('a new edit clears "Saved"', () => {
    mods.showSaved('a.csv');
    mods.clearSavedStatus();
    expect(status.textContent).toBe('');
  });

  it('a failure says so, with the reason (first line), and stays after edits', () => {
    mods.showSaveFailed('Out of Memory Error: failed to allocate 64 MiB\nDatabase is launched in in-memory mode');
    expect(status.textContent).toBe('Not saved: Out of Memory Error: failed to allocate 64 MiB');
    expect(status.title).toMatch(/file on disk is unchanged/);
    expect(status.classList.contains('save-status-failed')).toBe(true);
    mods.clearSavedStatus();
    expect(status.textContent).toMatch(/^Not saved/);
    mods.showSaving();
    expect(status.textContent).toBe('Saving…');
  });

  it('the preview has the status next to Save, announced to screen readers', async () => {
    const { readFileSync } = await import('fs');
    const html = readFileSync(new URL('../../src/panels/buildPreviewHtml.ts', import.meta.url), 'utf8');
    expect(html).toMatch(/<span id="saveStatus" class="save-status" role="status" aria-live="polite"><\/span>/);
  });
});
