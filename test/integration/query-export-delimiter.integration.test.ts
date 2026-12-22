/**
 * Integration tests: a query's result saved as CSV is written with the
 * delimiter of the file the query is of (a file of semicolons stays so), a
 * .tsv with tabs, and a file of tabs saved as .csv with commas.
 *
 * Real CsvPreviewPanel (fake webview) + real DuckDB.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';
import { CsvWorkspacePanel } from '../../src/panels/CsvWorkspacePanel';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
const extUri = vscode.Uri.file('/fake-extension');

describe("A query's result exported as CSV", () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-queryexport-'));
    vi.spyOn(vscode.window as any, 'showInformationMessage').mockResolvedValue(undefined);
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  /** Open `text` as `name`, query it inline, export the result as CSV to `target`. */
  async function exportQuery(name: string, text: string, target: string): Promise<string> {
    const path = join(tmp, name);
    writeFileSync(path, text);
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
    const panel = created[created.length - 1];
    await panel.send({ type: 'ready' });
    await panel.send({ type: 'executeQuery', sql: `SELECT * FROM "${panel.last('dataPage').data.tableName}" WHERE id > 1`, mode: 'inline' });
    expect(panel.last('queryError')).toBeUndefined();
    vi.spyOn(vscode.window as any, 'showQuickPick').mockImplementation(async (items: any) => items.find((i: any) => i.detail === 'csv') ?? items[0]);
    vi.spyOn(vscode.window as any, 'showSaveDialog').mockResolvedValue(vscode.Uri.file(target));
    await panel.send({ type: 'exportQueryResult', headers: [], rows: [] });
    expect(panel.last('error')).toBeUndefined();
    return readFileSync(target, 'utf8');
  }

  it('a file of semicolons: written with semicolons', async () => {
    const out = await exportQuery('people.csv', 'id;name;note\n1;Ann;x\n2;Bob;"a;b"\n3;Cy;z\n', join(tmp, 'result.csv'));
    expect(out).toBe('id;name;note\n2;Bob;"a;b"\n3;Cy;z\n');
  });

  it('a file of commas stays so; saved as .tsv: tabs', async () => {
    expect(await exportQuery('a.csv', 'id,name\n1,Ann\n2,Bob\n', join(tmp, 'r1.csv'))).toBe('id,name\n2,Bob\n');
    expect(await exportQuery('b.csv', 'id;name\n1;Ann\n2;Bob\n', join(tmp, 'r2.tsv'))).toBe('id\tname\n2\tBob\n');
  });

  it('line breaks, byte order mark and quote character of the file too', async () => {
    const bom = '\uFEFF';
    expect(await exportQuery('d.csv', `${bom}id;name\r\n1;Ann\r\n2;Bob;\r\n`.replace('Bob;', 'Bob'), join(tmp, 'r4.csv')))
      .toBe(`${bom}id;name\r\n2;Bob\r\n`);
    expect(await exportQuery('e.csv', "id;name\n1;'a;b'\n2;'it''s; ok'\n", join(tmp, 'r5.csv'))).toBe("id;name\n2;'it''s; ok'\n");
  });

  it('a query opened in a panel of its own: the same', async () => {
    const path = join(tmp, 'side.csv');
    writeFileSync(path, 'id;name\r\n1;Ann\r\n2;Bob\r\n');
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
    const panel = created[created.length - 1];
    await panel.send({ type: 'ready' });
    await panel.send({ type: 'executeQuery', sql: `SELECT * FROM "${panel.last('dataPage').data.tableName}" WHERE id > 1`, mode: 'side' });
    const result = created[created.length - 1];
    expect(result.viewType).toBe('csvQueryResult');
    await result.send({ type: 'ready' });
    const target = join(tmp, 'side-result.csv');
    vi.spyOn(vscode.window as any, 'showQuickPick').mockImplementation(async (items: any) => items.find((i: any) => i.detail === 'csv') ?? items[0]);
    vi.spyOn(vscode.window as any, 'showSaveDialog').mockResolvedValue(vscode.Uri.file(target));
    await result.send({ type: 'exportQueryResult', headers: [], rows: [] });
    expect(result.last('error')).toBeUndefined();
    expect(readFileSync(target, 'utf8')).toBe('id;name\r\n2;Bob\r\n');
  });

  describe('in a workspace, over several files', () => {
    /** Open `files` in a workspace, query them together, export the result as CSV. */
    async function exportJoin(files: [string, string][], target: string): Promise<string> {
      const paths = files.map(([name, text]) => { const path = join(tmp, name); writeFileSync(path, text); return path; });
      CsvWorkspacePanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(paths[0]) as any);
      const panel = created[created.length - 1];
      await panel.send({ type: 'ready' });
      for (const path of paths.slice(1)) { await panel.send({ type: 'addTable', filePath: path }); }
      const [a, b] = panel.last('tableList').tables.map((t: any) => t.name);
      await panel.send({ type: 'executeQuery', sql: `SELECT "${a}".id, "${a}".name, "${b}".city FROM "${a}" JOIN "${b}" USING (id)`, mode: 'inline' });
      expect(panel.last('queryError')).toBeUndefined();
      vi.spyOn(vscode.window as any, 'showQuickPick').mockImplementation(async (items: any) => items.find((i: any) => i.detail === 'csv') ?? items[0]);
      vi.spyOn(vscode.window as any, 'showSaveDialog').mockResolvedValue(vscode.Uri.file(target));
      await panel.send({ type: 'exportQueryResult', headers: [], rows: [] });
      expect(panel.last('error')).toBeUndefined();
      return readFileSync(target, 'utf8');
    }

    it('files that all use semicolons: the result does too', async () => {
      const out = await exportJoin([['p.csv', 'id;name\r\n1;Ann\r\n'], ['c.csv', 'id;city\r\n1;Rome\r\n']], join(tmp, 'j1.csv'));
      expect(out).toBe('id;name;city\r\n1;Ann;Rome\r\n');
    });

    it('files with different delimiters: commas, DuckDB\'s own', async () => {
      const out = await exportJoin([['p.csv', 'id;name\n1;Ann\n'], ['c.tsv', 'id\tcity\n1\tRome\n']], join(tmp, 'j2.csv'));
      expect(out).toBe('id,name,city\n1,Ann,Rome\n');
    });
  });

  it('a file of tabs saved as .csv: commas', async () => {
    expect(await exportQuery('c.tsv', 'id\tname\n1\tAnn\n2\tBob\n', join(tmp, 'r3.csv'))).toBe('id,name\n2,Bob\n');
  });
});
