/**
 * Integration tests: choosing a Parquet file's compression on Save As and
 * Export. A new Parquet file was always ZSTD, a copy of a Parquet file its
 * codec. Now any codec DuckDB writes can be chosen; the file's own (or ZSTD
 * for a new file) comes first, Enter keeps it. Save keeps the file's codec,
 * without asking.
 *
 * Real CsvPreviewPanel / QueryResultPanel (fake webview) + real DuckDB worker.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { sqlPath } from '../helpers/sqlPath';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const extUri = vscode.Uri.file('/fake-extension');
const CODECS = ['ZSTD', 'SNAPPY', 'GZIP', 'LZ4_RAW', 'BROTLI', 'UNCOMPRESSED'];

describe('Choosing a Parquet file\'s compression', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let lists: any[][];

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-codec-'));
    lists = [];
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  async function open(path: string): Promise<FakeWebviewPanel> {
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
    const p = created[created.length - 1];
    await p.send({ type: 'ready' });
    expect(p.last('error')).toBeUndefined();
    return p;
  }

  /** Save As: Parquet, then `codec` (undefined: the first one offered, as Enter), to `target`. */
  function chooseParquet(target: string, codec?: string | null) {
    vi.spyOn(vscode.window as any, 'showQuickPick').mockImplementation(async (items: any) => {
      lists.push(items);
      if (items.some((i: any) => i.detail === 'parquet')) { return items.find((i: any) => i.detail === 'parquet'); }
      if (codec === null) { return undefined; } // Esc
      return codec ? items.find((i: any) => i.codec === codec) : items[0];
    });
    vi.spyOn(vscode.window as any, 'showSaveDialog').mockResolvedValue(vscode.Uri.file(target));
  }

  async function codecOf(path: string): Promise<string[]> {
    const r = await engine.query(`SELECT DISTINCT compression FROM parquet_metadata('${sqlPath(path)}')`);
    return r.rows.map(row => row[0]);
  }

  const csv = () => {
    const path = join(tmp, 'people.csv');
    writeFileSync(path, 'id,name\n1,Alice\n2,Bob\n');
    return path;
  };

  it('a CSV saved as Parquet: every codec offered, ZSTD first', async () => {
    const p = await open(csv());
    chooseParquet(join(tmp, 'people.parquet'));
    await p.send({ type: 'saveAs' });
    const offered = lists[1];
    expect(offered.map((i: any) => i.codec)).toEqual(CODECS);
    expect(offered[0].label).toMatch(/ZSTD/);
    expect(await codecOf(join(tmp, 'people.parquet'))).toEqual(['ZSTD']);
  });

  it.each(CODECS)('chosen %s: the file is written with it, and reads back the same', async (codec) => {
    const p = await open(csv());
    const out = join(tmp, `people-${codec}.parquet`);
    chooseParquet(out, codec);
    await p.send({ type: 'saveAs' });
    expect(p.last('saveFailed')).toBeUndefined();
    expect(await codecOf(out)).toEqual([codec]);
    const r = await engine.query(`SELECT CAST(id AS VARCHAR), name FROM read_parquet('${sqlPath(out)}') ORDER BY id`);
    expect(r.rows).toEqual([['1', 'Alice'], ['2', 'Bob']]);
  });

  it("a Parquet file saved as another: its own codec first (as the file), kept with Enter", async () => {
    const path = join(tmp, 'orders.parquet');
    await engine.query(`COPY (SELECT 1 AS id, 'x' AS v) TO '${sqlPath(path)}' (FORMAT PARQUET, COMPRESSION SNAPPY)`);
    const p = await open(path);
    const out = join(tmp, 'copy.parquet');
    chooseParquet(out);
    await p.send({ type: 'saveAs' });
    expect(lists[1][0].codec).toBe('SNAPPY');
    expect(lists[1][0].description).toMatch(/as the file/i);
    expect(lists[1].map((i: any) => i.codec).sort()).toEqual([...CODECS].sort());
    expect(await codecOf(out)).toEqual(['SNAPPY']);
  });

  it('Esc at the compression: nothing is saved', async () => {
    const p = await open(csv());
    const out = join(tmp, 'never.parquet');
    chooseParquet(out, null);
    await p.send({ type: 'saveAs' });
    expect(existsSync(out)).toBe(false);
    expect(vscode.window.showSaveDialog).not.toHaveBeenCalled();
  });

  it('Save keeps the file\'s codec, without asking', async () => {
    const path = join(tmp, 'orders.parquet');
    await engine.query(`COPY (SELECT 1 AS id, 'x' AS v) TO '${sqlPath(path)}' (FORMAT PARQUET, COMPRESSION GZIP)`);
    const p = await open(path);
    const pick = vi.spyOn(vscode.window as any, 'showQuickPick');
    await p.send({ type: 'editCell', rowid: p.last('dataPage').data.rowids[0], columnIndex: 1, value: 'y' });
    await p.send({ type: 'save' });
    expect(pick).not.toHaveBeenCalled();
    expect(await codecOf(path)).toEqual(['GZIP']);
  });

  it("a query's result exported as Parquet: the chosen codec", async () => {
    const p = await open(csv());
    await p.send({ type: 'executeQuery', sql: `SELECT * FROM "${p.last('dataPage').data.tableName}" WHERE id > 1`, mode: 'inline' });
    const out = join(tmp, 'result.parquet');
    chooseParquet(out, 'BROTLI');
    await p.send({ type: 'exportQueryResult', headers: [], rows: [] });
    expect(await codecOf(out)).toEqual(['BROTLI']);
  });
});
