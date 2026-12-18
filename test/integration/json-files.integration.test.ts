/**
 * Integration tests: JSON files (an array of objects, one object per line, or
 * a single object) open in the preview and the workspace, read-only, and can
 * be saved as CSV or Parquet.
 *
 * Real panels (fake webview) + real DuckDB.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { sqlPath } from '../helpers/sqlPath';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { searchedText } from '../../src/panels/JsonPreview';
import { namedPaths } from '../../src/json/JsonDocument';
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

  /**
   * A JSON file opened (in the tree), then its list shown as the table, as
   * the Table button does — unless `tree`: left in the tree.
   */
  async function preview(name: string, content: string, { tree = false } = {}): Promise<FakeWebviewPanel> {
    CsvPreviewPanel.createOrShow(extUri, services, vscode.Uri.file(write(name, content)) as any, undefined);
    const panel = created[created.length - 1];
    await panel.send({ type: 'ready' });
    const opened = panel.last('jsonView');
    if (!tree && opened?.tableLater) { await panel.send({ type: 'jsonShowTable', path: opened.table }); }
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

  it('opens in the tree, a list\'s table read only when asked for (the Table button)', async () => {
    const panel = await preview('orders.json', '[{"id": 1}, {"id": 2}]', { tree: true });
    expect(panel.last('jsonView')).toMatchObject({ view: 'tree', table: [], tableLater: true });
    // Nothing read into DuckDB yet
    expect(panel.last('dataPage')).toBeUndefined();
    expect(created[created.length - 1].title).toBe('orders.json');
    await panel.send({ type: 'jsonShowTable', path: [] });
    expect(page(panel)).toMatchObject({ headers: ['id'], rows: [['1'], ['2']] });
    expect(panel.last('jsonView')).toMatchObject({ view: 'table', table: [] });
    expect(panel.last('jsonView').tableLater).toBeUndefined();
  });

  it('a single object: opens as a tree; its list as the table on request', async () => {
    const panel = await preview('config.json', '{"name": "x", "items": [{"a": 1}, {"a": 2}], "port": 80, "tags": ["t"]}');
    expect(panel.last('error')).toBeUndefined();
    expect(panel.last('dataPage')).toBeUndefined();
    expect(panel.last('jsonView')).toMatchObject({ view: 'tree', table: null, fileName: 'config.json', root: { kind: 'object', count: 4 } });
    await panel.send({ type: 'jsonShowTable', path: ['items'] });
    expect(page(panel)).toMatchObject({ headers: ['a'], rows: [['1'], ['2']] });
    expect(panel.last('jsonView')).toMatchObject({ view: 'table', table: ['items'] });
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
    expect(panel.last('error').message).toBe('"broken (1).json" can\'t be read as JSON: the object at line 2, column 1 is not closed.');
    expect(panel.last('error').message).not.toMatch(/SELECT|duckcsv-/);
  });

  describe('changed from the table', () => {
    const list = '[\n  {"id": 1, "name": "Ann", "city": "Rome"},\n  {"id": 2, "name": "Bob"}\n]\n';
    const saved = async (panel: FakeWebviewPanel, name: string) => {
      await panel.send({ type: 'save' });
      return readFileSync(join(tmp, name), 'utf8');
    };

    it('a cell changes that key of that item, and only it; a key the item lacks is added', async () => {
      const panel = await preview('people.json', list);
      expect(panel.webview.html).not.toContain('data-readonly');
      expect(panel.webview.html).toContain('id="saveBtn"');
      await panel.send({ type: 'editCell', rowid: 1, columnIndex: 1, value: 'Robert "Bob"' });
      expect(panel.last('cellEditConfirm').data).toMatchObject({ rowid: 1, columnIndex: 1, value: 'Robert "Bob"' });
      expect(panel.last('jsonEdited')).toMatchObject({ refresh: [1], select: [1, 'name'], tableKept: true });
      await panel.send({ type: 'editCell', rowid: 0, columnIndex: 0, value: '10' });
      await panel.send({ type: 'editCell', rowid: 1, columnIndex: 2, value: 'Bari' });
      expect(created[created.length - 1].title).toBe('● people.json');
      expect(await saved(panel, 'people.json')).toBe(
        '[\n  {"id": 10, "name": "Ann", "city": "Rome"},\n  {"id": 2, "name": "Robert \\"Bob\\"", "city": "Bari"}\n]\n'
      );
    });

    it('a nested value changed from the inspector (its whole value sent): only what changed in it changes in the file', async () => {
      const nested = '[\n  {\n    "id": 1,\n    "client": {\n      "name": "Ann",\n      "tags": ["a", "b"],\n      "score": 1.50\n    }\n  }\n]\n';
      const panel = await preview('nested.json', nested);
      expect(page(panel).headers).toEqual(['id', 'client']);
      await panel.send({ type: 'editCell', rowid: 0, columnIndex: 1, value: '{"name":"Anna","tags":["a","b","c"],"score":1.5}' });
      expect(panel.last('error')).toBeUndefined();
      // A key its column hasn't got: refused, not dropped
      await panel.send({ type: 'editCell', rowid: 0, columnIndex: 1, value: '{"name":"Anna","tags":["a"],"score":1.5,"vip":true}' });
      expect(panel.last('error').message).toMatch(/^Column "client" has no key "vip" \(its type is STRUCT\(.*\)\): it would be lost\. To add it, add it in the tree\.$/);
      expect(await saved(panel, 'nested.json')).toBe(nested.replace('"Ann"', '"Anna"').replace('["a", "b"]', '["a", "b", "c"]'));
    });

    it('a nested value inspected as the file has it (no key its item hasn\'t got); a key removed (null) is gone from the file', async () => {
      const text = '[\n  {"id": 1, "o": {"a": 1, "b": null}},\n  {"id": 2, "o": {"a": 2}}\n]\n';
      const panel = await preview('keys.json', text);
      expect(page(panel).nestedOnDemand).toBe(true);
      // The grid: each object as the file has it, not with every key of its column (null where none)
      expect(page(panel).rows.map((row: string[]) => row[1])).toEqual(['{"a": 1, "b": null}', '{"a": 2}']);
      expect(page(panel).nested[1]).toEqual(['{"a": 1, "b": null}', '{"a": 2}']);
      await panel.send({ type: 'cellValue', rowid: 1, columnIndex: 1 });
      // Not DuckDB's {"a":2,"b":null}
      expect(panel.last('cellValue').data).toEqual({ rowid: 1, columnIndex: 1, text: '{"a": 2}', json: '{"a": 2}' });
      await panel.send({ type: 'editCell', rowid: 0, columnIndex: 1, value: '{"a":1}' });
      await panel.send({ type: 'editCell', rowid: 1, columnIndex: 1, value: '{"a":3}' });
      expect(panel.last('error')).toBeUndefined();
      // As the file now has them (only what changed changed)
      expect((await panel.fetchPage(0, 10))!.rows.map(row => row[1])).toEqual(['{"a": 1}', '{"a": 3}']);
      expect(await saved(panel, 'keys.json')).toBe('[\n  {"id": 1, "o": {"a": 1}},\n  {"id": 2, "o": {"a": 3}}\n]\n');
      // Undone: as it was, in the grid and in the file
      await panel.send({ type: 'undo' });
      expect((await panel.fetchPage(0, 10))!.rows.map(row => row[1])).toEqual(['{"a": 1}', '{"a": 2}']);
      expect(await saved(panel, 'keys.json')).toBe('[\n  {"id": 1, "o": {"a": 1}},\n  {"id": 2, "o": {"a": 2}}\n]\n');
    });

    it('text in a column of numbers: a string in the file; its numbers stay numbers', async () => {
      const panel = await preview('people.json', list);
      await panel.send({ type: 'editCell', rowid: 0, columnIndex: 0, value: 'A-1' });
      expect(panel.last('cellEditConfirm').data.columnTypes[0]).toBe('VARCHAR');
      await panel.send({ type: 'editCell', rowid: 1, columnIndex: 0, value: '7' });
      expect(await saved(panel, 'people.json')).toBe(list.replace('"id": 1', '"id": "A-1"').replace('"id": 2', '"id": 7'));
    });

    it('a value its column refuses changes nothing', async () => {
      const panel = await preview('nested.json', '[{"o": {"x": 1}}]');
      await panel.send({ type: 'editCell', rowid: 0, columnIndex: 0, value: '{not json' });
      expect(panel.last('cellEditRejected')).toBeDefined();
      expect(created[created.length - 1].title).toBe('nested.json');
      await panel.send({ type: 'editCell', rowid: 0, columnIndex: 0, value: '{"x": 2}' });
      // Written as the file writes it, not compacted
      expect(await saved(panel, 'nested.json')).toBe('[{"o": {"x": 2}}]');
    });

    it('rows added and deleted: items added and removed at their places', async () => {
      const panel = await preview('people.json', list);
      await panel.send({ type: 'addRowAt', rowid: 0, position: 'below' });
      await panel.send({ type: 'addRow' });
      expect(panel.last('rowMutation').data.totalRows).toBe(4);
      await panel.send({ type: 'deleteRows', rowids: [0] });
      expect(await saved(panel, 'people.json')).toBe('[\n  {},\n  {"id": 2, "name": "Bob"},\n  {}\n]\n');
    });

    it("undo and redo change the table and the file back together", async () => {
      const panel = await preview('people.json', list);
      await panel.send({ type: 'editCell', rowid: 0, columnIndex: 1, value: 'Anna' });
      await panel.send({ type: 'deleteRows', rowids: [1] });
      await panel.send({ type: 'undo' });
      expect(panel.last('rowMutation').data.totalRows).toBe(2);
      await panel.send({ type: 'undo' });
      expect(panel.last('cellEditConfirm').data).toMatchObject({ rowid: 0, columnIndex: 1, value: 'Ann' });
      expect(created[created.length - 1].title).toBe('people.json');
      await panel.send({ type: 'redo' });
      expect(await saved(panel, 'people.json')).toBe(list.replace('"Ann"', '"Anna"'));
    });

    it("an NDJSON file's lines are its rows", async () => {
      const panel = await preview('log.ndjson', '{"a":1}\n{"a":2}\n');
      await panel.send({ type: 'editCell', rowid: 1, columnIndex: 0, value: '20' });
      await panel.send({ type: 'addRow' });
      expect(await saved(panel, 'log.ndjson')).toBe('{"a":1}\n{"a":20}\n{}\n');
    });

    it("a list's items: the table of an API's response changes its list", async () => {
      const panel = await preview('api.json', '{"status": "ok", "results": [{"id": 1}, {"id": 2}]}');
      await panel.send({ type: 'jsonShowTable', path: ['results'] });
      await panel.send({ type: 'editCell', rowid: 1, columnIndex: 0, value: '5' });
      expect(await saved(panel, 'api.json')).toBe('{"status": "ok", "results": [{"id": 1}, {"id": 5}]}');
    });

    it('nested columns opened up: filtered, changed in their place in the file, found in the tree', async () => {
      const nested = '[\n  {"id": 1, "who": {"name": "Ann", "address": {"city": "Rome"}}},\n  {"id": 2, "who": null},\n  {"id": 3}\n]';
      const panel = await preview('nested.json', nested);
      await panel.send({ type: 'jsonShowTable', path: [], flat: true });
      expect(panel.last('jsonView')).toMatchObject({ table: [], flat: true });
      expect(page(panel)).toMatchObject({ headers: ['id', 'who.name', 'who.address.city', 'who'], rows: [['1', 'Ann', 'Rome', ''], ['2', '', '', ''], ['3', '', '', '']] });
      await panel.send({ type: 'editCell', rowid: 0, columnIndex: 2, value: 'Milan' });
      await panel.send({ type: 'editCell', rowid: 1, columnIndex: 1, value: 'Bob' });
      await panel.send({ type: 'editCell', rowid: 2, columnIndex: 2, value: 'Bari' });
      await panel.send({ type: 'jsonShowRow', rowid: 0, columnIndex: 2 });
      expect(panel.last('jsonRevealPath').path).toEqual([0, 'who', 'address', 'city']);
      expect(JSON.parse(await saved(panel, 'nested.json'))).toEqual([
        { id: 1, who: { name: 'Ann', address: { city: 'Milan' } } },
        { id: 2, who: { name: 'Bob' } },
        { id: 3, who: { address: { city: 'Bari' } } },
      ]);
      // Another list keeps them opened up; collapsed again on request
      await panel.send({ type: 'jsonShowTable', path: [], flat: false });
      expect(page(panel).headers).toEqual(['id', 'who']);
    });

    it("read-only: the lists of every item put together, and a query's result", async () => {
      const panel = await preview('orders.json', '[{"id": 1, "lines": [{"q": 1}]}, {"id": 2, "lines": [{"q": 2}]}]');
      await panel.send({ type: 'executeQuery', sql: 'SELECT * FROM orders', mode: 'inline' });
      await panel.send({ type: 'editCell', rowid: 0, columnIndex: 0, value: '9' });
      expect(panel.last('error').message).toMatch(/query's result is read-only/);
      await panel.send({ type: 'clearQuery' });
      await panel.send({ type: 'jsonShowTable', path: ['*', 'lines'] });
      await panel.send({ type: 'editCell', rowid: 0, columnIndex: 1, value: '9' });
      expect(panel.last('error').message).toBe('The table of orders.json[*].lines puts together the lists of every item: it is read-only. Change them in the tree, or show one of them as a table.');
      await panel.send({ type: 'deleteRows', rowids: [0] });
      expect(panel.last('error').message).toMatch(/puts together the lists of every item/);
      expect(created[created.length - 1].title).toBe('orders.json');
    });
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
      // An object as the file has it, not as DuckDB writes it: a CSV column of JSON when opened again
      expect(readFileSync(path, 'utf8')).toBe(`id,name,o\n1,Ann,"{""x"": [1, 2]}"\n2,,\n`);
    });

    it('Parquet, with the nested types', async () => {
      const path = await saveAs(await preview('s.json', content), 'parquet', 's.parquet');
      const types = await engine.query(`SELECT column_name, column_type FROM (DESCRIBE FROM read_parquet('${sqlPath(path)}'))`);
      expect(types.rows).toEqual([['id', 'BIGINT'], ['name', 'VARCHAR'], ['o', 'STRUCT(x BIGINT[])']]);
    });

    it('JSON: the whole file with its changes, as a copy; the tab stays on the file, its changes to save', async () => {
      const panel = await preview('s.json', content);
      await panel.send({ type: 'jsonEdit', requestId: 1, op: 'set', path: [0, 'name'], value: '"Anna"' });
      const pick = vi.spyOn(vscode.window as any, 'showQuickPick').mockResolvedValueOnce({ detail: 'json' });
      vi.spyOn(vscode.window as any, 'showSaveDialog').mockResolvedValue(vscode.Uri.file(join(tmp, 'copy.json')));
      await panel.send({ type: 'saveAs' });
      expect((pick.mock.calls[0][0] as any[]).map(i => i.detail)).toEqual(['json', 'csv', 'parquet']);
      expect(readFileSync(join(tmp, 'copy.json'), 'utf8')).toBe(content.replace('"Ann"', '"Anna"'));
      expect(readFileSync(join(tmp, 's.json'), 'utf8')).toBe(content);
      expect(panel.last('savedCopy')).toEqual({ type: 'savedCopy', fileName: 'copy.json' });
      expect(created[created.length - 1].title).toBe('● s.json');
    });

    it('JSON over the file itself: saved', async () => {
      const panel = await preview('s.json', content);
      await panel.send({ type: 'jsonEdit', requestId: 1, op: 'set', path: [1, 'id'], value: '20' });
      vi.spyOn(vscode.window as any, 'showQuickPick').mockResolvedValueOnce({ detail: 'json' });
      vi.spyOn(vscode.window as any, 'showSaveDialog').mockResolvedValue(vscode.Uri.file(join(tmp, 's.json')));
      await panel.send({ type: 'saveAs' });
      expect(readFileSync(join(tmp, 's.json'), 'utf8')).toBe(content.replace('"id": 2', '"id": 20'));
      expect(created[created.length - 1].title).toBe('s.json');
    });

    it('the table as CSV with no table shown: said', async () => {
      const panel = await preview('config.json', '{"a": 1}');
      await saveAs(panel, 'csv', 'config.csv');
      expect(panel.last('saveFailed').message).toMatch(/No list of the file is shown as the table/);
    });

    it('never over the JSON file itself', async () => {
      const panel = await preview('s.json', content);
      await saveAs(panel, 'csv', 's.json');
      expect(panel.last('error').message).toBe('Save As writes the table as a CSV or Parquet file, not over s.json: use Save to save the JSON file.');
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

  describe('the tree, and its lists as tables', () => {
    const orders = [
      { id: 1, customer: { name: 'Ann', city: 'Forlì' }, lines: [{ product: 'Cup', qty: 2 }, { product: 'Bag', qty: 1 }] },
      { id: 2, customer: { name: 'Bob', city: 'Bari' }, lines: [] },
      { id: 3, customer: { name: 'Sara', city: 'Milano' }, lines: [{ product: 'Pen', qty: 5 }] },
    ];
    const api = JSON.stringify({ status: 'ok', total: 3, results: orders }, null, 2);

    it("an API's response: its list is the table, the other keys in the tree", async () => {
      const panel = await preview('api.json', api);
      expect(panel.last('jsonView')).toMatchObject({ view: 'table', table: ['results'] });
      expect(page(panel)).toMatchObject({ headers: ['id', 'customer', 'lines'], totalRows: 3 });
      await panel.send({ type: 'executeQuery', sql: 'SELECT id FROM results WHERE customer.city = \'Bari\'', mode: 'inline' });
      expect(page(panel).rows).toEqual([['2']]);

      await panel.send({ type: 'jsonChildren', requestId: 7, path: [], from: 0, limit: 10 });
      expect(panel.last('jsonChildren')).toMatchObject({ requestId: 7, count: 3, nodes: [
        { key: 'status', kind: 'string', value: 'ok' }, { key: 'total', kind: 'number', value: '3' }, { key: 'results', kind: 'array', count: 3 },
      ] });
    });

    it("a list's lists in every item: one table, each row with its item's index", async () => {
      const panel = await preview('orders.json', JSON.stringify(orders));
      await panel.send({ type: 'jsonShowTable', path: ['*', 'lines'] });
      expect(page(panel)).toMatchObject({ headers: ['parent_index', 'parent_id', 'product', 'qty'], rows: [['0', '1', 'Cup', '2'], ['0', '1', 'Bag', '1'], ['2', '3', 'Pen', '5']] });
      await panel.send({ type: 'executeQuery', sql: 'SELECT sum(qty) FROM lines', mode: 'inline' });
      expect(page(panel).rows).toEqual([['8']]);

      // Saved as a CSV of its own
      const path = join(tmp, 'lines.csv');
      vi.spyOn(vscode.window as any, 'showQuickPick').mockResolvedValueOnce({ detail: 'csv' });
      vi.spyOn(vscode.window as any, 'showSaveDialog').mockResolvedValue(vscode.Uri.file(path));
      await panel.send({ type: 'clearQuery' });
      await panel.send({ type: 'saveAs' });
      expect(readFileSync(path, 'utf8')).toBe('parent_index,parent_id,product,qty\n0,1,Cup,2\n0,1,Bag,1\n2,3,Pen,5\n');
    });

    it("a list inside the file: the SQL hint names its path, not the file", async () => {
      const panel = await preview('orders.json', JSON.stringify(orders));
      expect(page(panel).sourceName).toBeUndefined();
      await panel.send({ type: 'jsonShowTable', path: ['*', 'lines'] });
      expect(page(panel)).toMatchObject({ sourceName: 'orders.json[*].lines', tableName: 'lines' });
    });

    it('a list shown as the table: the lists it is in, to go back to one of them', async () => {
      const panel = await preview('api.json', api);
      await panel.send({ type: 'jsonShowTable', path: ['results', 0, 'lines'] });
      expect(panel.last('jsonView')).toMatchObject({ table: ['results', 0, 'lines'], tableLists: [['results']] });
      await panel.send({ type: 'jsonShowTable', path: ['results', '*', 'lines'] });
      expect(panel.last('jsonView')).toMatchObject({ tableLists: [['results']] });
      await panel.send({ type: 'jsonShowTable', path: ['results'] });
      expect(panel.last('jsonView')).toMatchObject({ table: ['results'], tableLists: [] });
      expect(page(panel).totalRows).toBe(3);

      const list = await preview('orders.json', JSON.stringify(orders));
      await list.send({ type: 'jsonShowTable', path: ['*', 'lines'] });
      expect(list.last('jsonView')).toMatchObject({ tableLists: [[]] });
    });

    it('a row or a cell of the table, found in the tree', async () => {
      const panel = await preview('orders.json', JSON.stringify(orders));
      await panel.send({ type: 'jsonShowRow', rowid: 1, columnIndex: 1 });
      expect(panel.last('jsonRevealPath')).toEqual({ type: 'jsonRevealPath', path: [1, 'customer'] });
      await panel.send({ type: 'jsonShowRow', rowid: 2 });
      expect(panel.last('jsonRevealPath').path).toEqual([2]);
      // The lists of every item: through the index of its item
      await panel.send({ type: 'jsonShowTable', path: ['*', 'lines'] });
      await panel.send({ type: 'jsonShowRow', rowid: 2, columnIndex: 3 });
      expect(panel.last('jsonRevealPath').path).toEqual([2, 'lines', 0, 'qty']);
      await panel.send({ type: 'jsonShowRow', rowid: 2, columnIndex: 1 });
      expect(panel.last('jsonRevealPath').path).toEqual([2, 'lines', 0]);
      await panel.send({ type: 'jsonShowRow', rowid: 1, columnIndex: 0 });
      expect(panel.last('jsonRevealPath').path).toEqual([0, 'lines', 1]);
      await panel.send({ type: 'executeQuery', sql: 'SELECT * FROM lines', mode: 'inline' });
      await panel.send({ type: 'jsonShowRow', rowid: 0 });
      expect(panel.last('jsonFailed').message).toMatch(/query's result is not in the file/);
    });

    it('a list through several [*]: every one of them, found in the tree again', async () => {
      const nested = [{ id: 1, lines: [{ tags: [{ t: 'a' }, { t: 'b' }] }, { tags: [] }] }, { id: 2, lines: [{ tags: [{ t: 'c' }] }] }];
      const panel = await preview('nested.json', JSON.stringify(nested));
      await panel.send({ type: 'jsonShowTable', path: ['*', 'lines', '*', 'tags'] });
      expect(page(panel)).toMatchObject({ headers: ['parent_index', 'parent_index_2', 'parent_id', 't'], rows: [['0', '0', '1', 'a'], ['0', '0', '1', 'b'], ['1', '0', '2', 'c']] });
      await panel.send({ type: 'jsonShowRow', rowid: 2, columnIndex: 3 });
      expect(panel.last('jsonRevealPath').path).toEqual([1, 'lines', 0, 'tags', 0, 't']);
      await panel.send({ type: 'jsonShowRow', rowid: 1, columnIndex: 1 });
      expect(panel.last('jsonRevealPath').path).toEqual([0, 'lines', 0, 'tags', 1]);
    });

    it("the file's lists, to choose the table from", async () => {
      const panel = await preview('api.json', api);
      await panel.send({ type: 'jsonLists', requestId: 4 });
      expect(panel.last('jsonLists')).toEqual({ type: 'jsonLists', requestId: 4, lists: [
        { path: ['results'], count: 3, itemKind: 'object' },
        { path: ['results', '*', 'lines'], itemKind: 'object' },
      ] });
    });

    it('an empty list, or what is not a list: said, the tree kept', async () => {
      const panel = await preview('orders.json', JSON.stringify(orders));
      await panel.send({ type: 'jsonShowTable', path: [1, 'lines'] });
      expect(panel.last('jsonFailed').message).toBe('The list is empty: there is no table to show.');
      expect(panel.last('jsonView')).toMatchObject({ view: 'tree' });
      await panel.send({ type: 'jsonShowTable', path: [0, 'customer'] });
      expect(panel.last('jsonFailed').message).toBe('orders.json[0].customer is not a list.');
    });

    it('search, a path opened, a value copied', async () => {
      const panel = await preview('api.json', api);
      await panel.send({ type: 'jsonSearch', requestId: 3, query: 'milano' });
      expect(panel.last('jsonSearchResult')).toEqual({ type: 'jsonSearchResult', requestId: 3, more: false, matches: [
        { path: ['results', 2, 'customer', 'city'], text: 'Milano', inKey: false },
      ] });
      await panel.send({ type: 'jsonReveal', requestId: 4, path: ['results', 2, 'customer', 'city'] });
      const { levels } = panel.last('jsonRevealed');
      expect(levels.map((l: any) => [l.from, l.count, l.nodes.length])).toEqual([[0, 3, 3], [0, 3, 3], [0, 3, 3], [0, 2, 2]]);

      const copied = vi.spyOn(vscode.env.clipboard, 'writeText');
      await panel.send({ type: 'jsonCopyValue', path: ['results', 0, 'customer'] });
      expect(JSON.parse(copied.mock.calls[0][0] as string)).toEqual(orders[0].customer);
      await panel.send({ type: 'jsonChildren', requestId: 5, path: ['nope'], from: 0, limit: 5 });
      expect(panel.last('jsonFailed')).toEqual({ type: 'jsonFailed', requestId: 5, message: 'api.json.nope is not in the file.' });
    });

    it('changed on disk: the tree read again, the same list shown again', async () => {
      const panel = await preview('orders.json', JSON.stringify(orders));
      await panel.send({ type: 'jsonShowTable', path: ['*', 'lines'] });
      const path = write('orders.json', JSON.stringify([...orders, { id: 4, lines: [{ product: 'Hat', qty: 1 }] }]));
      utimesSync(path, new Date(), new Date(Date.now() + 5000));
      await panel.setVisible(true);
      expect(panel.last('jsonView')).toMatchObject({ table: ['*', 'lines'], reset: true, root: { count: 4 } });
      expect(page(panel).rows).toEqual([['0', '1', 'Cup', '2'], ['0', '1', 'Bag', '1'], ['2', '3', 'Pen', '5'], ['3', '4', 'Hat', '1']]);
    });

    it('the lists written for tables are removed with the preview', async () => {
      const panel = await preview('orders.json', JSON.stringify(orders));
      const before = new Set(readdirSync(tmpdir()));
      await panel.send({ type: 'jsonShowTable', path: ['*', 'lines'] });
      const made = readdirSync(tmpdir()).filter(d => d.startsWith('duckcsv-json-') && !before.has(d));
      expect(made).toHaveLength(1);
      expect(readdirSync(join(tmpdir(), made[0]))).toEqual(['lines.json']);
      panel.dispose();
      await vi.waitFor(() => expect(readdirSync(tmpdir())).not.toContain(made[0]));
    });
  });

  describe('changed from the tree', () => {
    const pretty = '{\n  "name": "shop",\n  "port": 8080,\n  "items": [\n    {"id": 1, "qty": 2},\n    {"id": 2, "qty": 5}\n  ]\n}\n';
    let next = 100;
    const edit = (panel: FakeWebviewPanel, change: Record<string, unknown>) => panel.send({ type: 'jsonEdit', requestId: ++next, ...change });

    it('only the bytes changed differ; the title says there is something to save until it is saved', async () => {
      const panel = await preview('shop.json', pretty);
      const tab = created[created.length - 1];
      await edit(panel, { op: 'set', path: ['port'], value: '9090' });
      expect(panel.last('jsonEdited')).toMatchObject({ requestId: next, refresh: [], reset: false, drop: 'port', select: ['port'] });
      expect(tab.title).toBe('● shop.json');
      await edit(panel, { op: 'rename', path: ['name'], key: 'title' });
      await edit(panel, { op: 'insert', path: ['items'], value: '{"id": 3, "qty": 1}' });
      expect(panel.last('jsonEdited')).toMatchObject({ refresh: ['items'], reset: true, select: ['items', 2] });
      await edit(panel, { op: 'remove', path: ['items', 0] });
      await edit(panel, { op: 'duplicate', path: ['items', 0] });
      expect(readFileSync(join(tmp, 'shop.json'), 'utf8')).toBe(pretty);

      await panel.send({ type: 'save' });
      expect(panel.last('saved')).toEqual({ type: 'saved', fileName: 'shop.json' });
      expect(tab.title).toBe('shop.json');
      expect(readFileSync(join(tmp, 'shop.json'), 'utf8')).toBe(
        '{\n  "title": "shop",\n  "port": 9090,\n  "items": [\n    {"id": 2, "qty": 5},\n    {"id": 2, "qty": 5},\n    {"id": 3, "qty": 1}\n  ]\n}\n'
      );
      // Its own save is not a change on disk to reload
      panel.messages.length = 0;
      await panel.setVisible(true);
      expect(panel.last('jsonView')).toBeUndefined();
    });

    it('undo and redo, to the file as it was', async () => {
      const panel = await preview('shop.json', pretty);
      const tab = created[created.length - 1];
      await edit(panel, { op: 'set', path: ['items', 1, 'qty'], value: '50' });
      await edit(panel, { op: 'remove', path: ['name'] });
      await panel.send({ type: 'undo' });
      expect(panel.last('jsonEdited')).toMatchObject({ refresh: [], reset: true });
      await panel.send({ type: 'undo' });
      expect(tab.title).toBe('shop.json');
      await panel.send({ type: 'undo' });
      await panel.send({ type: 'redo' });
      expect(tab.title).toBe('● shop.json');
      await panel.send({ type: 'save' });
      expect(readFileSync(join(tmp, 'shop.json'), 'utf8')).toBe(pretty.replace('"qty": 5', '"qty": 50'));
    });

    it('a change refused says why; nothing changes', async () => {
      const panel = await preview('shop.json', pretty);
      await edit(panel, { op: 'set', path: ['port'], value: '{oops' });
      expect(panel.last('jsonFailed')).toMatchObject({ requestId: next, message: expect.stringMatching(/^Not valid JSON/) });
      await edit(panel, { op: 'rename', path: ['name'], key: 'port' });
      expect(panel.last('jsonFailed').message).toBe('shop.json already has the key "port".');
      expect(created[created.length - 1].title).toBe('shop.json');
    });

    it("the table shows the tree's changes when shown again", async () => {
      const panel = await preview('list.json', '[{"a": 1}, {"a": 2}]');
      await edit(panel, { op: 'set', path: [1, 'a'], value: '20' });
      await edit(panel, { op: 'insert', path: [], value: '{"a": 3}' });
      await panel.send({ type: 'jsonShowTable', path: [] });
      expect(page(panel).rows).toEqual([['1'], ['20'], ['3']]);
      // The file itself is unchanged until saved
      expect(readFileSync(join(tmp, 'list.json'), 'utf8')).toBe('[{"a": 1}, {"a": 2}]');
    });

    it('an NDJSON file: one value per line', async () => {
      const panel = await preview('log.ndjson', '{"a":1}\n{"a":2}\n');
      await edit(panel, { op: 'insert', path: [], index: 1, value: '{\n "a": 1.5\n}' });
      await panel.send({ type: 'save' });
      expect(readFileSync(join(tmp, 'log.ndjson'), 'utf8')).toBe('{"a":1}\n{"a":1.5}\n{"a":2}\n');
    });

    it('read while it is changed (the grid reads many lists at once): every answer right, never "can\'t be read"', async () => {
      const items = Array.from({ length: 3000 }, (_, i) => ({ id: i, name: `n${i}`, customer: { city: 'Rome', tags: ['a', 'b'] }, text: 'x'.repeat(300) }));
      const panel = await preview('orders.json', JSON.stringify(items, null, 1));
      for (let round = 0; round < 30; round++) {
        // A change, and what the grid reads at the same time
        const work = [round % 2 === 0
          ? edit(panel, { op: 'remove', path: [round] })
          : edit(panel, { op: 'insert', path: [], index: round, value: '{"id": -1, "name": "new", "customer": {"city": "Bari"}}' })];
        for (let i = 0; i < 8; i++) { work.push(panel.send({ type: 'jsonChildren', requestId: ++next, path: [], from: (round * 37 + i * 101) % 2900, limit: 20, cells: true })); }
        for (let i = 0; i < 4; i++) { work.push(panel.send({ type: 'jsonChildren', requestId: ++next, path: [(round * 13 + i) % 100, 'customer'], from: 0, limit: 20, cells: true })); }
        await Promise.all(work);
      }
      expect(panel.ofType('jsonFailed').map((m: { message: string }) => m.message)).toEqual([]);
      expect(panel.ofType('jsonChildren')).toHaveLength(30 * 12);
    });

    it("the grid's columns: a key added, renamed and removed in every item, each undone in one step", async () => {
      const panel = await preview('shop.json', pretty);
      await edit(panel, { op: 'addKeyToItems', path: ['items'], key: 'paid', value: 'false' });
      expect(panel.last('jsonEdited')).toMatchObject({ requestId: next, refresh: ['items'], reset: true, select: ['items'] });
      await edit(panel, { op: 'renameKeyInItems', path: ['items'], key: 'qty', newKey: 'quantity' });
      await edit(panel, { op: 'removeKeyFromItems', path: ['items'], key: 'id' });
      await panel.send({ type: 'jsonChildren', requestId: 7, path: ['items'], from: 0, limit: 10, cells: true });
      expect(panel.last('jsonChildren').nodes.map((n: { cells: { key: string; value: string }[] }) => n.cells.map(c => `${c.key}=${c.value}`))).toEqual([
        ['quantity=2', 'paid=false'], ['quantity=5', 'paid=false'],
      ]);
      await edit(panel, { op: 'removeKeyFromItems', path: ['items'], key: 'id' });
      expect(panel.last('jsonFailed')).toMatchObject({ requestId: next, message: 'No item of shop.json.items has the key "id".' });
      await panel.send({ type: 'undo' });
      await panel.send({ type: 'save' });
      expect(readFileSync(join(tmp, 'shop.json'), 'utf8')).toBe(pretty.replace(/"qty"/g, '"quantity"').replace(/(\d)\}/g, '$1, "paid": false}'));
    });

    it("paths said with the file's name, not $: in errors, and while a table is read", async () => {
      const panel = await preview('shop.json', pretty);
      await panel.send({ type: 'jsonShowTable', path: ['items'] });
      expect(panel.ofType('loading').find((m: { message?: string }) => m.message?.startsWith('Reading'))?.message).toBe('Reading shop.json.items...');
      expect(namedPaths('$[2].a is not in the file.', 'a$1.json')).toBe('a$1.json[2].a is not in the file.');
      expect(namedPaths('Every item of $ has the key "$ref" already.', 'x.json')).toBe('Every item of x.json has the key "$ref" already.');
    });

    it('a value searched for as shown, in its quotes: found', async () => {
      const panel = await preview('shop.json', pretty);
      await panel.send({ type: 'jsonSearch', requestId: 31, query: '"shop"' });
      expect(panel.last('jsonSearchResult')).toMatchObject({ requestId: 31, matches: [{ path: ['name'], text: 'shop', inKey: false }] });
      expect(searchedText('"a \\"b\\""')).toBe('a "b"');
      expect(searchedText('"')).toBe('"');
      expect(searchedText('say "hi"')).toBe('say "hi"');
    });

    it('a value given whole to edit as JSON', async () => {
      const panel = await preview('shop.json', pretty);
      await panel.send({ type: 'jsonValueText', requestId: 9, path: ['items', 0] });
      expect(panel.last('jsonValueText')).toEqual({ type: 'jsonValueText', requestId: 9, text: '{"id": 1, "qty": 2}' });
    });

    it('changed on disk while changed in the tree: asked before the changes are lost', async () => {
      const panel = await preview('shop.json', pretty);
      await edit(panel, { op: 'set', path: ['port'], value: '1' });
      const warn = vi.spyOn(vscode.window as any, 'showWarningMessage').mockResolvedValue('Keep My Changes');
      const path = write('shop.json', pretty.replace('shop', 'other'));
      utimesSync(path, new Date(), new Date(Date.now() + 5000));
      await panel.setVisible(true);
      expect(warn.mock.calls[0][0]).toMatch(/changed on disk.*discard your unsaved changes/);
      expect(created[created.length - 1].title).toBe('● shop.json');
    });
  });

  describe('opened from VS Code', () => {
    it('the command opens them, and the file dialogs offer them', async () => {
      const commands = new Map<string, (uri?: unknown) => Promise<void>>();
      vi.spyOn(vscode.commands as any, 'registerCommand').mockImplementation((name: any, run: any) => { commands.set(name, run); return { dispose: () => {} }; });
      registerPreviewCommands({ subscriptions: [], extensionUri: extUri } as any, services);
      await commands.get('duckcsv.preview')!(vscode.Uri.file(write('x.jsonl', '{"a": 1}')));
      await created[0].send({ type: 'ready' });
      // Opened in the tree; its table when asked for
      expect(created[0].last('jsonView')).toMatchObject({ view: 'tree', tableLater: true });
      await created[0].send({ type: 'jsonShowTable', path: created[0].last('jsonView').table });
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
