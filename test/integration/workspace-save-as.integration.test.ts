/**
 * Integration tests: Save As in the workspace writes the table shown — a
 * sheet, a database's table — as a CSV or Parquet file, all of it.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { makeDuckDbFile } from '../helpers/duckdbFile';
import { makeXlsx } from '../helpers/xlsxFile';
import { sqlPath } from '../helpers/sqlPath';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { CsvWorkspacePanel } from '../../src/panels/CsvWorkspacePanel';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe('Save As in the workspace', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-ws-save-'));
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  async function open(path: string): Promise<FakeWebviewPanel> {
    CsvWorkspacePanel.createOrShow(vscode.Uri.file('/ext') as any, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any);
    const p = created[created.length - 1];
    await p.send({ type: 'ready' });
    expect(p.last('error')).toBeUndefined();
    return p;
  }

  async function saveAs(p: FakeWebviewPanel, format: 'csv' | 'parquet', path: string) {
    const pick = vi.spyOn(vscode.window as any, 'showQuickPick').mockResolvedValueOnce({ detail: format });
    if (format === 'parquet') { pick.mockResolvedValueOnce({ codec: 'ZSTD' }); }
    const dialog = vi.spyOn(vscode.window as any, 'showSaveDialog').mockResolvedValue(vscode.Uri.file(path));
    await p.send({ type: 'saveAs' });
    return (dialog.mock.lastCall![0] as any).defaultUri.fsPath as string;
  }

  it('a sheet as CSV: every row, whatever is sorted or searched', async () => {
    const book = join(tmp, 'book.xlsx');
    makeXlsx(book, { 'My Sheet': [['id', 'day'], [1, { n: 45292, format: 'yyyy-mm-dd' }], [2, null]] });
    const p = await open(book);
    await p.send({ type: 'sort', columnIndex: 0, direction: 'desc' });
    await p.send({ type: 'search', term: '2024' });
    const out = join(tmp, 'out.csv');
    expect(await saveAs(p, 'csv', out)).toBe(join(tmp, 'my_sheet.csv'));
    expect(readFileSync(out, 'utf8')).toBe('id,day\n1,2024-01-01\n2,\n');
    expect(p.last('savedCopy')).toEqual({ type: 'savedCopy', fileName: 'out.csv' });
    expect(p.last('saving')).toEqual({ type: 'saving', saving: false });
  });

  it("a DuckDB database's table as Parquet, with its types, in its order", async () => {
    const db = join(tmp, 'shop.duckdb');
    await makeDuckDbFile(db, [`CREATE TABLE t AS SELECT 20000 - i AS id, {'x': i} AS s FROM range(20000) r(i)`, 'DELETE FROM t WHERE id % 7 = 0']);
    const p = await open(db);
    const out = join(tmp, 'out.parquet');
    await saveAs(p, 'parquet', out);
    expect(p.last('saveFailed')).toBeUndefined();
    const read = `read_parquet('${sqlPath(out)}')`;
    expect((await engine.query(`SELECT column_name, column_type FROM (DESCRIBE FROM ${read})`)).rows).toEqual([['id', 'BIGINT'], ['s', 'STRUCT(x BIGINT)']]);
    expect((await engine.query(`SELECT count(*), (SELECT id FROM ${read} LIMIT 1) FROM ${read}`)).rows).toEqual([['17143', '20000']]);
  });

  it('never over a file open in the workspace', async () => {
    const csv = join(tmp, 'a.csv');
    writeFileSync(csv, 'a\n1\n');
    const p = await open(csv);
    await saveAs(p, 'csv', csv);
    expect(p.last('error').message).toMatch(/"a\.csv" is open in this workspace/);
    expect(p.last('saving')).toBeUndefined();
    expect(readFileSync(csv, 'utf8')).toBe('a\n1\n');
  });

  it('a save that fails says so', async () => {
    const csv = join(tmp, 'a.csv');
    writeFileSync(csv, 'a\n1\n');
    const p = await open(csv);
    const error = vi.spyOn(vscode.window as any, 'showErrorMessage').mockResolvedValue(undefined);
    const out = join(tmp, 'missing', 'b.csv');
    await saveAs(p, 'csv', out);
    expect(p.last('saveFailed')).toBeDefined();
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/b\.csv was not saved/));
    expect(existsSync(out)).toBe(false);
  });
});
