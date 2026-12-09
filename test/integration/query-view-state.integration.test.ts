/**
 * Integration tests: the table's sort, filters and search around an inline
 * query.
 *
 * They are kept by column position. Running a query cleared them, clearing it
 * didn't: a sort or filter made on the query's result then applied to the
 * file's column at the same position (something else entirely), and the
 * file's own sort and filters were gone. The same after Stop (the engine
 * restarts, the query goes). The file's view is kept while a query's result
 * is shown, and comes back when it goes.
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

const extUri = vscode.Uri.file('/fake-extension');

describe("The table's view around an inline query", () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let p: FakeWebviewPanel;
  let table: string;

  beforeEach(async () => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-queryview-'));
    vi.spyOn(vscode.window as any, 'showWarningMessage').mockImplementation(async () => undefined);
    const path = join(tmp, 'people.csv');
    writeFileSync(path, 'id,name,city\n1,Ann,Rome\n2,Bob,Milan\n3,Cy,Rome\n4,Dee,Turin\n5,Eve,Rome\n');
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
    p = created[created.length - 1];
    await p.send({ type: 'ready' });
    expect(p.last('error')).toBeUndefined();
    table = p.last('dataPage').data.tableName;
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  const shown = () => p.last('dataPage').data;
  const ids = async () => (await p.fetchPage(0, 10))!.rows.map(r => r[0]);

  async function fileViewThenQuery(): Promise<void> {
    // The file: Rome only, by name descending
    await p.send({ type: 'setFilters', filters: { 2: ['Rome'] } });
    await p.send({ type: 'sort', columnIndex: 1, direction: 'desc' });
    expect(await ids()).toEqual(['5', '3', '1']);
    // A query; its result sorted and filtered on its own first column (the city)
    await p.send({ type: 'executeQuery', sql: `SELECT city, name FROM "${table}"`, mode: 'inline' });
    expect(p.last('queryError')).toBeUndefined();
    expect(shown().filters).toEqual({});
    await p.send({ type: 'sort', columnIndex: 0, direction: 'asc' });
    await p.send({ type: 'setFilters', filters: { 0: ['Milan', 'Turin'] } });
    expect((await p.fetchPage(0, 10))!.rows.map(r => r[0])).toEqual(['Milan', 'Turin']);
  }

  it("clearing the query: the file's sort and filters are back, none of the result's", async () => {
    await fileViewThenQuery();
    await p.send({ type: 'clearQuery' });
    expect(shown().isQueryResult).toBeFalsy();
    expect(shown().sort).toEqual({ columnIndex: 1, direction: 'desc' });
    expect(shown().filters).toEqual({ 2: ['Rome'] });
    expect(await ids()).toEqual(['5', '3', '1']);
  });

  it('a second query replaces the first: clearing it still gives the file its own view', async () => {
    await fileViewThenQuery();
    await p.send({ type: 'executeQuery', sql: `SELECT name FROM "${table}"`, mode: 'inline' });
    await p.send({ type: 'clearQuery' });
    expect(shown().filters).toEqual({ 2: ['Rome'] });
    expect(await ids()).toEqual(['5', '3', '1']);
  });

  it("Stop (the engine restarts, the query goes): the file's view, not the result's", async () => {
    await fileViewThenQuery();
    p.clearMessages();
    await p.send({ type: 'cancelQuery' });
    await vi.waitFor(() => expect(p.last('dataPage')).toBeDefined(), { timeout: 20_000 });
    expect(shown().isQueryResult).toBeFalsy();
    expect(shown().filters).toEqual({ 2: ['Rome'] });
    expect(shown().sort).toEqual({ columnIndex: 1, direction: 'desc' });
    expect(await ids()).toEqual(['5', '3', '1']);
  });

  it("an undo makes the query fail (it runs again on the rows back): the file's view, not the result's", async () => {
    // Dee's row removed, then a query that fails on it
    const page = shown();
    await p.send({ type: 'deleteRow', rowid: page.rowids[page.rows.findIndex((r: string[]) => r[1] === 'Dee')] });
    await p.send({ type: 'setFilters', filters: { 2: ['Rome'] } });
    await p.send({ type: 'sort', columnIndex: 1, direction: 'desc' });
    await p.send({
      type: 'executeQuery', mode: 'inline',
      sql: `SELECT city, name FROM "${table}" WHERE CASE WHEN name = 'Dee' THEN error('Dee is back') ELSE true END`,
    });
    expect(p.last('queryError')).toBeUndefined();
    await p.send({ type: 'sort', columnIndex: 0, direction: 'asc' });
    await p.send({ type: 'setFilters', filters: { 0: ['Milan'] } });

    await p.send({ type: 'undo' });
    expect(p.last('queryError')?.message).toContain('Dee is back');
    expect(shown().isQueryResult).toBeFalsy();
    expect(shown().sort).toEqual({ columnIndex: 1, direction: 'desc' });
    expect(shown().filters).toEqual({ 2: ['Rome'] });
    expect(await ids()).toEqual(['5', '3', '1']);

    // A query run later, then cleared: the file's view still
    await p.send({ type: 'executeQuery', sql: `SELECT name FROM "${table}"`, mode: 'inline' });
    await p.send({ type: 'sort', columnIndex: 0, direction: 'asc' });
    await p.send({ type: 'clearQuery' });
    expect(shown().sort).toEqual({ columnIndex: 1, direction: 'desc' });
    expect(await ids()).toEqual(['5', '3', '1']);
  });

  it('a search made on the result goes with it; the one on the file comes back', async () => {
    await p.send({ type: 'search', term: 'ro' });
    expect(await ids()).toEqual(['1', '3', '5']);
    await p.send({ type: 'executeQuery', sql: `SELECT name FROM "${table}"`, mode: 'inline' });
    await p.send({ type: 'search', term: 'b' });
    await p.send({ type: 'clearQuery' });
    expect(shown().searchTerm).toBe('ro');
    expect(await ids()).toEqual(['1', '3', '5']);
  });
});
