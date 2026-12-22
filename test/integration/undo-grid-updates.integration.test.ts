/**
 * Integration tests: what undo and redo send the grid.
 *
 * Every undo or redo sent the whole page again: reading it took 0.1–0.5 s
 * on a large Parquet file (each cell converted to text), for one cell put
 * back. An edit sends that cell; undoing or redoing it does the same. Rows
 * added or removed send the counts (the grid reads its rows again, as after
 * the delete or insert itself).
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

describe('What undo and redo send the grid', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let p: FakeWebviewPanel;

  beforeEach(async () => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-undogrid-'));
    vi.spyOn(vscode.window as any, 'showWarningMessage').mockImplementation(async () => undefined);
    const path = join(tmp, 'people.csv');
    writeFileSync(path, 'id,name,score\n1,Ann,1.5\n2,Bob,2.5\n3,Cy,3.5\n4,Dee,4.5\n');
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
    p = created[created.length - 1];
    await p.send({ type: 'ready' });
    expect(p.last('error')).toBeUndefined();
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  const types = () => p.messages.map(m => m.type);
  const rows = async () => (await p.fetchPage(0, 10))!.rows;

  async function step(msg: object): Promise<void> {
    p.clearMessages();
    await p.send(msg);
  }

  it('undo and redo of an edit send that cell, not the page', async () => {
    const page = (await p.fetchPage(0, 10))!;
    await step({ type: 'editCell', rowid: page.rowids[1], columnIndex: 1, value: 'Bobby' });
    await step({ type: 'undo' });
    expect(types()).not.toContain('dataPage');
    expect(p.last('cellEditConfirm').data).toMatchObject({ rowid: page.rowids[1], columnIndex: 1, value: 'Bob' });
    // Back at the file's state: nothing to save
    expect(p.title.startsWith('●')).toBe(false);
    await step({ type: 'redo' });
    expect(p.title.startsWith('●')).toBe(true);
    expect(types()).not.toContain('dataPage');
    expect(p.last('cellEditConfirm').data).toMatchObject({ rowid: page.rowids[1], columnIndex: 1, value: 'Bobby' });
    expect((await rows())[1]).toEqual(['2', 'Bobby', '2.5']);
  });

  it('a type change undone: the cell and the column type it has again', async () => {
    const page = (await p.fetchPage(0, 10))!;
    await step({ type: 'editCell', rowid: page.rowids[0], columnIndex: 2, value: 'n/a' }); // the column becomes text
    expect(p.last('cellEditConfirm').data.columnTypes[2]).toBe('VARCHAR');
    await step({ type: 'undo' });
    expect(p.last('cellEditConfirm').data).toMatchObject({ value: '1.5' });
    expect(p.last('cellEditConfirm').data.columnTypes[2]).toBe('DOUBLE');
  });

  it('undo and redo of a delete or an insert send the counts; the rows read again are right', async () => {
    const page = (await p.fetchPage(0, 10))!;
    await step({ type: 'deleteRows', rowids: [page.rowids[1]] });
    await step({ type: 'undo' });
    expect(types()).not.toContain('dataPage');
    expect(p.last('rowMutation').data).toMatchObject({ totalRows: 4, filteredRows: 4 });
    expect((await rows()).map(r => r[0])).toEqual(['1', '2', '3', '4']);
    await step({ type: 'redo' });
    expect(p.last('rowMutation').data).toMatchObject({ totalRows: 3 });
    expect((await rows()).map(r => r[0])).toEqual(['1', '3', '4']);

    await step({ type: 'addRowAt', rowid: page.rowids[0], position: 'below' });
    await step({ type: 'undo' });
    expect(p.last('rowMutation').data).toMatchObject({ totalRows: 3 });
    expect((await rows()).map(r => r[0])).toEqual(['1', '3', '4']);
  });

  it('under a sort the edited row keeps its place, its cell sent', async () => {
    await p.send({ type: 'sort', columnIndex: 1, direction: 'desc' });
    const page = (await p.fetchPage(0, 10))!; // Dee, Cy, Bob, Ann
    await step({ type: 'editCell', rowid: page.rowids[0], columnIndex: 1, value: 'Zed' });
    await step({ type: 'undo' });
    expect(p.last('cellEditConfirm').data).toMatchObject({ rowid: page.rowids[0], value: 'Dee' });
    expect((await rows()).map(r => r[1])).toEqual(['Dee', 'Cy', 'Bob', 'Ann']);
  });

  it('with a query result shown, undo still brings the result up to date (whole page)', async () => {
    const table = p.last('dataPage').data.tableName;
    await p.send({ type: 'executeQuery', sql: `SELECT id, name FROM "${table}" WHERE id > 1`, mode: 'inline' });
    const page = (await p.fetchPage(0, 10))!;
    await step({ type: 'editCell', rowid: page.rowids[0], columnIndex: 1, value: 'Bobby' });
    await step({ type: 'undo' });
    expect((await rows()).map(r => r[1])).toEqual(['Bob', 'Cy', 'Dee']);
  });
});
