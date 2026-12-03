/**
 * Integration tests: a query result showing a file row more than once
 * (SELECT unnest(accounts) AS account, customerCode FROM …).
 *
 * Its rows were known to the grid by the id of their file row, the same for
 * each account of a customer: opening a long value (the inspector) or copying
 * it read the first row with that id, whichever was clicked — the first
 * account of the customer every time. Such a result's rows are known by their
 * own ids; an edit still goes to the file row, every result row showing it
 * follows.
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
const A = 'a'.repeat(600);
const B = 'b'.repeat(600);

describe('A query result showing a file row more than once', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let p: FakeWebviewPanel;
  let table: string;
  let clipboard: string[];

  beforeEach(async () => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-repeated-'));
    vi.spyOn(vscode.window as any, 'showWarningMessage').mockImplementation(async () => undefined);
    vi.spyOn(vscode.window as any, 'showInformationMessage').mockImplementation(async () => undefined);
    clipboard = [];
    vi.spyOn(vscode.env.clipboard as any, 'writeText').mockImplementation(async (t: string) => { clipboard.push(t); });
    const path = join(tmp, 'people.csv');
    writeFileSync(path, 'id,name\n1,Ann\n2,Bob\n');
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
    p = created[created.length - 1];
    await p.send({ type: 'ready' });
    table = p.last('dataPage').data.tableName;
    // Two long values per person (each longer than a cell carries): Ann a…, Ann b…, Bob a…, Bob b…
    await p.send({ type: 'executeQuery', sql: `SELECT unnest(['${A}', '${B}']) AS v, name FROM "${table}" ORDER BY name, v`, mode: 'inline' });
    expect(p.last('queryError')).toBeUndefined();
    expect(p.last('dataPage').data.editableColumns).toEqual([false, true]);
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  const page = async () => (await p.fetchPage(0, 10))!;

  it('each row has its own id', async () => {
    const { rowids } = await page();
    expect(new Set(rowids).size).toBe(4);
  });

  it("the inspector gets the whole value of the row clicked, not of the person's first row", async () => {
    const { rowids } = await page();
    await p.send({ type: 'cellValue', rowid: rowids[1], columnIndex: 0 }); // Ann, b…
    expect(p.last('cellValue').data.text).toBe(B);
    await p.send({ type: 'cellValue', rowid: rowids[0], columnIndex: 0 }); // Ann, a…
    expect(p.last('cellValue').data.text).toBe(A);
  });

  it('copying the rows copies each one whole', async () => {
    const { rowids } = await page();
    await p.send({ type: 'copyCells', rowids: rowids.slice(0, 2), columns: [0, 1], header: false, delimiter: ',' });
    expect(clipboard.at(-1)).toBe(`${A},Ann\n${B},Ann`);
  });

  it('an edit goes to the file row: every result row showing it follows; undo too', async () => {
    const { rowids } = await page();
    await p.send({ type: 'editCell', rowid: rowids[1], columnIndex: 1, value: 'Anna' });
    expect(p.last('error')).toBeUndefined();
    expect(p.last('cellEditRejected')).toBeUndefined();
    expect((await page()).rows.map(r => r[1])).toEqual(['Anna', 'Anna', 'Bob', 'Bob']);
    const file = await engine.query(`SELECT name FROM "${table}" ORDER BY id`);
    expect(file.rows.map(r => r[0])).toEqual(['Anna', 'Bob']);
    await p.send({ type: 'undo' });
    expect((await page()).rows.map(r => r[1])).toEqual(['Ann', 'Ann', 'Bob', 'Bob']);
  });
});
