/**
 * Integration tests: adding tables to a workspace.
 *
 * Adding several files from the dialog stopped at the first one that could
 * not be read: the files before it were loaded but not listed (no way to see
 * or query them by their tab), the ones after it not loaded at all. And it
 * reset the sort, filters and search of the table being looked at, which
 * adding one file by its path does not.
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

const extUri = vscode.Uri.file('/fake-extension');

describe('Adding tables to a workspace', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-workspace-'));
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

  const listed = (p: FakeWebviewPanel) => (p.last('tableList')?.tables ?? []).map((t: { filePath: string }) => t.filePath);
  const choose = (paths: string[]) =>
    vi.spyOn(vscode.window as any, 'showOpenDialog').mockResolvedValue(paths.map(path => vscode.Uri.file(path)));

  it('a file that cannot be read among those chosen: the others are loaded and listed, the error shown', async () => {
    const first = file('people.csv', 'id,name\n1,Ann\n');
    const a = file('a.csv', 'id,x\n1,2\n');
    const broken = file('broken.parquet', 'not a parquet file');
    const b = file('b.csv', 'id,y\n1,3\n');
    const p = await openWorkspace(first);
    choose([a, broken, b]);
    p.clearMessages();
    await p.send({ type: 'addTable', filePath: '' });
    expect(p.last('error')?.message).toMatch(/broken\.parquet|parquet/i);
    expect(listed(p)).toEqual([first, a, b]);
  });

  it('the table being looked at keeps its sort, filters and search', async () => {
    const first = file('people.csv', 'id,name\n1,Ann\n2,Bob\n3,Cy\n');
    const other = file('other.csv', 'id,x\n1,2\n');
    const p = await openWorkspace(first);
    await p.send({ type: 'sort', columnIndex: 1, direction: 'desc' });
    await p.send({ type: 'search', term: 'b' });
    choose([other]);
    p.clearMessages();
    await p.send({ type: 'addTable', filePath: '' });
    const data = p.last('dataPage').data;
    expect(data.sort).toEqual({ columnIndex: 1, direction: 'desc' });
    expect(data.searchTerm).toBe('b');
    expect(data.rows.map((r: string[]) => r[1])).toEqual(['Bob']);
    expect(listed(p)).toEqual([first, other]);
  });

  it('each table\'s page names it: tables with the same columns keep their own widths and selection', async () => {
    const jan = file('jan.csv', 'id,amount\n1,10\n');
    const feb = file('feb.csv', 'id,amount\n2,20\n');
    const p = await openWorkspace(jan);
    await p.send({ type: 'addTable', filePath: feb });
    const [first, second] = p.last('tableList').tables.map((t: { name: string }) => t.name);
    expect(p.last('dataPage').data.tableName).toBe(first);
    await p.send({ type: 'switchTable', tableName: second });
    expect(p.last('dataPage').data.tableName).toBe(second);
  });

  it('the first table of an empty workspace becomes the one looked at', async () => {
    const first = file('people.csv', 'id,name\n1,Ann\n');
    const p = await openWorkspace(first);
    await p.send({ type: 'removeTable', tableName: p.last('tableList').tables[0].name });
    expect(listed(p)).toEqual([]);
    const a = file('a.csv', 'id,x\n1,2\n');
    choose([a]);
    await p.send({ type: 'addTable', filePath: '' });
    expect(p.last('dataPage').data.headers).toEqual(['id', 'x']);
  });
});
