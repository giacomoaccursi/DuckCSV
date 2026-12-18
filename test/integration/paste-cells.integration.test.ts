/**
 * Integration tests: cells pasted into the preview — from the cell chosen
 * down and right, rows added when the table has too few, columns past its
 * last left out, one value filling a selection; one undo step; a JSON
 * file's table changes the file.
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

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
const extUri = vscode.Uri.file('/fake-extension');

describe('Paste', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-paste-'));
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  async function open(name: string, text: string): Promise<{ panel: FakeWebviewPanel; path: string }> {
    const path = join(tmp, name);
    writeFileSync(path, text);
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
    const panel = created[created.length - 1];
    await panel.send({ type: 'ready' });
    expect(panel.last('error')).toBeUndefined();
    return { panel, path };
  }
  const rows = async (panel: FakeWebviewPanel) => (await panel.fetchPage(0, 100))!.rows;
  const CSV = 'id,name,city\n1,Ann,Rome\n2,Bob,Bari\n';

  it('a block from the cell chosen; rows added past the end; one undo step', async () => {
    const { panel, path } = await open('p.csv', CSV);
    await panel.send({ type: 'pasteCells', startRow: 1, startCol: 1, rows: [['Robert', 'Milan'], ['Cy', 'Turin'], ['Di', 'Pisa']] });
    expect(panel.last('error')).toBeUndefined();
    expect(await rows(panel)).toEqual([['1', 'Ann', 'Rome'], ['2', 'Robert', 'Milan'], ['', 'Cy', 'Turin'], ['', 'Di', 'Pisa']]);
    expect(created[created.length - 1].title).toBe('● p.csv');
    await panel.send({ type: 'undo' });
    expect(await rows(panel)).toEqual([['1', 'Ann', 'Rome'], ['2', 'Bob', 'Bari']]);
    await panel.send({ type: 'redo' });
    await panel.send({ type: 'save' });
    expect(readFileSync(path, 'utf8')).toBe('id,name,city\n1,Ann,Rome\n2,Robert,Milan\n,Cy,Turin\n,Di,Pisa\n');
  });

  it('columns past the last left out, and said', async () => {
    const info = vi.spyOn(vscode.window as any, 'showInformationMessage').mockResolvedValue(undefined);
    const { panel } = await open('p.csv', CSV);
    await panel.send({ type: 'pasteCells', startRow: 0, startCol: 2, rows: [['Paris', 'extra', 'more']] });
    expect(await rows(panel)).toEqual([['1', 'Ann', 'Paris'], ['2', 'Bob', 'Bari']]);
    expect(info.mock.calls[0][0]).toBe("DuckCSV: 2 pasted columns past the table's last were left out.");
  });

  it('one value fills the selection; text in a number column makes it text', async () => {
    const { panel } = await open('p.csv', CSV);
    await panel.send({ type: 'pasteCells', startRow: 0, startCol: 0, rows: [['x']], fill: { rows: 2, cols: 2 } });
    expect(await rows(panel)).toEqual([['x', 'x', 'Rome'], ['x', 'x', 'Bari']]);
  });

  it("not into a query's result", async () => {
    const { panel } = await open('p.csv', CSV);
    await panel.send({ type: 'executeQuery', sql: 'SELECT * FROM p', mode: 'inline' });
    await panel.send({ type: 'pasteCells', startRow: 0, startCol: 0, rows: [['9']] });
    expect(panel.last('error').message).toMatch(/can't be pasted into a query's result/);
  });

  it("a JSON file's table: the file changed too, undone with it", async () => {
    const { panel, path } = await open('p.json', '[\n  {"id": 1, "name": "Ann"},\n  {"id": 2, "name": "Bob"}\n]\n');
    // Opened in the tree: its table, as the Table button shows it
    await panel.send({ type: 'jsonShowTable', path: panel.last('jsonView').table });
    await panel.send({ type: 'pasteCells', startRow: 1, startCol: 1, rows: [['Robert'], ['Cy']] });
    expect(await rows(panel)).toEqual([['1', 'Ann'], ['2', 'Robert'], ['', 'Cy']]);
    await panel.send({ type: 'save' });
    expect(readFileSync(path, 'utf8')).toBe('[\n  {"id": 1, "name": "Ann"},\n  {"id": 2, "name": "Robert"},\n  {"name": "Cy"}\n]\n');
    await panel.send({ type: 'undo' });
    expect(await rows(panel)).toEqual([['1', 'Ann'], ['2', 'Bob']]);
  });
});
