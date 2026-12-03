/**
 * Integration tests: page requests (the virtual scroller's fetchPage) that
 * cross a change of sort / filter / search.
 *
 * The webview keeps scrolling while a new sort is applied, so a page asked
 * for under the old state can still be in flight when the new grid arrives.
 * It must never end up in the new grid, and it must not break the new one.
 *
 * Real CsvPreviewPanel (fake webview) + real DuckDB worker.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const extUri = vscode.Uri.file('/fake-extension');
const N = 6000;

describe('Page requests across a change of the view', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let p: FakeWebviewPanel;

  beforeEach(async () => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-pages-'));
    const path = join(tmp, 'data.csv');
    writeFileSync(path, 'id,name,amount\n' + Array.from({ length: N }, (_, i) => `${i},name ${i},${(i * 37) % 1000}`).join('\n') + '\n');
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
    p = created[created.length - 1];
    await p.send({ type: 'ready' });
    expect(p.last('error')).toBeUndefined();
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  /** Ids of the rows at [offset, offset + limit) for a state, computed directly. */
  async function expectedIds(order: string, where: string, offset: number, limit: number): Promise<string[]> {
    const r = await engine.query(
      `SELECT CAST(id AS VARCHAR) FROM data ${where} ORDER BY ${order}, "__duckcsv_row_pos" LIMIT ${limit} OFFSET ${offset}`
    );
    return r.rows.map(row => row[0]);
  }

  /** Pages posted after the last full grid (dataPage): what the new grid is filled with. */
  function pagesAfterLastGrid(): any[] {
    const last = p.messages.map(m => m.type).lastIndexOf('dataPage');
    return p.messages.slice(last + 1).filter(m => m.type === 'pageData');
  }

  for (const withSearch of [false, true]) {
    const label = withSearch ? ' (with a search active)' : '';
    const where = withSearch ? `WHERE contains(lower(CAST(name AS VARCHAR)), 'name')` : '';

    it(`a page asked for under the old sort never lands in the new grid${label}`, async () => {
      if (withSearch) { await p.send({ type: 'search', term: 'name' }); }
      await p.send({ type: 'sort', columnIndex: 2, direction: 'asc' });
      p.clearMessages();

      // Scrolling under the old sort, then the user sorts the other way
      const scrolling = p.send({ type: 'fetchPage', requestId: 1, offset: 2000, limit: 1000 });
      const sorting = p.send({ type: 'sort', columnIndex: 2, direction: 'desc' });
      await Promise.all([scrolling, sorting]);

      expect(p.ofType('error')).toEqual([]);
      const grid = p.last('dataPage');
      expect(grid, 'the new grid arrives').toBeDefined();
      expect(grid.data.rows.slice(0, 5).map((r: string[]) => r[0])).toEqual(await expectedIds('amount DESC NULLS LAST', where, 0, 5));
      for (const page of pagesAfterLastGrid()) {
        expect(page.rows.map((r: string[]) => r[0]), `page at ${page.offset}`)
          .toEqual(await expectedIds('amount DESC NULLS LAST', where, page.offset, 1000)); // every page asked for 1000
      }
    });

    it(`many interleaved page requests and sorts leave a consistent grid${label}`, async () => {
      if (withSearch) { await p.send({ type: 'search', term: 'name' }); }
      p.clearMessages();
      const sends: Promise<void>[] = [];
      const directions = ['asc', 'desc', 'asc', 'desc', 'none', 'asc'] as const;
      directions.forEach((direction, k) => {
        sends.push(p.send({ type: 'fetchPage', requestId: 10 + k, offset: 1000 * (k % 4), limit: 1000 }));
        sends.push(p.send({ type: 'sort', columnIndex: 2, direction }));
        sends.push(p.send({ type: 'fetchPage', requestId: 20 + k, offset: 1000 * ((k + 2) % 4), limit: 1000 }));
      });
      await Promise.all(sends);

      expect(p.ofType('error')).toEqual([]);
      const grid = p.last('dataPage');
      expect(grid.data.sort).toEqual({ columnIndex: 2, direction: 'asc' });
      expect(grid.data.rows.slice(0, 5).map((r: string[]) => r[0])).toEqual(await expectedIds('amount ASC NULLS LAST', where, 0, 5));
      for (const page of pagesAfterLastGrid()) {
        expect(page.rows.map((r: string[]) => r[0]), `page at ${page.offset}`)
          .toEqual(await expectedIds('amount ASC NULLS LAST', where, page.offset, 1000)); // every page asked for 1000
      }
    });
  }

  // Pages the grid reads ahead waited in line with everything else: an edit
  // (or its refusal) came after every page asked for — 1–2 s on a large
  // Parquet file. They now wait for what the user does.
  it('an edit while pages are being read is answered before the pages still waiting', async () => {
    const first = (await p.fetchPage(0, 5))!;
    p.clearMessages();
    const reads = [1, 2, 3, 4].map(k => p.send({ type: 'fetchPage', requestId: 500 + k, offset: k * 1000, limit: 1000 }));
    await p.send({ type: 'editCell', rowid: first.rowids[0], columnIndex: 1, value: 'edited' });
    await Promise.all(reads);
    const order = p.messages.filter(m => m.type === 'pageData' || m.type === 'cellEditConfirm')
      .map(m => (m.type === 'pageData' ? m.requestId : 'edit'));
    expect(order.indexOf('edit')).toBeLessThanOrEqual(1); // at most the page already being read comes first
    expect(order.filter(x => x !== 'edit').sort()).toEqual([501, 502, 503, 504]);
    expect((await p.fetchPage(0, 1))!.rows[0][1]).toBe('edited');
  });
});
