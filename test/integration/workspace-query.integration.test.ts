/**
 * Integration tests: a query's result in a workspace when the tables change.
 *
 * Adding, removing or switching tables while a query's result was shown
 * forgot the result without dropping it: DuckDB kept the whole table until
 * the engine restarted (a SELECT * of a 1 GB file: 1 GB held for nothing).
 * And the table looked at did not get its sort, filters and search back:
 * the result's stayed, applied to the table's columns at the same positions.
 *
 * Real CsvWorkspacePanel (fake webview) + real DuckDB worker.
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
import { CsvWorkspacePanel } from '../../src/panels/CsvWorkspacePanel';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const extUri = vscode.Uri.file('/fake-extension');

describe('A query result in a workspace', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-wsquery-'));
    vi.spyOn(vscode.window as any, 'showWarningMessage').mockImplementation(async () => undefined);
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  function file(name: string, content: string): string {
    const path = join(tmp, name);
    writeFileSync(path, content);
    return path;
  }

  async function openWorkspace(path: string): Promise<FakeWebviewPanel> {
    CsvWorkspacePanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any);
    const p = created[created.length - 1];
    await p.send({ type: 'ready' });
    expect(p.last('error')).toBeUndefined();
    return p;
  }

  const results = async () =>
    Number((await engine.query(`SELECT count(*) FROM duckdb_tables() WHERE table_name LIKE '__inline_qr_%'`)).rows[0][0]);

  /** People sorted by name, descending; then a query whose result is sorted by its first column. */
  async function sortedThenQuery(): Promise<{ p: FakeWebviewPanel; table: string }> {
    const p = await openWorkspace(file('people.csv', 'id,name\n1,Ann\n2,Bob\n3,Cy\n'));
    const table = p.last('tableList').tables[0].name;
    await p.send({ type: 'sort', columnIndex: 1, direction: 'desc' });
    await p.send({ type: 'executeQuery', sql: `SELECT id, name FROM "${table}"`, mode: 'inline' });
    expect(p.last('dataPage').data.isQueryResult).toBe(true);
    await p.send({ type: 'sort', columnIndex: 0, direction: 'asc' });
    expect(await results()).toBe(1);
    return { p, table };
  }

  it('adding a table: the result is dropped and the table gets its own view back', async () => {
    const { p } = await sortedThenQuery();
    p.clearMessages();
    await p.send({ type: 'addTable', filePath: file('other.csv', 'id,x\n1,2\n') });
    const data = p.last('dataPage').data;
    expect(data.isQueryResult).toBeFalsy();
    expect(data.sort).toEqual({ columnIndex: 1, direction: 'desc' });
    expect(data.rows.map((r: string[]) => r[1])).toEqual(['Cy', 'Bob', 'Ann']);
    expect(await results()).toBe(0);
  });

  it('removing another table: the result is dropped and the table gets its own view back', async () => {
    const { p } = await sortedThenQuery();
    await p.send({ type: 'addTable', filePath: file('other.csv', 'id,x\n1,2\n') });
    await p.send({ type: 'executeQuery', sql: `SELECT 1 AS one`, mode: 'inline' });
    expect(await results()).toBe(1);
    const other = p.last('tableList').tables[1].name;
    p.clearMessages();
    await p.send({ type: 'removeTable', tableName: other });
    const data = p.last('dataPage').data;
    expect(data.isQueryResult).toBeFalsy();
    expect(data.sort).toEqual({ columnIndex: 1, direction: 'desc' });
    expect(await results()).toBe(0);
  });

  it('switching tables: the result is dropped', async () => {
    const { p } = await sortedThenQuery();
    await p.send({ type: 'addTable', filePath: file('other.csv', 'id,x\n1,2\n') });
    await p.send({ type: 'executeQuery', sql: `SELECT 1 AS one`, mode: 'inline' });
    const other = p.last('tableList').tables[1].name;
    await p.send({ type: 'switchTable', tableName: other });
    expect(p.last('dataPage').data.headers).toEqual(['id', 'x']);
    expect(await results()).toBe(0);
  });
});
