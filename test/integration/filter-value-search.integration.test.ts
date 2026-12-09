/**
 * Integration tests: the filter dropdown's search over a column's values,
 * a page at a time.
 *
 * A search answered its first 100 matches and no more: scrolling down its
 * matches asked for the column's next values instead (see
 * test/media/filter-dropdown.test.js). Its matches now come in pages like the
 * column's values, each answer naming the search it answers.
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

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const extUri = vscode.Uri.file('/fake-extension');
const names = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `name${String(from + i).padStart(3, '0')}`);

describe('Searching a column\'s values, a page at a time', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let p: FakeWebviewPanel;

  beforeAll(async () => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-filtersearch-'));
    // 250 names, each twice, and empty cells among them (not listed)
    const rows = [...names(0, 250), ...names(0, 250)].map((n, i) => `${i},${i % 7 === 0 ? '' : n}`);
    const path = join(tmp, 'people.csv');
    writeFileSync(path, ['id,name', ...rows, '999,'].join('\n') + '\n');
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
    p = created[created.length - 1];
    await p.send({ type: 'ready' });
    expect(p.last('error')).toBeUndefined();
  });

  afterAll(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  async function search(term: string, afterValue?: string) {
    await p.send({ type: 'searchColumnValues', columnIndex: 1, term, ...(afterValue === undefined ? {} : { afterValue }) });
    return p.last('columnValues').data;
  }

  it('matches come 100 at a time, after the last one shown, each answer naming its search', async () => {
    const first = await search('ame');
    expect(first).toMatchObject({ columnIndex: 1, term: 'ame', values: names(0, 100) });
    expect(first.isAppend).toBeFalsy();
    const second = await search('ame', 'name099');
    expect(second).toMatchObject({ term: 'ame', isAppend: true, values: names(100, 200) });
    const third = await search('ame', 'name199');
    expect(third).toMatchObject({ term: 'ame', isAppend: true, values: names(200, 250) });
  });

  it('a search with few matches answers them all at once', async () => {
    expect((await search('name12')).values).toEqual(names(120, 130));
  });
});
