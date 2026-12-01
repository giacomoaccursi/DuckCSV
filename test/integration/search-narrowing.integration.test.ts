/**
 * Integration tests: a longer search term searches the previous result only.
 *
 * Typing a word ("mo", "mon", "mona"…) searched the whole table at every
 * step (400 ms on 1M rows). Every row containing the longer term contains the
 * shorter one, in columns the shorter one searched too: the previous result,
 * usually far smaller, is enough — unless something was edited since (a row
 * may now match), or the filters, the sort or the term's start changed.
 *
 * Real CsvPreviewPanel (fake webview) + real DuckDB worker.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';

const extUri = vscode.Uri.file('/fake-extension');
// Six without "mo": a term most rows contain is searched afresh (see the last tests)
const CITIES = ['Monaco', 'Montreal', 'Monterrey', 'Lemon Grove', 'Rome', 'Milan', 'MONTPELLIER', 'Paris', 'Berlin', 'Vienna', 'Dublin', 'Lisbon', 'Prague'];
const ROWS = 3000;

describe('Searching while typing', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let path: string;
  let queries: string[];

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-narrow-'));
    path = join(tmp, 'people.csv');
    writeFileSync(path, 'id,name,city,score\n' + Array.from({ length: ROWS }, (_, i) =>
      `${i},name ${i},${CITIES[i % CITIES.length]},${(i * 37) % 1000}`).join('\n') + '\n');
    vi.spyOn(vscode.window as any, 'showWarningMessage').mockImplementation(async () => undefined);
    queries = [];
    const query = engine.query.bind(engine);
    vi.spyOn(engine, 'query').mockImplementation(async (sql: string, ...rest: any[]) => { queries.push(sql); return query(sql, ...rest); });
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  async function open(file = path): Promise<FakeWebviewPanel> {
    const before = created.length;
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(file) as any, 1 as any);
    expect(created.length).toBe(before + 1); // a panel of its own
    const p = created[created.length - 1];
    await p.send({ type: 'ready' });
    return p;
  }

  let copies = 0;

  /** Search, and return every row shown and whether the previous result was searched */
  async function search(p: FakeWebviewPanel, term: string): Promise<{ ids: string[]; narrowed: boolean; count: number }> {
    queries.length = 0;
    await p.send({ type: 'search', term });
    const count = p.last('dataPage').data.filteredRows;
    const page = count > 0 ? await p.fetchPage(0, count) : { rows: [] };
    if (!page) { throw new Error(`no page for "${term}" (${count} rows): ${p.last('error')?.message} ${JSON.stringify(p.messages.map(m => m.type))}`); }
    const ids = page.rows.map(r => r[0]);
    const built = queries.filter(q => q.startsWith('CREATE TEMP TABLE "__view_'));
    return { ids, count, narrowed: built.length === 1 && /FROM "__view_[^"]*" v WHERE v\.__key IN/.test(built[0]) };
  }

  /** The same search in a panel of its own (a copy of the file): from the whole table */
  async function fresh(term: string, extra: (p: FakeWebviewPanel) => Promise<void> = async () => {}): Promise<string[]> {
    const copy = join(tmp, `copy-${++copies}.csv`);
    copyFileSync(path, copy);
    const p = await open(copy);
    await extra(p);
    const r = await search(p, term);
    expect(r.narrowed).toBe(false);
    p.dispose();
    return r.ids;
  }

  it('each longer term searches the previous result, with the same rows as a search of the whole table', async () => {
    const p = await open();
    const steps = ['mo', 'mon', 'mont', 'montr', 'montreal'];
    const results: { ids: string[]; narrowed: boolean }[] = [];
    for (const term of steps) { results.push(await search(p, term)); }
    expect(results.map(r => r.narrowed)).toEqual([false, true, true, true, true]);
    for (let i = 0; i < steps.length; i++) {
      expect(results[i].ids).toEqual(await fresh(steps[i]));
    }
    expect(results[4].ids.length).toBe(Array.from({ length: ROWS }, (_, i) => CITIES[i % CITIES.length]).filter(c => c === 'Montreal').length);
    // case-insensitive throughout (MONTPELLIER, Lemon Grove): still the same as a full search
    expect(results[2].ids).toContain('6');
  });

  it('…also under a sort and a filter (the order is kept)', async () => {
    const p = await open();
    await p.send({ type: 'sort', columnIndex: 3, direction: 'desc' });
    await p.send({ type: 'setFilters', filters: { 2: ['Monaco', 'Montreal', 'Monterrey'] } });
    await search(p, 'mon');
    const r = await search(p, 'mont');
    expect(r.narrowed).toBe(true);
    expect(r.ids).toEqual(await fresh('mont', async f => {
      await f.send({ type: 'sort', columnIndex: 3, direction: 'desc' });
      await f.send({ type: 'setFilters', filters: { 2: ['Monaco', 'Montreal', 'Monterrey'] } });
    }));
  });

  it('rows deleted from the previous result stay deleted', async () => {
    const p = await open();
    const first = await search(p, 'mon');
    const page = (await p.fetchPage(0, 5))!;
    await p.send({ type: 'deleteRows', rowids: [page.rowids[0], page.rowids[3]] });
    const r = await search(p, 'mont');
    expect(r.narrowed).toBe(true);
    expect(r.ids).not.toContain(first.ids[0]);
    expect(r.ids).not.toContain(first.ids[3]);
    expect(r.ids).toEqual(await fresh('mont', async f => { await f.send({ type: 'deleteRows', rowids: [page.rowids[0], page.rowids[3]] }); }));
  });

  it('after an edit the whole table is searched: a row edited to match is found', async () => {
    const p = await open();
    const all = (await p.fetchPage(0, 10))!; // row 4 is Rome
    await search(p, 'mon');
    await p.send({ type: 'editCell', rowid: all.rowids[4], columnIndex: 1, value: 'montague' });
    const r = await search(p, 'mont');
    expect(r.narrowed).toBe(false);
    expect(r.ids).toContain('4');
  });

  it('not when the term does not contain the previous one (shorter, other case, cleared)', async () => {
    const p = await open();
    await search(p, 'mont');
    expect((await search(p, 'mon')).narrowed).toBe(false); // shorter: more rows
    expect((await search(p, 'Mont')).narrowed).toBe(false); // other case: not a longer term
    await p.send({ type: 'search', term: '' });
    expect((await search(p, 'm')).narrowed).toBe(false);
  });

  it('a sort or a filter rebuilds the result with the search: a longer term then narrows that one, correctly', async () => {
    const p = await open();
    await search(p, 'mon');
    await p.send({ type: 'sort', columnIndex: 3, direction: 'asc' });
    const sorted = await search(p, 'mont');
    expect(sorted.narrowed).toBe(true);
    expect(sorted.ids).toEqual(await fresh('mont', async f => { await f.send({ type: 'sort', columnIndex: 3, direction: 'asc' }); }));
    await p.send({ type: 'setFilters', filters: { 2: ['Monaco', 'Montreal'] } });
    const filtered = await search(p, 'montr');
    expect(filtered.narrowed).toBe(true);
    expect(filtered.ids).toEqual(await fresh('montr', async f => {
      await f.send({ type: 'sort', columnIndex: 3, direction: 'asc' });
      await f.send({ type: 'setFilters', filters: { 2: ['Monaco', 'Montreal'] } });
    }));
  });

  it('a longer term that skips columns the previous one searched (numbers) is still right', async () => {
    const p = await open();
    await search(p, '12'); // also searches id and score
    const r = await search(p, '12 '); // a space can't be in a number: text columns only
    expect(r.narrowed).toBe(true);
    expect(r.ids).toEqual(await fresh('12 '));
  });

  // Narrowing checks the previous rows column by column: for nearly all of a
  // wide table (the user's 205-column Parquet file) that is far slower than a
  // search, which stops at the first column with the term
  it('after a term most rows contain, a longer one searches the whole table', async () => {
    const p = await open();
    expect((await search(p, 'na')).count).toBe(ROWS); // "name …"
    const r = await search(p, 'nam');
    expect(r.narrowed).toBe(false);
    expect(r.ids).toEqual(await fresh('nam'));
    expect((await search(p, 'name 12')).narrowed).toBe(false); // from every row: a whole search again
    expect((await search(p, 'name 123')).narrowed).toBe(true); // from a few
  });
});
