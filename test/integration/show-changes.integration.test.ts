/**
 * Integration tests: the Changes button — shown while a file has changes not
 * saved — and the Changes view: the file on disk next to what Save would
 * write (a CSV file's in its own encoding, a JSON file's from its tree, a
 * Parquet file's row by row), only the lines asked for read; its changes
 * put back one by one, or all of them discarded.
 *
 * Real CsvPreviewPanel (fake webview) + real DuckDB.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { sqlPath } from '../helpers/sqlPath';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';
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

  const CSV = 'id,name,city\n1,Ann,Rome\n2,Bob,Bari\n';

  /** The changes view. */
  const ownView = () => created.find(p => p.viewType === 'duckcsvChanges')!;
  const ready = new WeakSet<FakeWebviewPanel>();
  /** What the changes view shows: its two texts (every line read) and its diff. */
  async function viewed(): Promise<{ saved: string; now: string; diff: any }> {
    const view = ownView();
    if (!ready.has(view)) { ready.add(view); await view.send({ type: 'ready' }); }
    const diff = view.last('diff');
    await view.send({ type: 'lines', requestId: 999, want: [['a', 0, diff.lines.a], ['b', 0, diff.lines.b]] });
    const [[, , a], [, , b]] = view.last('lines').got;
    const text = (lines: string[]) => lines.map(line => line + '\n').join('');
    return { saved: text(a), now: text(b), diff };
  }

  it('a CSV file: the button shown with its first change; the file on disk next to what Save would write; hidden once saved', async () => {
    const { panel, path } = await open('people.csv', CSV);
    expect(panel.last('dirty')).toBeUndefined();

    await panel.send({ type: 'editCell', rowid: 1, columnIndex: 1, value: 'Robert' });
    expect(panel.ofType('dirty')).toEqual([{ type: 'dirty', dirty: true, comparable: true }]);
    await panel.send({ type: 'editCell', rowid: 0, columnIndex: 2, value: 'Milan, Italy' });
    // Said once, not for each change
    expect(panel.ofType('dirty')).toHaveLength(1);

    // In our own view (never VS Code's diff: its changes can be put back there one by one)
    await panel.send({ type: 'showChanges' });
    expect(panel.last('error')).toBeUndefined();
    expect(diffs).toHaveLength(0);
    expect(ownView().title).toBe('people.csv: on disk ↔ not saved');
    const shown = await viewed();
    expect(shown.diff).toMatchObject({ revertable: true, header: { a: 'id,name,city', b: 'id,name,city' } });
    expect(shown.saved).toBe(CSV);
    expect(shown.now).toBe('id,name,city\n1,Ann,"Milan, Italy"\n2,Robert,Bari\n');
    // Nothing written to the file itself
    expect(readFileSync(path, 'utf8')).toBe(CSV);

    // Compared again after another change: the same view, its new text
    await panel.send({ type: 'deleteRow', rowid: 0 });
    await panel.send({ type: 'showChanges' });
    expect(created.filter(p => p.viewType === 'duckcsvChanges')).toHaveLength(1);
    expect((await viewed()).now).toBe('id,name,city\n2,Robert,Bari\n');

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
    const shown = await viewed();
    expect(shown.saved).toBe(text);
    expect(shown.now).toBe('nome;città\nNicolò;Cantù\n');
  });

  it("a character Windows-1252 can't hold: shown as Save would write it as UTF-8", async () => {
    const { panel } = await open('excel.csv', encodeCp1252('nome;nota\nNicolò;costa 5 €\n'));
    await panel.send({ type: 'editCell', rowid: 0, columnIndex: 1, value: 'freccia → 😀' });
    await panel.send({ type: 'showChanges' });
    expect(panel.last('error')).toBeUndefined();
    const shown = await viewed();
    expect(shown.saved).toBe('nome;nota\nNicolò;costa 5 €\n');
    expect(shown.now).toBe('nome;nota\nNicolò;freccia → 😀\n');
  });

  it('a JSON file: its text with the changes made in the tree; none once undone', async () => {
    const pretty = '{\n  "name": "shop",\n  "items": [\n    {"id": 1, "qty": 2}\n  ]\n}\n';
    const { panel } = await open('shop.json', pretty);
    await panel.send({ type: 'jsonEdit', requestId: 1, op: 'set', path: ['items', 0, 'qty'], value: '20' });
    expect(panel.last('dirty')).toEqual({ type: 'dirty', dirty: true, comparable: true });

    await panel.send({ type: 'showChanges' });
    expect(diffs).toHaveLength(0);
    const shown = await viewed();
    expect(shown.diff).toMatchObject({ revertable: true, changes: [[3, 4, 3, 4]] });
    expect(shown.diff.header).toBeUndefined();
    expect(shown.saved).toBe(pretty);
    expect(shown.now).toBe(pretty.replace('"qty": 2', '"qty": 20'));

    await panel.send({ type: 'undo' });
    expect(panel.last('dirty')).toEqual({ type: 'dirty', dirty: false, comparable: true });
  });

  describe('a Parquet file: row by row, cell by cell, in our own view', () => {
    async function parquet(rows: number): Promise<{ panel: FakeWebviewPanel; path: string }> {
      const path = join(tmp, 'data.parquet');
      await engine.query(
        `COPY (SELECT i AS id, 'name ' || i AS name, CASE WHEN i % 2 = 0 THEN i * 10 END AS score FROM range(${rows}) r(i)) ` +
        `TO '${sqlPath(path)}' (FORMAT PARQUET, ROW_GROUP_SIZE 1000)`
      );
      return { panel: await openPath(path), path };
    }
    const changesView = () => created.find(p => p.viewType === 'duckcsvChanges')!;

    it('a cell changed, a row removed, a column added: the rows changed, the columns changed; the rows read from the files', async () => {
      const { panel, path } = await parquet(5000);
      await panel.send({ type: 'editCell', rowid: 10, columnIndex: 1, value: 'changed' });
      await panel.send({ type: 'deleteRow', rowid: 3000 });
      vi.spyOn(vscode.window as any, 'showInputBox').mockResolvedValueOnce('note');
      await panel.send({ type: 'columnAction', action: 'insertRight', columnIndex: 2 });
      expect(panel.last('dirty')).toEqual({ type: 'dirty', dirty: true, comparable: true });
      await panel.send({ type: 'showChanges' });
      expect(panel.last('error')).toBeUndefined();
      expect(diffs).toHaveLength(0);
      const view = changesView();
      expect(view.title).toBe('data.parquet: on disk ↔ not saved');
      await view.send({ type: 'ready' });
      const diff = view.last('diff');
      expect(diff).toMatchObject({
        fileName: 'data.parquet', lines: { a: 5000, b: 4999 },
        changes: [[10, 11, 10, 11], [3000, 3001, 3000, 3000]],
        table: {
          columns: {
            a: [{ name: 'id', type: 'BIGINT' }, { name: 'name', type: 'VARCHAR' }, { name: 'score', type: 'BIGINT' }],
            b: [{ name: 'id', type: 'BIGINT' }, { name: 'name', type: 'VARCHAR' }, { name: 'score', type: 'BIGINT' }, { name: 'note', type: 'VARCHAR' }],
          },
          changedColumns: ['name'],
          // Each change's: the first (a cell), not the second (a row removed)
          changedIn: { 0: ['name'] },
        },
      });
      // Rows read by their number in each file, only the cells asked for; a NULL told from an empty text
      await view.send({ type: 'lines', requestId: 1, want: [['a', 9, 12, [0, 2]], ['b', 10, 11]] });
      expect(view.last('lines').got).toEqual([
        ['a', 9, [['9', '\uE000'], ['10', '100'], ['11', '\uE000']], [0, 2]],
        ['b', 10, [['10', 'changed', '100', '\uE000']], undefined],
      ]);
      // The file itself untouched
      const { rows } = await engine.query(`SELECT count(*) FROM read_parquet('${sqlPath(path)}')`);
      expect(rows[0][0]).toBe('5000');
    });

    it('closed: DuckDB lets go of what it read, its copies removed', async () => {
      const { panel } = await parquet(10);
      await panel.send({ type: 'editCell', rowid: 1, columnIndex: 1, value: 'x' });
      const dropped = vi.spyOn(engine as any, 'dropFile');
      await panel.send({ type: 'showChanges' });
      const view = changesView();
      await view.send({ type: 'ready' });
      expect(view.last('diff').changes).toEqual([[1, 2, 1, 2]]);
      view.dispose();
      await vi.waitFor(() => expect(dropped.mock.calls.map(c => String(c[0])).filter(p => /on-disk\.parquet$|not-saved\.parquet$/.test(p))).toHaveLength(2));
    });
  });

  describe('only the lines asked for read; a long line in part', () => {
    const changesView = () => created.find(p => p.viewType === 'duckcsvChanges');

    it('a CSV file: its lines changed, the first line kept in sight, only the lines asked for read', async () => {
      const { panel } = await open('people.csv', CSV);
      await panel.send({ type: 'editCell', rowid: 1, columnIndex: 1, value: 'Robert' });
      await panel.send({ type: 'showChanges' });
      expect(diffs).toHaveLength(0);
      const view = changesView()!;
      expect(view.title).toBe('people.csv: on disk ↔ not saved');
      await view.send({ type: 'ready' });
      expect(view.last('diff')).toMatchObject({
        fileName: 'people.csv', lines: { a: 3, b: 3 }, changes: [[2, 3, 2, 3]], header: { a: 'id,name,city', b: 'id,name,city' },
      });
      await view.send({ type: 'lines', requestId: 1, want: [['a', 1, 3], ['b', 2, 3]] });
      expect(view.last('lines')).toEqual({ type: 'lines', requestId: 1, got: [['a', 1, ['1,Ann,Rome', '2,Bob,Bari']], ['b', 2, ['2,Robert,Bari']]] });

      // Out of date after another change, after a save; the preview closed with changes
      await panel.send({ type: 'editCell', rowid: 0, columnIndex: 1, value: 'Anna' });
      expect(view.last('stale')).toEqual({ type: 'stale', reason: 'changed' });
      // Compared again: the same view, the new changes
      view.clearMessages();
      await view.send({ type: 'refresh' });
      await vi.waitFor(() => expect(view.last('diff')).toBeDefined());
      expect(created.filter(p => p.viewType === 'duckcsvChanges')).toHaveLength(1);
      expect(view.last('diff').changes).toEqual([[1, 3, 1, 3]]);
      await panel.send({ type: 'save' });
      expect(view.last('stale')).toEqual({ type: 'stale', reason: 'saved' });
      // Still what it compared, though the file was saved
      await view.send({ type: 'lines', requestId: 3, want: [['a', 1, 2]] });
      expect(view.last('lines').got).toEqual([['a', 1, ['1,Ann,Rome']]]);
      // Its preview closed: not compared again
      panel.dispose();
      await vi.waitFor(() => expect(view.last('previewClosed')).toEqual({ type: 'previewClosed', unsaved: false }));
      view.clearMessages();
      await view.send({ type: 'refresh' });
      expect(view.last('diff')).toBeUndefined();
    });

    it('compared again: its old copy removed; closed: its copy removed', async () => {
      const made: string[] = [];
      const { panel } = await open('people.csv', CSV);
      await panel.send({ type: 'editCell', rowid: 1, columnIndex: 1, value: 'Robert' });
      const before = new Set(readdirSync(tmpdir()).filter(name => name.startsWith('duckcsv-changes-')));
      await panel.send({ type: 'showChanges' });
      for (const name of readdirSync(tmpdir())) {
        if (name.startsWith('duckcsv-changes-') && !before.has(name)) { made.push(name); }
      }
      expect(made).toHaveLength(1);
      // What Save would write, and the file on disk as it was (read from there, not from the file)
      expect(readdirSync(join(tmpdir(), made[0])).sort()).toEqual(['on disk', 'people.csv']);
      await panel.send({ type: 'showChanges' });
      await vi.waitFor(() => expect(existsSync(join(tmpdir(), made[0]))).toBe(false));
      const second = readdirSync(tmpdir()).filter(name => name.startsWith('duckcsv-changes-') && !before.has(name));
      expect(second).toHaveLength(1);
      changesView()!.dispose();
      await vi.waitFor(() => expect(existsSync(join(tmpdir(), second[0]))).toBe(false));
    });

    it('a JSON file with a line too long (minified): the piece of it around what changed', async () => {
      const items = Array.from({ length: 2000 }, (_, i) => `{"id":${i},"qty":${i % 7}}`);
      const minified = `[${items.join(',')}]`;
      const { panel } = await open('orders.json', minified);
      await panel.send({ type: 'jsonEdit', requestId: 1, op: 'set', path: [1500, 'qty'], value: '99' });
      await panel.send({ type: 'showChanges' });
      expect(diffs).toHaveLength(0);
      const view = changesView()!;
      await view.send({ type: 'ready' });
      expect(view.last('diff')).toMatchObject({ fileName: 'orders.json', lines: { a: 1, b: 1 }, changes: [[0, 1, 0, 1]] });
      expect(view.last('diff').header).toBeUndefined();
      await view.send({ type: 'lines', requestId: 2, want: [['a', 0, 1], ['b', 0, 1]] });
      const [[, , [a]], [, , [b]]] = view.last('lines').got;
      const shown = (parts: (string | number)[]) => parts.filter(p => typeof p === 'string').join('');
      expect(shown(a)).toContain('{"id":1500,"qty":2}');
      expect(shown(b)).toContain('{"id":1500,"qty":99}');
      expect(shown(b).length).toBeLessThan(1000);
    });
  });

  describe('Discard all changes', () => {
    const asked = () => vi.spyOn(vscode.window as any, 'showWarningMessage');

    it('a CSV file: asked first; cancelled, nothing changes; confirmed, the file read again from disk', async () => {
      const { panel, path } = await open('people.csv', CSV);
      await panel.send({ type: 'editCell', rowid: 1, columnIndex: 1, value: 'Robert' });
      const ask = asked().mockResolvedValueOnce(undefined);
      await panel.send({ type: 'discardChanges' });
      expect(ask.mock.calls[0][0]).toBe("Discard all changes to people.csv? It is read again from disk; this can't be undone.");
      expect((await panel.fetchPage(0, 10))!.rows[1][1]).toBe('Robert');
      asked().mockResolvedValueOnce('Discard Changes');
      await panel.send({ type: 'discardChanges' });
      expect((await panel.fetchPage(0, 10))!.rows.map(r => r[1])).toEqual(['Ann', 'Bob']);
      expect(panel.last('dirty')).toEqual({ type: 'dirty', dirty: false, comparable: true });
      expect(created[created.length - 1].title).toBe('people.csv');
      expect(readFileSync(path, 'utf8')).toBe(CSV);
      // Nothing to undo: the changes are gone
      await panel.send({ type: 'undo' });
      expect((await panel.fetchPage(0, 10))!.rows.map(r => r[1])).toEqual(['Ann', 'Bob']);
    });

    it('a JSON file: its tree as the file has it', async () => {
      const text = '{\n  "name": "shop",\n  "port": 80\n}\n';
      const { panel, path } = await open('shop.json', text);
      await panel.send({ type: 'jsonEdit', requestId: 1, op: 'set', path: ['port'], value: '9090' });
      asked().mockResolvedValueOnce('Discard Changes');
      panel.clearMessages();
      await panel.send({ type: 'discardChanges' });
      expect(panel.last('jsonView')).toMatchObject({ reset: true, root: { kind: 'object', count: 2 } });
      expect(panel.last('dirty')).toEqual({ type: 'dirty', dirty: false, comparable: true });
      await panel.send({ type: 'jsonRead', requestId: 2, reads: [{ path: [], from: 0, count: 10 }] });
      expect(JSON.stringify(panel.last('jsonRead'))).toContain('80');
      expect(readFileSync(path, 'utf8')).toBe(text);
    });

    it('from the Changes view: its preview asks, discards, and the view closes', async () => {
      const { panel } = await open('people.csv', CSV);
      await panel.send({ type: 'editCell', rowid: 1, columnIndex: 1, value: 'Robert' });
      await panel.send({ type: 'showChanges' });
      const view = created.find(p => p.viewType === 'duckcsvChanges')!;
      await view.send({ type: 'ready' });
      asked().mockResolvedValueOnce('Discard Changes');
      await view.send({ type: 'discard' });
      await vi.waitFor(() => expect(view.disposed).toBe(true));
      // Read again from disk (the view closed first: nothing left to compare)
      await vi.waitFor(() => expect(panel.last('dirty')).toEqual({ type: 'dirty', dirty: false, comparable: true }));
      await vi.waitFor(async () => expect((await panel.fetchPage(0, 10))!.rows.map(r => r[1])).toEqual(['Ann', 'Bob']));
    });
  });

  describe('Putting one change back', () => {
    /** Put change `k` back from the changes view; it is compared again then. */
    async function revert(k: number): Promise<any> {
      const view = ownView();
      const before = view.ofType('diff').length;
      await view.send({ type: 'revert', change: k });
      if (view.last('revertFailed') && view.ofType('diff').length === before) { return view.last('revertFailed'); }
      await vi.waitFor(() => expect(view.ofType('diff').length).toBeGreaterThan(before));
      return view.last('diff');
    }
    const rows = async (panel: FakeWebviewPanel) => (await panel.fetchPage(0, 100))!.rows;

    it('a CSV file: a cell, a row deleted, a value on two lines, a row added, each put back as it was; one undo step each', async () => {
      const text = 'id,name,price\n1,Ann,1.50\n2,Bob,2\n3,Cy,3\n4,Di,4\n5,"Ed\nand Flo",5\n6,Gus,6\n';
      const { panel, path } = await open('shop.csv', text);
      await panel.send({ type: 'editCell', rowid: 0, columnIndex: 2, value: '9' });
      await panel.send({ type: 'deleteRow', rowid: 2 });
      await panel.send({ type: 'editCell', rowid: 4, columnIndex: 1, value: 'Ed' });
      await panel.send({ type: 'addRow' });
      await panel.send({ type: 'showChanges' });
      expect((await viewed()).diff.changes).toEqual([[1, 2, 1, 2], [3, 4, 3, 3], [5, 7, 4, 5], [8, 8, 6, 7]]);

      // The number as the file writes it (1.50), not as DuckDB would
      let diff = await revert(0);
      expect(diff.changes).toHaveLength(3);
      expect((await rows(panel))[0]).toEqual(['1', 'Ann', '1.50']);
      // The row deleted, back in its place
      diff = await revert(0);
      expect((await rows(panel)).map(r => r[0])).toEqual(['1', '2', '3', '4', '5', '6', '']);
      // The value on two lines
      diff = await revert(0);
      expect((await rows(panel))[4]).toEqual(['5', 'Ed\nand Flo', '5']);
      // The row added: gone
      diff = await revert(0);
      expect(diff.changes).toEqual([]);
      await panel.send({ type: 'save' });
      expect(readFileSync(path, 'utf8')).toBe(text);

      // Each a step to undo: the last one undone, the row added is back
      await panel.send({ type: 'undo' });
      expect(await rows(panel)).toHaveLength(7);
    });

    it('everything put back: nothing left to save; a new edit, or an undo, brings the changes back', async () => {
      const { panel } = await open('people.csv', CSV);
      await panel.send({ type: 'editCell', rowid: 1, columnIndex: 1, value: 'Robert' });
      expect(panel.last('dirty')).toMatchObject({ dirty: true });
      await panel.send({ type: 'showChanges' });
      await viewed();
      expect((await revert(0)).changes).toEqual([]);
      await vi.waitFor(() => expect(panel.last('dirty')).toMatchObject({ dirty: false }));
      expect(panel.last('dirty')).toMatchObject({ comparable: true });
      // Undone: the change is back
      await panel.send({ type: 'undo' });
      expect(panel.last('dirty')).toMatchObject({ dirty: true });
      expect((await rows(panel))[1][1]).toBe('Robert');
      // An edit made while it compared: not cleared
      await panel.send({ type: 'redo' });
      await panel.send({ type: 'showChanges' });
      await viewed();
      await panel.send({ type: 'editCell', rowid: 0, columnIndex: 1, value: 'Anna' });
      expect(panel.last('dirty')).toMatchObject({ dirty: true });
    });

    it('an edit undone, by hand: nothing left to save; redone, saved, undone: there is again', async () => {
      const { panel } = await open('people.csv', CSV);
      expect(panel.last('dirty')).toBeUndefined();
      await panel.send({ type: 'editCell', rowid: 1, columnIndex: 1, value: 'Robert' });
      expect(panel.last('dirty')).toMatchObject({ dirty: true });
      await panel.send({ type: 'undo' });
      expect(panel.last('dirty')).toMatchObject({ dirty: false });
      await panel.send({ type: 'redo' });
      expect(panel.last('dirty')).toMatchObject({ dirty: true });
      await panel.send({ type: 'save' });
      expect(panel.last('dirty')).toMatchObject({ dirty: false });
      await panel.send({ type: 'undo' });
      expect(panel.last('dirty')).toMatchObject({ dirty: true });
      await panel.send({ type: 'redo' });
      expect(panel.last('dirty')).toMatchObject({ dirty: false });
      // Another edit after an undo past the save: the saved state can't be reached by undoing
      await panel.send({ type: 'undo' });
      await panel.send({ type: 'editCell', rowid: 0, columnIndex: 1, value: 'Anna' });
      await panel.send({ type: 'undo' });
      expect(panel.last('dirty')).toMatchObject({ dirty: true });
    });

    it('a JSON file put back: nothing left to save', async () => {
      const { panel } = await open('shop.json', '{\n  "a": 1,\n  "b": 2\n}\n');
      await panel.send({ type: 'jsonEdit', requestId: 1, op: 'set', path: ['b'], value: '3' });
      await panel.send({ type: 'showChanges' });
      await viewed();
      expect((await revert(0)).changes).toEqual([]);
      await vi.waitFor(() => expect(panel.last('dirty')).toMatchObject({ dirty: false }));
    });

    it('not when changed since it compared, nor when its columns changed', async () => {
      const { panel } = await open('people.csv', CSV);
      await panel.send({ type: 'editCell', rowid: 1, columnIndex: 1, value: 'Robert' });
      await panel.send({ type: 'showChanges' });
      await viewed();
      await panel.send({ type: 'editCell', rowid: 0, columnIndex: 1, value: 'Anna' });
      expect((await revert(0)).message).toBe('Changed since: compare again first.');
      vi.spyOn(vscode.window as any, 'showInputBox').mockResolvedValueOnce('note');
      await panel.send({ type: 'columnAction', action: 'insertRight', columnIndex: 2 });
      await panel.send({ type: 'showChanges' });
      await vi.waitFor(() => expect(ownView().last('diff').changes.length).toBeGreaterThan(0));
      expect((await revert(0)).message).toMatch(/column names changed|columns changed/);
    });

    it('a Parquet file: a NULL put back as NULL, an empty text as an empty text; a nested value as the file has it', async () => {
      const path = join(tmp, 'nulls.parquet');
      await engine.query(
        `COPY (SELECT i AS id, CASE WHEN i = 0 THEN NULL ELSE ''  END AS a, CASE WHEN i = 0 THEN '' END AS b, ` +
        `CASE WHEN i = 1 THEN NULL ELSE {'m': MAP {'k': i}, 'n': 'say "hi"'} END AS o FROM range(3) r(i)) TO '${sqlPath(path)}' (FORMAT PARQUET)`
      );
      const panel = await openPath(path);
      const state = async () => (await engine.query(
        `SELECT id, a IS NULL, length(a), b IS NULL, length(b), CAST(to_json(o) AS VARCHAR) FROM read_parquet('${sqlPath(path)}') ORDER BY id`
      )).rows;
      const before = await state();
      await panel.send({ type: 'editCell', rowid: 0, columnIndex: 1, value: 'x' });
      await panel.send({ type: 'editCell', rowid: 0, columnIndex: 2, value: 'y' });
      await panel.send({ type: 'editCell', rowid: 1, columnIndex: 3, value: '{"m":{"k":5},"n":"z"}' });
      await panel.send({ type: 'editCell', rowid: 2, columnIndex: 3, value: '{"m":{"k":7},"n":"z"}' });
      await panel.send({ type: 'showChanges' });
      const view = ownView();
      await view.send({ type: 'ready' });
      expect(view.last('diff').changes.length).toBeGreaterThan(0);
      for (let i = 0; i < 3 && view.last('diff').changes.length > 0; i++) {
        const shown = await revert(0);
        expect(shown.message).toBeUndefined();
      }
      expect(view.last('diff').changes).toEqual([]);
      await panel.send({ type: 'save' });
      expect(await state()).toEqual(before);
    });

    it('a CSV file escaping quotes with a backslash: its values put back as they are', async () => {
      const text = 'id,txt\n1,"say \\"hi, you\\""\n2,"two\nlines \\" here"\n3,z\n';
      const { panel } = await open('esc.csv', text);
      const before = await rows(panel);
      expect(before[0][1]).toBe('say "hi, you"');
      await panel.send({ type: 'editCell', rowid: 0, columnIndex: 1, value: 'x' });
      await panel.send({ type: 'editCell', rowid: 1, columnIndex: 1, value: 'y' });
      await panel.send({ type: 'showChanges' });
      await viewed();
      // The two rows are one change (their lines are next to each other)
      expect((await revert(0)).changes).toEqual([]);
      expect(await rows(panel)).toEqual(before);
    });

    it('not a row the file was read without (it could not be): refused, the table untouched', async () => {
      const { panel } = await open('short.csv', 'id,name,note\n1,Ann\n2,Bob,x\n');
      expect(await rows(panel)).toEqual([['2', 'Bob', 'x']]);
      await panel.send({ type: 'editCell', rowid: 0, columnIndex: 2, value: 'z' });
      await panel.send({ type: 'showChanges' });
      expect((await viewed()).diff.changes).toEqual([[1, 3, 1, 2]]);
      expect((await revert(0)).message).toBe('A row of this change has 2 values, the table 3 columns: undo, or discard all changes.');
      expect(await rows(panel)).toEqual([['2', 'Bob', 'z']]);
    });

    it('an edit made while a change is being put back: the change not put back', async () => {
      const { panel } = await open('people.csv', CSV);
      await panel.send({ type: 'editCell', rowid: 1, columnIndex: 1, value: 'Robert' });
      await panel.send({ type: 'showChanges' });
      await viewed();
      const view = ownView();
      // Its plan read from the files first: the edit queued before it is applied
      const reverting = view.send({ type: 'revert', change: 0 });
      await panel.send({ type: 'deleteRow', rowid: 0 });
      await reverting;
      expect(view.last('revertFailed').message).toBe('Changed since: compare again first.');
      expect(await rows(panel)).toEqual([['2', 'Robert', 'Bari']]);
    });

    it('a query result shown: brought up to date, rows put back included', async () => {
      const { panel } = await open('people.csv', CSV);
      const table = panel.last('dataPage').data.tableName;
      await panel.send({ type: 'deleteRow', rowid: 0 });
      await panel.send({ type: 'editCell', rowid: 1, columnIndex: 2, value: 'Lecce' });
      await panel.send({ type: 'executeQuery', sql: `SELECT name, city FROM "${table}" ORDER BY name`, mode: 'inline' });
      expect((await panel.fetchPage())!.rows).toEqual([['Bob', 'Lecce']]);
      await panel.send({ type: 'showChanges' });
      expect((await viewed()).diff.changes).toEqual([[1, 3, 1, 2]]);
      await revert(0);
      expect((await panel.fetchPage())!.rows).toEqual([['Ann', 'Rome'], ['Bob', 'Bari']]);
    });

    it('a Parquet file: a cell, a row deleted, a nested value, each put back as it was', async () => {
      const path = join(tmp, 'data.parquet');
      await engine.query(
        `COPY (SELECT i AS id, 'n' || i AS name, {'x': i, 'tags': ['a', 'b']} AS o FROM range(5) r(i)) TO '${sqlPath(path)}' (FORMAT PARQUET)`
      );
      const panel = await openPath(path);
      await panel.send({ type: 'editCell', rowid: 1, columnIndex: 1, value: 'changed' });
      await panel.send({ type: 'editCell', rowid: 2, columnIndex: 2, value: '{"x": 20, "tags": ["z"]}' });
      await panel.send({ type: 'deleteRow', rowid: 4 });
      await panel.send({ type: 'showChanges' });
      const view = ownView();
      await view.send({ type: 'ready' });
      expect(view.last('diff')).toMatchObject({ revertable: true });
      expect(view.last('diff').changes).toHaveLength(2);
      for (let k = 0; k < 2; k++) { await revert(0); }
      expect(view.last('diff').changes).toEqual([]);
      await panel.send({ type: 'save' });
      const { rows: saved } = await engine.query(`SELECT id, name, CAST(o AS VARCHAR) FROM read_parquet('${sqlPath(path)}') ORDER BY id`);
      expect(saved.map(r => r[1])).toEqual(['n0', 'n1', 'n2', 'n3', 'n4']);
      expect(saved[2][2]).toBe("{'x': 2, 'tags': [a, b]}");
    });

    /** The values of a JSON file's root object, as its tree reads them now. */
    async function tree(panel: FakeWebviewPanel): Promise<Record<string, string | undefined>> {
      await panel.send({ type: 'jsonRead', requestId: 77, reads: [{ path: [], from: 0, limit: 50 }] });
      const nodes: any[] = panel.last('jsonRead').results[0].nodes;
      return Object.fromEntries(nodes.map(n => [n.key, n.value ?? `${n.kind}:${n.count}`]));
    }

    it('a JSON file: a value, an item removed, a key added, each put back as the file has it; one undo step each', async () => {
      const text = '{\n  "name": "shop",\n  "port": 8080,\n  "tags": [\n    "a",\n    "b",\n    "c"\n  ],\n  "owner": {\n    "age": 41\n  },\n  "rate": 1.50\n}\n';
      const { panel, path } = await open('shop.json', text);
      await panel.send({ type: 'jsonEdit', requestId: 1, op: 'set', path: ['port'], value: '9090' });
      await panel.send({ type: 'jsonEdit', requestId: 2, op: 'remove', path: ['tags', 1] });
      await panel.send({ type: 'jsonEdit', requestId: 3, op: 'insert', path: ['owner'], key: 'city', value: '"Rome"' });
      await panel.send({ type: 'jsonEdit', requestId: 4, op: 'set', path: ['rate'], value: '2' });
      await panel.send({ type: 'showChanges' });
      const shown = await viewed();
      expect(shown.diff).toMatchObject({ revertable: true });
      expect(shown.diff.changes).toHaveLength(4);

      let diff = await revert(0);
      expect(diff.changes).toHaveLength(3);
      expect(await tree(panel)).toMatchObject({ port: '8080', tags: 'array:2' });
      diff = await revert(0);
      expect(await tree(panel)).toMatchObject({ tags: 'array:3' });
      diff = await revert(0);
      expect(await tree(panel)).toMatchObject({ owner: 'object:1' });
      // The number as the file writes it (1.50)
      diff = await revert(0);
      expect(diff.changes).toEqual([]);
      await panel.send({ type: 'save' });
      expect(readFileSync(path, 'utf8')).toBe(text);

      // Each a step to undo: the last one undone, the rate changed again
      await panel.send({ type: 'undo' });
      expect(await tree(panel)).toMatchObject({ rate: '2', owner: 'object:1' });
    });

    it('a JSON file: a change that would leave the file not JSON alone, refused; nothing changed', async () => {
      const text = '{\n  "a": 1,\n  "b": 2\n}\n';
      const { panel } = await open('ab.json', text);
      await panel.send({ type: 'jsonEdit', requestId: 1, op: 'set', path: ['a'], value: '{\n  "a": 1,\n  "b": 2\n}' });
      await panel.send({ type: 'showChanges' });
      const shown = await viewed();
      expect(shown.now).toBe('{\n  "a": {\n  "a": 1,\n  "b": 2\n},\n  "b": 2\n}\n');
      // The line "a": 1, matched: the value's opening and closing, two changes
      expect(shown.diff.changes).toEqual([[1, 1, 1, 2], [2, 2, 3, 5]]);
      for (const k of [0, 1]) {
        expect((await revert(k)).message).toBe('Put back alone, this change would leave the file not JSON (it goes with another): undo, or discard all changes.');
      }
      expect(await tree(panel)).toMatchObject({ a: 'object:2', b: '2' });
      // Its undo still the change made in the tree
      await panel.send({ type: 'undo' });
      expect(await tree(panel)).toMatchObject({ a: '1', b: '2' });
      expect(panel.last('dirty')).toEqual({ type: 'dirty', dirty: false, comparable: true });
    });
  });
});
