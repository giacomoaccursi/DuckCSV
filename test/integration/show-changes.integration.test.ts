/**
 * Integration tests: the Changes button — shown while a file has changes not
 * saved, and VS Code's diff of the file on disk next to what Save would
 * write (a CSV file's in its own encoding, a JSON file's from its tree).
 *
 * Real CsvPreviewPanel (fake webview) + real DuckDB.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { sqlPath } from '../helpers/sqlPath';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';
import { comparedText } from '../../src/panels/compareDocuments';
import { encodeCp1252 } from '../../src/shared/textEncoding';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
const extUri = vscode.Uri.file('/fake-extension');

describe('Changes', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let diffs: unknown[][];

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-changes-test-'));
    diffs = [];
    vi.spyOn(vscode.commands as any, 'executeCommand').mockImplementation(async (...args: unknown[]) => {
      if (args[0] === 'vscode.diff') { diffs.push(args.slice(1)); }
    });
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  async function open(name: string, content: string | Buffer): Promise<{ panel: FakeWebviewPanel; path: string }> {
    const path = join(tmp, name);
    writeFileSync(path, content);
    return { panel: await openPath(path), path };
  }

  async function openPath(path: string): Promise<FakeWebviewPanel> {
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
    const panel = created[created.length - 1];
    await panel.send({ type: 'ready' });
    expect(panel.last('error')).toBeUndefined();
    return panel;
  }

  /** The texts of the last diff opened: on disk, not saved; and its title. */
  function lastDiff(): { saved: string | undefined; now: string | undefined; title: string; left: vscode.Uri; right: vscode.Uri } {
    const [left, right, title] = diffs[diffs.length - 1] as [vscode.Uri, vscode.Uri, string];
    return { saved: comparedText(left), now: comparedText(right), title, left, right };
  }

  const CSV = 'id,name,city\n1,Ann,Rome\n2,Bob,Bari\n';

  it('a CSV file: the button shown with its first change; the file on disk next to what Save would write; hidden once saved', async () => {
    const { panel, path } = await open('people.csv', CSV);
    expect(panel.last('dirty')).toBeUndefined();

    await panel.send({ type: 'editCell', rowid: 1, columnIndex: 1, value: 'Robert' });
    expect(panel.ofType('dirty')).toEqual([{ type: 'dirty', dirty: true, comparable: true }]);
    await panel.send({ type: 'editCell', rowid: 0, columnIndex: 2, value: 'Milan, Italy' });
    // Said once, not for each change
    expect(panel.ofType('dirty')).toHaveLength(1);

    await panel.send({ type: 'showChanges' });
    expect(panel.last('error')).toBeUndefined();
    const diff = lastDiff();
    expect(diff.title).toBe('people.csv: on disk ↔ not saved');
    expect(diff.left.path).toMatch(/\/on disk\/people\.csv$/);
    expect(diff.right.path).toMatch(/\/not saved\/people\.csv$/);
    expect(diff.saved).toBe(CSV);
    expect(diff.now).toBe('id,name,city\n1,Ann,"Milan, Italy"\n2,Robert,Bari\n');
    // Nothing written to the file itself
    expect(readFileSync(path, 'utf8')).toBe(CSV);

    // Compared again after another change: the same tab, its new text
    await panel.send({ type: 'deleteRow', rowid: 0 });
    await panel.send({ type: 'showChanges' });
    const again = lastDiff();
    expect(again.right.toString()).toBe(diff.right.toString());
    expect(again.now).toBe('id,name,city\n2,Robert,Bari\n');

    await panel.send({ type: 'save' });
    expect(panel.last('dirty')).toEqual({ type: 'dirty', dirty: false, comparable: true });
  });

  it('nothing to save: said, no diff opened', async () => {
    const info = vi.spyOn(vscode.window as any, 'showInformationMessage').mockResolvedValue(undefined);
    const { panel } = await open('people.csv', CSV);
    await panel.send({ type: 'showChanges' });
    expect(diffs).toHaveLength(0);
    expect(info.mock.calls[0][0]).toBe('DuckCSV: people.csv has no changes to save.');
  });

  it('a Windows-1252 file: both sides read as its text', async () => {
    const text = 'nome;città\nNicolò;Forlì\n';
    const { panel } = await open('excel.csv', encodeCp1252(text));
    await panel.send({ type: 'editCell', rowid: 0, columnIndex: 1, value: 'Cantù' });
    await panel.send({ type: 'showChanges' });
    expect(lastDiff().saved).toBe(text);
    expect(lastDiff().now).toBe('nome;città\nNicolò;Cantù\n');
  });

  it("a character Windows-1252 can't hold: shown as Save would write it as UTF-8", async () => {
    const { panel } = await open('excel.csv', encodeCp1252('nome;nota\nNicolò;costa 5 €\n'));
    await panel.send({ type: 'editCell', rowid: 0, columnIndex: 1, value: 'freccia → 😀' });
    await panel.send({ type: 'showChanges' });
    expect(panel.last('error')).toBeUndefined();
    expect(lastDiff().saved).toBe('nome;nota\nNicolò;costa 5 €\n');
    expect(lastDiff().now).toBe('nome;nota\nNicolò;freccia → 😀\n');
  });

  it('a JSON file: its text with the changes made in the tree; none once undone', async () => {
    const pretty = '{\n  "name": "shop",\n  "items": [\n    {"id": 1, "qty": 2}\n  ]\n}\n';
    const { panel } = await open('shop.json', pretty);
    await panel.send({ type: 'jsonEdit', requestId: 1, op: 'set', path: ['items', 0, 'qty'], value: '20' });
    expect(panel.last('dirty')).toEqual({ type: 'dirty', dirty: true, comparable: true });

    await panel.send({ type: 'showChanges' });
    expect(lastDiff().saved).toBe(pretty);
    expect(lastDiff().now).toBe(pretty.replace('"qty": 2', '"qty": 20'));

    await panel.send({ type: 'undo' });
    expect(panel.last('dirty')).toEqual({ type: 'dirty', dirty: false, comparable: true });
  });

  it('a Parquet file: its changes are not compared as text', async () => {
    const path = join(tmp, 'data.parquet');
    await engine.query(`COPY (SELECT i AS id, 'n' || i AS name FROM range(3) r(i)) TO '${sqlPath(path)}' (FORMAT PARQUET)`);
    const panel = await openPath(path);
    await panel.send({ type: 'editCell', rowid: 0, columnIndex: 1, value: 'x' });
    expect(panel.last('dirty')).toEqual({ type: 'dirty', dirty: true, comparable: false });
  });
});
