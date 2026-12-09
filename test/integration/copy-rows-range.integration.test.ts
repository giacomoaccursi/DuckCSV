/**
 * Integration tests: copying the rows displayed from one position to another
 * (a selection larger than the rows the grid holds, see
 * test/media/copy-large-selection.test.js): all of them, in the order shown,
 * under a sort, a filter and a search too.
 *
 * Real CsvPreviewPanel (fake webview) + real DuckDB worker.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';
import { TableManager } from '../../src/services/TableManager';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const extUri = vscode.Uri.file('/fake-extension');
const ROWS = 6000;

describe('Copying the rows displayed between two positions', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let p: FakeWebviewPanel;
  let clipboard: string[];

  beforeAll(async () => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-copyrange-'));
    const lines = Array.from({ length: ROWS }, (_, i) => `${i},name ${i},${i % 3 === 0 ? 'a,b' : 'plain'}`);
    const path = join(tmp, 'people.csv');
    writeFileSync(path, ['id,name,note', ...lines.map(l => l.replace(/a,b$/, '"a,b"'))].join('\n') + '\n');
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
    p = created[created.length - 1];
    await p.send({ type: 'ready' });
    expect(p.last('error')).toBeUndefined();
    clipboard = [];
    vi.spyOn(vscode.env.clipboard as any, 'writeText').mockImplementation(async (t: string) => { clipboard.push(t); });
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  const line = (i: number) => `${i},${i % 3 === 0 ? '"a,b"' : 'plain'}`;

  async function copyRange(startRow: number, endRow: number, columns: number[], header = true) {
    await p.send({ type: 'copyCells', startRow, endRow, columns, header, delimiter: ',' });
    expect(p.last('error')).toBeUndefined();
    return clipboard.at(-1)!;
  }

  it('rows as stored: every row of the range, quoted like CSV fields', async () => {
    const ids = Array.from({ length: 4500 }, (_, k) => 1000 + k);
    expect(await copyRange(1000, 5499, [0, 2])).toBe(['id,note', ...ids.map(line)].join('\n'));
  });

  it('under a sort, a filter and a search: the rows in the order shown', async () => {
    await p.send({ type: 'sort', columnIndex: 0, direction: 'desc' });
    await p.send({ type: 'setFilters', filters: { 2: ['plain'] } });
    await p.send({ type: 'search', term: '1' });
    const shown = Array.from({ length: ROWS }, (_, k) => ROWS - 1 - k).filter(i => i % 3 !== 0 && String(i).includes('1'));
    expect(await copyRange(10, 2509, [0, 2], false)).toBe(shown.slice(10, 2510).map(line).join('\n'));
  });

  it('one cell: its text alone', async () => {
    await p.send({ type: 'sort', columnIndex: 0, direction: 'none' });
    await p.send({ type: 'setFilters', filters: {} });
    await p.send({ type: 'search', term: '' });
    expect(await copyRange(3, 3, [2], false)).toBe('a,b');
  });

  it('a selection with too much text (the whole of a large table) is refused, saying so', async () => {
    const limit = TableManager.copyTextLimit;
    TableManager.copyTextLimit = 1000;
    try {
      const copies = clipboard.length;
      p.clearMessages();
      await p.send({ type: 'copyCells', startRow: 0, endRow: ROWS - 1, columns: [0, 1, 2], header: true, delimiter: ',' });
      expect(p.last('error')?.message).toMatch(/too large to copy/);
      // The rows given by id too (whole values of rows the grid holds)
      p.clearMessages();
      const page = (await p.fetchPage(0, 2000))!;
      await p.send({ type: 'copyCells', rowids: page.rowids, columns: [0, 1, 2], header: true, delimiter: ',' });
      expect(p.last('error')?.message).toMatch(/too large to copy/);
      expect(clipboard.length).toBe(copies);
    } finally {
      TableManager.copyTextLimit = limit;
    }
  });
});
