/**
 * Integration tests: a CSV's column holding JSON in every cell is read as
 * nested values — queried like a JSON file's (payload.customer.name),
 * opened like nested values — while its text is shown and saved as written;
 * a key typed that the column hasn't got widens it (nothing dropped).
 *
 * Real CsvPreviewPanel (fake webview) + real DuckDB.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';
import { mergeStructures, safeStructure } from '../../src/shared/jsonStructure';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
const extUri = vscode.Uri.file('/fake-extension');

const quote = (v: string) => `"${v.replace(/"/g, '""')}"`;
const ROWS = [
  ['1', '{"cliente": {"nome": "Anna", "citta": "Roma"},  "righe": [{"p": "Tazza", "q": 2}], "totale": 30.50}', 'a'],
  ['2', '{"cliente": {"nome": "Luca", "citta": "Bari"}, "righe": [], "totale": 12}', 'b'],
  ['3', '', 'c'],
];
const CSV = 'id,payload,note\n' + ROWS.map(([id, p, n]) => `${id},${p ? quote(p) : ''},${n}`).join('\n') + '\n';

describe('CSV columns of JSON', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-json-columns-'));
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
  const query = async (panel: FakeWebviewPanel, sql: string) => {
    await panel.send({ type: 'executeQuery', sql, mode: 'inline' });
    expect(panel.last('queryError')).toBeUndefined();
    return panel.last('dataPage').data.rows;
  };

  it('queried like a JSON file, shown as written', async () => {
    const { panel } = await open('o.csv', CSV);
    const data = panel.last('dataPage').data;
    expect(data.columnTypes[1]).toMatch(/^STRUCT\(cliente STRUCT\(nome VARCHAR, citta VARCHAR\), righe STRUCT\(p VARCHAR, q UBIGINT\)\[\], totale DOUBLE\)$/);
    expect(data.columnTypes[2]).toBe('VARCHAR');
    // Its text as written (spaces and 30.50 too)
    expect((await panel.fetchPage(0, 10))!.rows.map(r => r[1])).toEqual([ROWS[0][1], ROWS[1][1], '']);
    expect(await query(panel, "SELECT id, payload.cliente.nome, payload.totale FROM o WHERE payload.cliente.citta = 'Bari'")).toEqual([['2', 'Luca', '12.0']]);
    expect(await query(panel, 'SELECT id, r.p, r.q FROM o, unnest(payload.righe) AS u(r)')).toEqual([['1', 'Tazza', '2']]);
    await panel.send({ type: 'clearQuery' });
    await panel.send({ type: 'fileInfo' });
    expect(panel.last('fileInfo').data.sections[0].rows).toContainEqual(['Columns of JSON', 'payload (query them as nested values: payload.key)']);
  });

  it('saved byte for byte; a cell edited: only what changed in it changes, its text as written', async () => {
    const { panel, path } = await open('o.csv', CSV);
    await panel.send({ type: 'editCell', rowid: 2, columnIndex: 2, value: 'z' });
    await panel.send({ type: 'save' });
    expect(readFileSync(path, 'utf8')).toBe(CSV.replace(',c\n', ',z\n'));
    // As the inspector sends it: the whole value, without the spaces it was written with
    await panel.send({ type: 'editCell', rowid: 0, columnIndex: 1, value: '{"cliente":{"nome":"Anna","citta":"Milano"},"righe":[{"p":"Tazza","q":2}],"totale":30.5}' });
    expect(panel.last('cellEditConfirm').data.value).toBe(ROWS[0][1].replace('Roma', 'Milano'));
    // Keys removed, one added: the rest as written
    await panel.send({ type: 'editCell', rowid: 1, columnIndex: 1, value: '{"cliente":{"nome":"Luca"},"totale":13,"vip":true}' });
    await panel.send({ type: 'save' });
    expect(readFileSync(path, 'utf8')).toBe(
      CSV.replace(',c\n', ',z\n').replace('Roma', 'Milano').replace(quote(ROWS[1][1]), quote('{"cliente": {"nome": "Luca"}, "totale": 13, "vip": true}'))
    );
    // Undone: the text it had
    await panel.send({ type: 'undo' });
    expect((await panel.fetchPage(0, 10))!.rows[1][1]).toBe(ROWS[1][1]);
  });

  it('the inspector gets each cell\'s own JSON: no key it hasn\'t got; a key removed (null) is gone', async () => {
    const { panel, path } = await open('n.csv', 'id,o\n1,"{""a"": 1, ""b"": null}"\n2,"{""a"": 2}"\n');
    const data = panel.last('dataPage').data;
    expect(data.columnTypes[1]).toMatch(/^STRUCT\(a UBIGINT, b JSON\)$/);
    // Not DuckDB's {"a":2,"b":null}: the second row has no "b"
    expect(data.nested[1]).toEqual(['{"a": 1, "b": null}', '{"a": 2}']);
    await panel.send({ type: 'cellValue', rowid: 1, columnIndex: 1 });
    expect(panel.last('cellValue').data.json).toBe('{"a": 2}');
    await panel.send({ type: 'editCell', rowid: 0, columnIndex: 1, value: '{"a":1}' });
    expect(panel.last('cellEditConfirm').data.nested).toBe('{"a": 1}');
    await panel.send({ type: 'save' });
    expect(readFileSync(path, 'utf8')).toBe('id,o\n1,"{""a"": 1}"\n2,"{""a"": 2}"\n');
  });

  it('a key the column hasn\'t got widens it: nothing typed is dropped', async () => {
    const { panel, path } = await open('o.csv', CSV);
    await panel.send({ type: 'editCell', rowid: 2, columnIndex: 1, value: '{"cliente": {"nome": "Sara", "eta": 41}, "vip": true}' });
    expect(panel.last('error')).toBeUndefined();
    expect(panel.last('cellEditConfirm').data.columnTypes[1]).toMatch(/eta UBIGINT/);
    expect(await query(panel, 'SELECT payload.cliente.eta, payload.vip FROM o WHERE id = 3')).toEqual([['41', 'true']]);
    await panel.send({ type: 'clearQuery' });
    await panel.send({ type: 'save' });
    // The other cells as they were: no "eta": null added to them
    expect(readFileSync(path, 'utf8')).toBe(CSV.replace('3,,c', `3,${quote('{"cliente": {"nome": "Sara", "eta": 41}, "vip": true}')},c`));
  });

  it('not JSON in it: refused, said why; undo puts the text back', async () => {
    const { panel } = await open('o.csv', CSV);
    await panel.send({ type: 'editCell', rowid: 0, columnIndex: 1, value: 'hello' });
    expect(panel.last('error').message).toMatch(/is not a JSON object or list: column "payload" holds JSON/);
    await panel.send({ type: 'editCell', rowid: 0, columnIndex: 1, value: '{"x": 1}' });
    await panel.send({ type: 'undo' });
    expect((await panel.fetchPage(0, 10))!.rows[0][1]).toBe(ROWS[0][1]);
  });

  it('each column of JSON a table of its own, as a JSON file: a row per row, row_number its place', async () => {
    const { panel } = await open('o.csv', CSV);
    expect(panel.last('dataPage').data.jsonTables).toEqual([{ column: 'payload', table: 'o_payload' }]);
    expect(await query(panel, 'SELECT row_number, cliente.nome, totale FROM o_payload ORDER BY row_number')).toEqual([['1', 'Anna', '30.5'], ['2', 'Luca', '12.0']]);
    // A key typed: in its table at once
    await panel.send({ type: 'clearQuery' });
    await panel.send({ type: 'editCell', rowid: 2, columnIndex: 1, value: '{"vip": true}' });
    expect(await query(panel, 'SELECT row_number, vip FROM o_payload WHERE vip')).toEqual([['3', 'true']]);
  });

  it('a column of lists: a row per item', async () => {
    const { panel } = await open('l.csv', 'id,items\n1,"[{""p"": ""a""}, {""p"": ""b""}]"\n2,"[{""p"": ""c""}]"\n');
    expect(await query(panel, 'SELECT row_number, p FROM l_items ORDER BY p')).toEqual([['1', 'a'], ['1', 'b'], ['2', 'c']]);
  });

  it('its table follows the column: renamed, deleted, put back; gone with the table', async () => {
    const { panel } = await open('o.csv', CSV);
    vi.spyOn(vscode.window as any, 'showInputBox').mockResolvedValueOnce('dati');
    await panel.send({ type: 'columnAction', action: 'rename', columnIndex: 1 });
    expect(panel.last('dataPage').data.jsonTables).toEqual([{ column: 'dati', table: 'o_dati' }]);
    const views = async () => (await engine.query('SELECT view_name FROM duckdb_views() WHERE NOT internal ORDER BY 1')).rows.map(r => r[0]).filter(v => v.startsWith('o_'));
    expect(await views()).toEqual(['o_dati']);
    await panel.send({ type: 'columnAction', action: 'delete', columnIndex: 1 });
    expect(await views()).toEqual([]);
    await panel.send({ type: 'undo' });
    expect(await views()).toEqual(['o_dati']);
    panel.dispose();
    await vi.waitFor(async () => expect(await views()).toEqual([]));
  });

  it('opened as JSON: a list of its cells, in the JSON viewer, to look at only', async () => {
    const { panel } = await open('o.csv', CSV);
    const before = new Set(readdirSync(tmpdir()));
    await panel.send({ type: 'openColumnAsJson', columnIndex: 1 });
    const made = readdirSync(tmpdir()).filter(d => d.startsWith('duckcsv-column-') && !before.has(d));
    expect(made).toHaveLength(1);
    expect(readdirSync(join(tmpdir(), made[0]))).toEqual(['o.payload.json']);
    expect(panel.last('error')).toBeUndefined();
    const view = created[created.length - 1];
    expect(view).not.toBe(panel);
    expect(view.webview.html).toContain('data-readonly="true"');
    expect(view.webview.html).not.toContain('id="saveBtn"');
    await view.send({ type: 'ready' });
    expect(view.title).toBe('o.csv › payload (read-only)');
    expect(view.last('jsonView')).toMatchObject({ root: { kind: 'array', count: 3 }, table: [] });
    await view.send({ type: 'jsonChildren', requestId: 1, path: [0, 'cliente'], from: 0, limit: 5 });
    expect(view.last('jsonChildren').nodes[0]).toEqual({ key: 'nome', kind: 'string', value: 'Anna' });
    await view.send({ type: 'jsonChildren', requestId: 2, path: [], from: 2, limit: 5 });
    expect(view.last('jsonChildren').nodes).toEqual([{ key: 2, kind: 'null', value: 'null' }]);
    // Nothing changed here
    await view.send({ type: 'jsonEdit', requestId: 3, op: 'set', path: [0, 'totale'], value: '1' });
    expect(view.last('jsonFailed')).toEqual({ type: 'jsonFailed', requestId: 3, message: 'This is o.csv › payload, to look at only: change it in its table.' });
    await view.send({ type: 'save' });
    expect(view.last('error').message).toMatch(/to look at only/);
    // Its file goes with it
    view.dispose();
    await vi.waitFor(() => expect(readdirSync(tmpdir())).not.toContain(made[0]));
  });

  it('a column with anything else in it stays text', async () => {
    const { panel } = await open('m.csv', 'id,a,b,c\n1,{"x":1},5,[1]\n2,plain,"{""y"":2}",[2\n');
    expect(panel.last('dataPage').data.columnTypes).toEqual(['BIGINT', 'VARCHAR', 'VARCHAR', 'VARCHAR']);
  });
});

describe('JSON structures', () => {
  it('no NULL type; merged keys and types', () => {
    expect(safeStructure('{"a":"NULL","b":["NULL"],"c":{"d":"VARCHAR"}}')).toBe('{"a":"JSON","b":["JSON"],"c":{"d":"VARCHAR"}}');
    expect(mergeStructures('{"a":"UBIGINT","b":{"c":"VARCHAR"}}', '{"a":"DOUBLE","b":{"d":"BOOLEAN"},"e":["VARCHAR"]}'))
      .toBe('{"a":"DOUBLE","b":{"c":"VARCHAR","d":"BOOLEAN"},"e":["VARCHAR"]}');
    expect(mergeStructures('{"a":"VARCHAR"}', '{"a":"UBIGINT"}')).toBe('{"a":"JSON"}');
    expect(mergeStructures('{"a":"JSON"}', '{"a":"NULL"}')).toBe('{"a":"JSON"}');
    expect(mergeStructures('[{"p":"UBIGINT"}]', '{"x":"VARCHAR"}')).toBe('"JSON"');
  });
});
