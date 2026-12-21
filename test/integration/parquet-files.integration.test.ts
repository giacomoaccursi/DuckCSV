/**
 * Integration tests: Parquet files are edited and saved without changing what
 * other tools rely on.
 *
 *  - column types are kept: a value that doesn't fit is refused (a CSV column
 *    would become text; a Parquet file has a schema)
 *  - Save writes the same compression, row group size and key-value metadata
 *    (pandas / Arrow schema, user tags) as the file had
 *  - the status bar shows the format, and the file info panel the file's
 *    metadata, schema and key-value pairs (CSV: how it is written)
 *
 * Real CsvPreviewPanel (fake webview) + real DuckDB worker.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { sqlPath } from '../helpers/sqlPath';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';

const extUri = vscode.Uri.file('/fake-extension');

describe('Parquet files', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-parquet-'));
    vi.spyOn(vscode.window as any, 'showWarningMessage').mockImplementation(async () => undefined);
    vi.spyOn(vscode.window as any, 'showErrorMessage').mockImplementation(async () => undefined);
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    try { chmodSync(join(tmp, 'readonly.parquet'), 0o644); } catch { /* ignore */ }
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  /** A Parquet file written like another tool would: SNAPPY, small row groups, metadata. */
  async function parquet(name = 'data.parquet', codec = 'SNAPPY'): Promise<string> {
    const path = join(tmp, name);
    await engine.query(
      `COPY (SELECT i::INTEGER AS id, 'name ' || i AS name, (i * 1.5)::DECIMAL(10,2) AS amount FROM range(5000) r(i)) ` +
      `TO '${sqlPath(path)}' (FORMAT PARQUET, COMPRESSION ${codec}, ROW_GROUP_SIZE 2048, ` +
      `KV_METADATA {'owner': 'data team', 'ARROW:schema': 'c2NoZW1h', 'it''s': 'quoted "value"'})`
    );
    return path;
  }

  async function open(path: string): Promise<FakeWebviewPanel> {
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
    const p = created[created.length - 1];
    await p.send({ type: 'ready' });
    expect(p.last('error')).toBeUndefined();
    return p;
  }

  async function edit(p: FakeWebviewPanel, row: number, column: number, value: string) {
    const page = (await p.fetchPage(0, 10))!;
    p.clearMessages();
    await p.send({ type: 'editCell', rowid: page.rowids[row], columnIndex: column, value });
    return p.last('error')?.message as string | undefined;
  }

  const schema = async (path: string) => (await engine.query(`DESCRIBE SELECT * FROM read_parquet('${sqlPath(path)}')`)).rows.map(r => `${r[0]}:${r[1]}`);
  const fileMeta = async (path: string) => {
    const codecs = (await engine.query(`SELECT DISTINCT compression FROM parquet_metadata('${sqlPath(path)}')`)).rows.map(r => r[0]);
    const groups = Number((await engine.query(`SELECT count(DISTINCT row_group_id) FROM parquet_metadata('${sqlPath(path)}')`)).rows[0][0]);
    const kv = (await engine.query(`SELECT decode(key), decode(value) FROM parquet_kv_metadata('${sqlPath(path)}') ORDER BY 1`)).rows;
    return { codecs, groups, kv };
  };

  it('a value that does not fit a column is refused: the file keeps its schema', async () => {
    const path = await parquet();
    const before = await schema(path);
    const p = await open(path);
    expect(await edit(p, 0, 0, 'n/a')).toMatch(/"n\/a" doesn't fit column "id" \(INTEGER\) of this Parquet file.*Save As CSV/);
    expect(p.last('cellEditRejected')?.data).toEqual({ rowid: 0, columnIndex: 0, value: '0' });
    expect(await edit(p, 0, 2, '3.555')).toMatch(/doesn't fit column "amount" \(DECIMAL\(10,2\)\)/); // would be rounded
    expect(await edit(p, 1, 0, '42')).toBeUndefined(); // a value that fits is fine
    await p.send({ type: 'save' });
    expect(p.last('error')).toBeUndefined();
    expect(await schema(path)).toEqual(before);
    expect((await engine.query(`SELECT id FROM read_parquet('${sqlPath(path)}') LIMIT 2`)).rows).toEqual([['0'], ['42']]);
  });

  it('a nested value with a key its column hasn\'t got is refused, not saved without it', async () => {
    const path = join(tmp, 'nested.parquet');
    await engine.query(`COPY (SELECT 1 AS id, {'name': 'Ann', 'tags': ['a']} AS client) TO '${sqlPath(path)}' (FORMAT PARQUET)`);
    const p = await open(path);
    expect(await edit(p, 0, 1, '{"name":"Anna","tags":["a"],"extra":{"x":1}}'))
      .toMatch(/^Column "client" has no key "extra" .*: it would be lost\. To add it, a Parquet file keeps its columns' types \(Save As CSV to change them\)\.$/);
    expect(await edit(p, 0, 1, '{"name":"Anna","tags":["a","b"]}')).toBeUndefined();
  });

  it('a nested value edited as JSON (the inspector writes it so) keeps every part: a map in it, a DECIMAL\'s digits', async () => {
    const path = join(tmp, 'maps.parquet');
    await engine.query(
      `COPY (SELECT 1 AS id, {'m': MAP {'a': 1, 'b': NULL}, 'n': 1, 'd': 1.123456789012345678::DECIMAL(38,18), 's': 'say "hi"'} AS o) ` +
      `TO '${sqlPath(path)}' (FORMAT PARQUET)`
    );
    const p = await open(path);
    const table = p.last('dataPage').data.tableName;
    const stored = async () => (await engine.query(`SELECT CAST(o AS VARCHAR) FROM "${table}"`)).rows[0][0];
    // DuckDB's own reading of it left the map NULL
    expect(await edit(p, 0, 1, '{"m":{"a":2,"b":null},"n":1,"d":1.5,"s":"say \\"hi\\""}')).toBeUndefined();
    expect(await stored()).toBe(`{'m': {a=2, b=NULL}, 'n': 1, 'd': 1.500000000000000000, 's': 'say "hi"'}`);
    // Read as JSON only when needed: a DECIMAL's digits kept (JSON's numbers have 17)
    expect(await edit(p, 0, 1, '{"m":null,"n":2,"d":9.876543210987654321,"s":""}')).toBeUndefined();
    expect(await stored()).toBe(`{'m': NULL, 'n': 2, 'd': 9.876543210987654321, 's': ''}`);
    // A part it can't hold in any reading: refused, not left NULL
    expect(await edit(p, 0, 1, '{"m":{"a":"many"},"n":3,"d":1,"s":"x"}')).toMatch(/^Column "o" \(STRUCT\(.*\)\) can't hold "m" of this value as written: it would be lost\.$/);
    expect(await stored()).toBe(`{'m': NULL, 'n': 2, 'd': 9.876543210987654321, 's': ''}`);
  });

  it('an edit undone puts a NULL back as NULL, not as an empty text; an empty text stays one', async () => {
    const path = join(tmp, 'nulls.parquet');
    await engine.query(
      `COPY (SELECT 1 AS id, NULL::VARCHAR AS name, ''::VARCHAR AS note, NULL::STRUCT(a INTEGER) AS o, NULL::INTEGER AS n) TO '${sqlPath(path)}' (FORMAT PARQUET)`
    );
    const p = await open(path);
    for (const [column, value] of [[1, 'x'], [2, 'y'], [3, '{"a": 1}'], [4, '5']] as const) {
      expect(await edit(p, 0, column, value)).toBeUndefined();
    }
    for (let i = 0; i < 4; i++) { await p.send({ type: 'undo' }); }
    await p.send({ type: 'save' });
    expect(p.last('error')).toBeUndefined();
    expect((await engine.query(`SELECT name IS NULL, note IS NULL, length(note), o IS NULL, n IS NULL FROM read_parquet('${sqlPath(path)}')`)).rows)
      .toEqual([['true', 'false', '0', 'true', 'true']]);
  });

  it('Save keeps the compression, the row groups and the key-value metadata', async () => {
    const path = await parquet();
    const before = await fileMeta(path);
    expect(before).toEqual({ codecs: ['SNAPPY'], groups: 3, kv: [['ARROW:schema', 'c2NoZW1h'], ["it's", 'quoted "value"'], ['owner', 'data team']] });
    const p = await open(path);
    await edit(p, 0, 1, 'edited');
    await p.send({ type: 'save' });
    expect(p.last('error')).toBeUndefined();
    expect(await fileMeta(path)).toEqual(before);
  });

  for (const codec of ['GZIP', 'UNCOMPRESSED', 'ZSTD']) {
    it(`a ${codec} file stays ${codec}`, async () => {
      const path = await parquet(`${codec}.parquet`, codec);
      const p = await open(path);
      await edit(p, 0, 1, 'edited');
      await p.send({ type: 'save' });
      expect((await fileMeta(path)).codecs).toEqual([codec]);
    });
  }

  it('Save As CSV can change types; Save As Parquet keeps the options', async () => {
    const path = await parquet();
    const p = await open(path);
    const copy = join(tmp, 'copy.parquet');
    vi.spyOn(vscode.window as any, 'showQuickPick').mockImplementation(async (items: any) => (items.some((i: any) => i.codec) ? items[0] : { label: 'parquet', detail: 'parquet' }));
    vi.spyOn(vscode.window as any, 'showSaveDialog').mockResolvedValue(vscode.Uri.file(copy));
    await p.send({ type: 'saveAs' });
    expect((await fileMeta(copy)).codecs).toEqual(['SNAPPY']);
    expect((await fileMeta(copy)).kv.length).toBe(3);
  });

  it('the status bar shows the format and its compression, not a delimiter', async () => {
    const p = await open(await parquet());
    expect(p.last('dataPage').data.delimiter).toBe('Parquet · SNAPPY');
  });

  it('file info: metadata, schema as stored, columns as read, key-value pairs', async () => {
    const p = await open(await parquet());
    p.clearMessages();
    await p.send({ type: 'fileInfo' });
    const info = p.last('fileInfo').data;
    expect(info.title).toBe('data.parquet');
    const section = (title: string) => Object.fromEntries(info.sections.find((s: any) => s.title.startsWith(title)).rows);
    const file = section('File');
    expect(file.Rows).toBe('5,000');
    expect(file['Row groups']).toMatch(/^3 \(up to 2,048 rows each\)$/);
    expect(file.Compression).toBe('SNAPPY');
    expect(file['Created by']).toMatch(/DuckDB/);
    expect(section('Schema')).toEqual({ id: 'INT32 · INT_32 · optional', name: 'BYTE_ARRAY · UTF8 · optional', amount: 'INT64 · DECIMAL(10,2) · optional' });
    expect(section('Columns')).toEqual({ id: 'INTEGER', name: 'VARCHAR', amount: 'DECIMAL(10,2)' });
    expect(section('Key-value')).toEqual({ owner: 'data team', 'ARROW:schema': 'c2NoZW1h', "it's": 'quoted "value"' });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('file info of a read-only Parquet file works too', async () => {
    const path = await parquet('readonly.parquet');
    chmodSync(path, 0o444);
    const p = await open(path);
    p.clearMessages();
    await p.send({ type: 'fileInfo' });
    expect(p.last('error')).toBeUndefined();
    expect(p.last('fileInfo').data.sections[0].rows[0]).toEqual(['Rows', '5,000']);
  });

  it('file info after a save shows the file as saved (not what DuckDB read of it before)', async () => {
    const p = await open(await parquet());
    p.clearMessages();
    await p.send({ type: 'fileInfo' });
    expect(p.last('fileInfo').data.sections[0].rows[0]).toEqual(['Rows', '5,000']);
    const page = (await p.fetchPage(0, 10))!;
    await p.send({ type: 'deleteRows', rowids: page.rowids.slice(0, 3) });
    await p.send({ type: 'save' });
    p.clearMessages();
    await p.send({ type: 'fileInfo' });
    expect(p.last('error')).toBeUndefined();
    expect(p.last('fileInfo').data.sections[0].rows[0]).toEqual(['Rows', '4,997']);
  });

  it('file info of a CSV: how it is written', async () => {
    const path = join(tmp, 'win.csv');
    writeFileSync(path, '﻿id;name\r\n1;Ann\r\n2;Bob\r\n');
    const p = await open(path);
    expect(p.last('dataPage').data.delimiter).toBe('Semicolon');
    p.clearMessages();
    await p.send({ type: 'fileInfo' });
    const rows = Object.fromEntries(p.last('fileInfo').data.sections[0].rows);
    expect(rows).toMatchObject({ Rows: '2', Columns: '2', Delimiter: 'Semicolon (";")', 'Line endings': 'CRLF (\\r\\n, Windows)', 'Byte order mark (BOM)': 'yes', 'Header row': 'yes' });
    expect(readFileSync(path, 'utf8').startsWith('﻿')).toBe(true);
  });
});
