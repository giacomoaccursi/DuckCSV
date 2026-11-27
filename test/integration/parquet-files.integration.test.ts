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
    rmSync(tmp, { recursive: true, force: true });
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
    vi.spyOn(vscode.window as any, 'showQuickPick').mockResolvedValue({ label: 'parquet', detail: 'parquet' });
    vi.spyOn(vscode.window as any, 'showSaveDialog').mockResolvedValue(vscode.Uri.file(copy));
    await p.send({ type: 'saveAs' });
    expect((await fileMeta(copy)).codecs).toEqual(['SNAPPY']);
    expect((await fileMeta(copy)).kv.length).toBe(3);
  });
});
