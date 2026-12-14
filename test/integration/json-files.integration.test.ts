/**
 * Integration tests: JSON files (an array of objects, one object per line, or
 * a single object) open in the preview and the workspace, read-only, and can
 * be saved as CSV or Parquet.
 *
 * Real panels (fake webview) + real DuckDB.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { sqlPath } from '../helpers/sqlPath';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { Services } from '../../src/services/Services';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';
import { CsvWorkspacePanel } from '../../src/panels/CsvWorkspacePanel';
import { registerPreviewCommands } from '../../src/commands/previewCommand';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const extUri = vscode.Uri.file('/fake-extension');
const BOM = '﻿';

describe('JSON files', () => {
  let engine: DuckDbEngine;
  let services: Services;
  let created: FakeWebviewPanel[];
  let tmp: string;

  beforeEach(() => {
    engine = createRealEngine();
    services = { engine, queryHistory: new QueryHistoryService(fakeMemento()) };
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-json-'));
  });

  afterEach(async () => {
    for (const p of created) { p.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  const write = (name: string, content: string) => {
    const path = join(tmp, name);
    writeFileSync(path, content);
    return path;
  };

  async function preview(name: string, content: string): Promise<FakeWebviewPanel> {
    CsvPreviewPanel.createOrShow(extUri, services, vscode.Uri.file(write(name, content)) as any, undefined);
    const panel = created[created.length - 1];
    await panel.send({ type: 'ready' });
    return panel;
  }

  const page = (panel: FakeWebviewPanel) => {
    expect(panel.last('error')).toBeUndefined();
    return panel.last('dataPage').data;
  };

  it('an array of objects: a column per key, a row per object, nested values kept', async () => {
    const data = page(await preview('orders.json', JSON.stringify([
      { id: 1, name: 'Ann', address: { city: 'Rome' } },
      { id: 2, name: 'Bob', address: { city: 'Bari' }, tags: ['a', 'b'] },
    ], null, 2)));
    expect(data.headers).toEqual(['id', 'name', 'address', 'tags']);
    expect(data.rows.map((r: string[]) => r.slice(0, 2))).toEqual([['1', 'Ann'], ['2', 'Bob']]);
    expect(data.nested[2].map((v: string) => JSON.parse(v))).toEqual([{ city: 'Rome' }, { city: 'Bari' }]);
    expect(data.totalRows).toBe(2);
    expect(data.delimiter).toBe('JSON');
  });

  it.each(['log.ndjson', 'log.jsonl', 'log.json', 'LOG.JSONL'])('one object per line (%s), in file order', async (name) => {
    const data = page(await preview(name, Array.from({ length: 5000 }, (_, i) => JSON.stringify({ n: 4999 - i })).join('\n')));
    expect(data.totalRows).toBe(5000);
    expect(data.rows.slice(0, 3)).toEqual([['4999'], ['4998'], ['4997']]);
  });

  it('a key holding values of several kinds: as written, searched and saved', async () => {
    const panel = await preview('mixed.json', '[{"v": {"a": 1}}, {"v": 5}, {"v": "text"}]');
    expect(page(panel).rows).toEqual([['{"a":1}'], ['5'], ['"text"']]);
    await panel.send({ type: 'search', term: 'TEX' });
    expect(page(panel).rows).toEqual([['"text"']]);
  });

  it('a single object: one row', async () => {
    const data = page(await preview('config.json', '{"name": "x", "items": [{"a": 1}, {"a": 2}]}'));
    expect(data.headers).toEqual(['name', 'items']);
    expect(data.totalRows).toBe(1);
  });

  it('starting with a byte order mark: read the same', async () => {
    expect(page(await preview('bom.json', `${BOM}[{"a": 1}, {"a": 2}]`)).rows).toEqual([['1'], ['2']]);
    expect(page(await preview('bom.ndjson', `${BOM}{"a": 1}\n{"a": 2}`)).rows).toEqual([['1'], ['2']]);
  });

  // DuckDB decides the columns on the first 20,480 objects: later ones that differ made it fail
  it('a value of another type, or a new key, far down the file', async () => {
    const lines = Array.from({ length: 25_000 }, (_, i) => JSON.stringify(i < 24_000 ? { id: i } : { id: `x${i}`, late: i }));
    const data = page(await preview('late.ndjson', lines.join('\n')));
    expect(data.headers).toEqual(['id', 'late']);
    expect(data.totalRows).toBe(25_000);
  });

  // DuckDB reads objects of 16 MB at most by default
  it('a very large object', async () => {
    const data = page(await preview('large.json', JSON.stringify([{ id: 7, text: 'x'.repeat(40_000_000) }])));
    expect(data.headers).toEqual(['id', 'text']);
    expect(data.rows[0][0]).toBe('7');
  });

  it('not valid JSON: says where, naming the file', async () => {
    const panel = await preview('broken (1).json', '{"id": 1}\n{"id": \n{"id": 3}\n');
    expect(panel.last('error').message).toMatch(/^"broken \(1\)\.json" can't be read as JSON: .*line 3/i);
    expect(panel.last('error').message).not.toMatch(/SELECT|duckcsv-/);
  });

  it('read-only: no Save button, edits and Save refused, the file untouched', async () => {
    const panel = await preview('ro.json', '[{"a": 1}]');
    expect(panel.webview.html).toContain('data-readonly="true"');
    expect(panel.webview.html).not.toContain('id="saveBtn"');
    expect(panel.webview.html).toContain('id="saveAsBtn"');
    for (const message of [
      { type: 'editCell', rowid: 0, columnIndex: 0, value: '2' }, { type: 'addRow' },
      { type: 'addRowAt', rowid: 0, position: 'above' }, { type: 'deleteRow', rowid: 0 },
      { type: 'deleteRows', rowids: [0] }, { type: 'save' },
    ]) {
      panel.messages.length = 0;
      await panel.send(message);
      expect(panel.last('error').message).toMatch(/read-only.*Save As/);
    }
    expect(readFileSync(join(tmp, 'ro.json'), 'utf8')).toBe('[{"a": 1}]');
    expect((await engine.query('SELECT * EXCLUDE (__duckcsv_row_id, __duckcsv_row_pos) FROM ro')).rows).toEqual([['1']]);
  });

  it("a CSV's preview is still editable", async () => {
    const panel = await preview('rw.csv', 'a\n1\n');
    expect(panel.webview.html).toContain('id="saveBtn"');
    expect(panel.webview.html).not.toContain('data-readonly');
  });

  it('queries: the result can be read, not edited', async () => {
    const panel = await preview('q.json', '[{"a": 1}, {"a": 2}]');
    await panel.send({ type: 'executeQuery', sql: 'SELECT a FROM q WHERE a > 1', mode: 'inline' });
    const data = page(panel);
    expect(data.rows).toEqual([['2']]);
    expect(data.editableColumns).toEqual([false]);
  });

  describe('Save As', () => {
    const saveAs = async (panel: FakeWebviewPanel, format: 'csv' | 'parquet', name: string) => {
      const path = join(tmp, name);
      const pick = vi.spyOn(vscode.window as any, 'showQuickPick').mockResolvedValueOnce({ detail: format });
      if (format === 'parquet') { pick.mockResolvedValueOnce({ codec: 'ZSTD' }); }
      vi.spyOn(vscode.window as any, 'showSaveDialog').mockResolvedValue(vscode.Uri.file(path));
      await panel.send({ type: 'saveAs' });
      return path;
    };
    const content = '[{"id": 1, "name": "Ann", "o": {"x": [1, 2]}}, {"id": 2, "name": null, "o": null}]';

    it('CSV', async () => {
      const path = await saveAs(await preview('s.json', content), 'csv', 's.csv');
      expect(readFileSync(path, 'utf8')).toBe(`id,name,o\n1,Ann,"{'x': [1, 2]}"\n2,,\n`);
    });

    it('Parquet, with the nested types', async () => {
      const path = await saveAs(await preview('s.json', content), 'parquet', 's.parquet');
      const types = await engine.query(`SELECT column_name, column_type FROM (DESCRIBE FROM read_parquet('${sqlPath(path)}'))`);
      expect(types.rows).toEqual([['id', 'BIGINT'], ['name', 'VARCHAR'], ['o', 'STRUCT(x BIGINT[])']]);
    });

    it('never over the JSON file itself', async () => {
      const panel = await preview('s.json', content);
      await saveAs(panel, 'csv', 's.json');
      expect(panel.last('error').message).toMatch(/read-only/);
      expect(readFileSync(join(tmp, 's.json'), 'utf8')).toBe(content);
    });
  });

  it('file info: format, rows and columns', async () => {
    const panel = await preview('i.ndjson', '{"a": 1}\n{"a": 2}');
    await panel.send({ type: 'fileInfo' });
    const { sections } = panel.last('fileInfo').data;
    expect(sections[0].rows).toEqual([['Format', 'JSON'], ['Rows', '2'], ['Columns', '1']]);
    expect(sections[1].rows).toEqual([['a', 'BIGINT']]);
  });

  it('changed on disk: read again', async () => {
    const panel = await preview('c.json', '[{"a": 1}]');
    const path = write('c.json', '[{"b": 5}]');
    utimesSync(path, new Date(), new Date(Date.now() + 5000));
    await panel.setVisible(true);
    expect(page(panel)).toMatchObject({ headers: ['b'], rows: [['5']] });
  });

  it('the workspace joins a JSON file and a CSV', async () => {
    CsvWorkspacePanel.createOrShow(extUri, services, vscode.Uri.file(write('people.json', '[{"id": 1, "name": "Ann"}]')) as any);
    const panel = created[created.length - 1];
    await panel.send({ type: 'ready' });
    await panel.send({ type: 'addTable', filePath: write('sales.csv', 'id,amount\n1,10\n') });
    await panel.send({ type: 'executeQuery', sql: 'SELECT name, amount FROM people JOIN sales USING (id)', mode: 'inline' });
    expect(page(panel).rows).toEqual([['Ann', '10']]);
  });

  describe('opened from VS Code', () => {
    it('the command opens them, and the file dialogs offer them', async () => {
      const commands = new Map<string, (uri?: unknown) => Promise<void>>();
      vi.spyOn(vscode.commands as any, 'registerCommand').mockImplementation((name: any, run: any) => { commands.set(name, run); return { dispose: () => {} }; });
      registerPreviewCommands({ subscriptions: [], extensionUri: extUri } as any, services);
      await commands.get('duckcsv.preview')!(vscode.Uri.file(write('x.jsonl', '{"a": 1}')));
      await created[0].send({ type: 'ready' });
      expect(page(created[0]).rows).toEqual([['1']]);

      const dialog = vi.spyOn(vscode.window as any, 'showOpenDialog').mockResolvedValue(undefined);
      (vscode.window as any).activeTextEditor = undefined;
      await commands.get('duckcsv.preview')!();
      expect((dialog.mock.calls[0][0] as any).filters['Data Files']).toEqual(expect.arrayContaining(['json', 'ndjson', 'jsonl']));
    });

    it('the menus and the title bar offer DuckCSV; the files still open as text', () => {
      const { contributes } = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf8'));
      const when = (menu: string) => contributes.menus[menu].find((m: any) => m.command === 'duckcsv.preview').when as string;
      for (const menu of ['explorer/context', 'editor/title', 'editor/title/context', 'editor/context']) {
        for (const ext of ['.json', '.ndjson', '.jsonl']) { expect(when(menu)).toMatch(new RegExp(`resourceExtname == \\${ext}( |\\)|$)`)); }
      }
      expect(JSON.stringify(contributes.customEditors)).not.toContain('json');
    });
  });
});
