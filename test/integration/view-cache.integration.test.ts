/**
 * Integration tests: going back to a sort, filter or search shown before
 * takes the view kept for it instead of building it again (300–400 ms on 1M
 * rows): asc ↔ desc, a column sorted before, a search term shortened with
 * Backspace. Any change of the data drops the views kept: they could show
 * rows in the wrong place, or rows deleted.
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
const ROWS = 2000;

describe('Views kept for going back', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let path: string;
  let queries: string[];
  let copies = 0;

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-viewcache-'));
    path = join(tmp, 'people.csv');
    writeFileSync(path, 'id,name,score\n' + Array.from({ length: ROWS }, (_, i) => `${i},name ${(i * 7919) % ROWS},${(i * 37) % 101}`).join('\n') + '\n');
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
    expect(created.length).toBe(before + 1);
    const p = created[created.length - 1];
    await p.send({ type: 'ready' });
    return p;
  }

  /** Send, then return all rows shown and whether a view was built for it */
  async function show(p: FakeWebviewPanel, message: any): Promise<{ ids: string[]; built: boolean }> {
    queries.length = 0;
    await p.send(message);
    const count = p.last('dataPage').data.filteredRows;
    const ids = count > 0 ? (await p.fetchPage(0, count))!.rows.map(r => r[0]) : [];
    return { ids, built: queries.some(q => q.startsWith('CREATE TEMP TABLE "__view_')) };
  }

  /** The same state in a panel of its own (a copy of the file) */
  async function fresh(...messages: any[]): Promise<string[]> {
    const copy = join(tmp, `copy-${++copies}.csv`);
    copyFileSync(path, copy);
    const p = await open(copy);
    let r = { ids: [] as string[], built: false };
    for (const m of messages) { r = await show(p, m); }
    p.dispose();
    return r.ids;
  }

  const sort = (columnIndex: number, direction: string) => ({ type: 'sort', columnIndex, direction });
  const views = async () => (await engine.query("SELECT count(*) FROM duckdb_tables() WHERE table_name LIKE '__view_%'")).rows[0][0];

  it('asc → desc → asc, and back to a column sorted before: taken, not built again — the same rows', async () => {
    const p = await open();
    const asc = await show(p, sort(1, 'asc'));
    expect(asc.built).toBe(true);
    expect((await show(p, sort(1, 'desc'))).built).toBe(true);
    const again = await show(p, sort(1, 'asc'));
    expect(again.built).toBe(false);
    expect(again.ids).toEqual(asc.ids);
    expect(again.ids).toEqual(await fresh(sort(1, 'asc')));
    await show(p, sort(2, 'asc'));
    const desc = await show(p, sort(1, 'desc'));
    expect(desc.built).toBe(false);
    expect(desc.ids).toEqual(await fresh(sort(1, 'desc')));
  });

  it('a search term shortened again (Backspace) takes the result kept for it', async () => {
    const p = await open();
    const short = await show(p, { type: 'search', term: 'name 1' });
    await show(p, { type: 'search', term: 'name 12' });
    const back = await show(p, { type: 'search', term: 'name 1' });
    expect(back.built).toBe(false);
    expect(back.ids).toEqual(short.ids);
    expect(back.ids).toEqual(await fresh({ type: 'search', term: 'name 1' }));
  });

  it('after an edit, going back builds again: the edited row is where it belongs now', async () => {
    const p = await open();
    await show(p, sort(2, 'asc'));
    const first = (await p.fetchPage(0, 1))!;
    await show(p, sort(2, 'desc'));
    await p.send({ type: 'editCell', rowid: first.rowids[0], columnIndex: 2, value: '1000' }); // lowest score → highest
    const asc = await show(p, sort(2, 'asc'));
    expect(asc.built).toBe(true);
    expect(asc.ids.at(-1)).toBe(first.rows[0][0]);
  });

  it('after a delete or an undo, going back builds again: no deleted row, every restored one', async () => {
    const p = await open();
    const asc = await show(p, sort(1, 'asc'));
    await show(p, sort(1, 'desc'));
    const page = (await p.fetchPage(0, 3))!;
    await p.send({ type: 'deleteRows', rowids: page.rowids });
    const after = await show(p, sort(1, 'asc'));
    expect(after.built).toBe(true);
    expect(after.ids).toEqual(asc.ids.filter(id => !page.rows.map(r => r[0]).includes(id)));
    await show(p, sort(1, 'desc'));
    await p.send({ type: 'undo' });
    const undone = await show(p, sort(1, 'asc'));
    expect(undone.built).toBe(true);
    expect(undone.ids).toEqual(asc.ids);
  });

  it('a view shown when a row was edited is not kept: going back after it builds again (found by the fuzzer)', async () => {
    // Edits leave the current view as it is (rows stay where they are): it is
    // no longer what its search computes. Kept, a later Backspace showed it:
    // an empty grid where the edited row matches.
    const p = await open();
    const empty = await show(p, { type: 'search', term: 'zz' });
    expect(empty.ids).toEqual([]);
    await p.send({ type: 'editCell', rowid: 5, columnIndex: 1, value: 'zzz' }); // the row with id 5 (file order)
    await show(p, { type: 'search', term: 'zzz' });
    const back = await show(p, { type: 'search', term: 'zz' });
    expect(back.built).toBe(true);
    expect(back.ids).toEqual(['5']);
  });

  it('a few views are kept, never more; none is left when the panel closes', async () => {
    const p = await open();
    for (let i = 0; i < 12; i++) { await show(p, sort(i % 3, i % 2 === 0 ? 'asc' : 'desc')); }
    expect(Number(await views())).toBeLessThanOrEqual(5); // the current one + 4 kept
    p.dispose();
    await flush(engine);
    expect(Number(await views())).toBe(0);
  });
});
