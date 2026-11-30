/**
 * Integration tests: undoing a delete puts the rows back exactly as they were,
 * from a copy kept with their types.
 *
 * Deleted rows used to be kept as text (in JavaScript) and inserted back from
 * it: 1 s for 40 rows of the user's Parquet file (text → nested values), the
 * whole text of every deleted row in memory, and values that went through
 * text. They are now kept in a temporary table of the same columns and put
 * back with one INSERT … SELECT. Its copy goes when the delete leaves the
 * history (a new action after an undo, the history's limit, a reload, the
 * panel closed).
 *
 * Real CsvPreviewPanel (fake webview) + real DuckDB worker.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { sqlPath } from '../helpers/sqlPath';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';

const extUri = vscode.Uri.file('/fake-extension');

describe('Undoing a delete', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let queries: string[];

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-undo-'));
    vi.spyOn(vscode.window as any, 'showWarningMessage').mockImplementation(async () => undefined);
    queries = [];
    const query = engine.query.bind(engine);
    vi.spyOn(engine, 'query').mockImplementation(async (sql: string, ...rest: any[]) => { queries.push(sql); return query(sql, ...rest); });
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  async function open(path: string): Promise<{ p: FakeWebviewPanel; table: string }> {
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
    const p = created[created.length - 1];
    await p.send({ type: 'ready' });
    expect(p.last('error')).toBeUndefined();
    return { p, table: p.last('dataPage').data.tableName };
  }

  const stashes = async () =>
    (await engine.query("SELECT table_name FROM duckdb_tables() WHERE table_name LIKE '__stash%'")).rows.map(r => r[0]);

  /** Every value, as DuckDB has it, in the displayed order */
  const everything = async (table: string) =>
    (await engine.query(`SELECT * EXCLUDE ("__duckcsv_row_pos") FROM "${table}" ORDER BY "__duckcsv_row_pos"`)).rows;

  it('every value comes back exactly — types, precision, nested values, NULL vs empty — in its place', async () => {
    const path = join(tmp, 'typed.parquet');
    await engine.query(
      `COPY (SELECT i AS id, 0.1 * i + 0.2 AS amount, CAST(i AS DECIMAL(38,10)) / 3 AS precise, ` +
      `TIMESTAMP_NS '2024-01-01 10:00:00.123456789' + to_microseconds(i) AS at_ns, ` +
      `CAST('bytes' || i AS BLOB) AS raw, CASE WHEN i % 3 = 0 THEN NULL WHEN i % 3 = 1 THEN '' ELSE 'text ' || i END AS note, ` +
      `{'a': i, 'tags': ['x', NULL, 'z' || i]} AS rec, MAP {'k' || i: [i, i * 2]} AS m, uuid() AS u ` +
      `FROM range(500) r(i)) TO '${sqlPath(path)}' (FORMAT PARQUET)`
    );
    const { p, table } = await open(path);
    const types = async () => (await engine.query(`DESCRIBE "${table}"`)).rows.map(r => `${r[0]} ${r[1]}`);
    const typesBefore = await types();
    const before = await everything(table);
    const page = (await p.fetchPage(0, 500))!;
    const doomed = page.rowids.filter((_, i) => i % 4 === 1 || i === 0 || i === 499);
    await p.send({ type: 'deleteRows', rowids: doomed });
    expect((await everything(table)).length).toBe(500 - doomed.length);
    await p.send({ type: 'undo' });
    expect(await everything(table)).toEqual(before);
    // the same columns and types as before
    expect(await types()).toEqual(typesBefore);
    // and the grid shows them in place again
    expect((await p.fetchPage(0, 3))!.rows.map(r => r[0])).toEqual(['0', '1', '2']);
  });

  it('many rows: kept and put back in DuckDB, never through text', async () => {
    const path = join(tmp, 'many.csv');
    writeFileSync(path, 'id,name,score\n' + Array.from({ length: 100_000 }, (_, i) => `${i},name ${i},${i % 97}`).join('\n') + '\n');
    const { p, table } = await open(path);
    const before = await everything(table);
    const all = (await p.fetchPage(0, 100_000))!;
    queries.length = 0;
    await p.send({ type: 'deleteRows', rowids: all.rowids.filter((_, i) => i % 2 === 0) });
    // no row read as text to keep it
    expect(queries.some(q => /CAST\("id" AS VARCHAR\), "id" IS NULL/.test(q))).toBe(false);
    expect(queries.some(q => /^CREATE TEMP TABLE "__stash/.test(q))).toBe(true);
    queries.length = 0;
    await p.send({ type: 'undo' });
    expect(queries.some(q => /^INSERT INTO .* VALUES/.test(q))).toBe(false);
    expect(await everything(table)).toEqual(before);
  });

  it('a large selection (blocks and single rows) is deleted by ranges of ids, and comes back', async () => {
    const path = join(tmp, 'many.csv');
    writeFileSync(path, 'id,name\n' + Array.from({ length: 200_000 }, (_, i) => `${i},name ${i}`).join('\n') + '\n');
    const { p, table } = await open(path);
    await p.send({ type: 'sort', columnIndex: 0, direction: 'desc' }); // a view to keep in step too
    const before = await everything(table);
    // ids are the row numbers here (file order): rows 0..149999 and every 1000th after
    const doomed = [...Array.from({ length: 150_000 }, (_, i) => i), ...Array.from({ length: 50 }, (_, i) => 150_000 + i * 1000)];
    queries.length = 0;
    await p.send({ type: 'deleteRows', rowids: doomed });
    expect(p.last('error')).toBeUndefined();
    const deletes = queries.filter(q => q.startsWith('DELETE FROM'));
    expect(deletes.every(q => q.length < 2000)).toBe(true); // ranges, not 150,000 ids
    expect(deletes.length).toBe(2); // the table, the view
    expect(deletes.every(q => q.includes('BETWEEN 0 AND 150000'))).toBe(true); // 150000 is also every 1000th
    const left = await everything(table);
    expect(left.length).toBe(200_000 - doomed.length);
    const shown = (await p.fetchPage(0, 3))!.rows.map(r => r[0]);
    expect(shown).toEqual(['199999', '199998', '199997']);
    await p.send({ type: 'undo' });
    expect(await everything(table)).toEqual(before);
  });

  it('redo deletes them again, undo puts them back again', async () => {
    const path = join(tmp, 'a.csv');
    writeFileSync(path, 'id,name\n' + Array.from({ length: 50 }, (_, i) => `${i},n${i}`).join('\n') + '\n');
    const { p, table } = await open(path);
    const before = await everything(table);
    const page = (await p.fetchPage(0, 50))!;
    await p.send({ type: 'deleteRows', rowids: page.rowids.slice(10, 20) });
    for (let round = 0; round < 3; round++) {
      await p.send({ type: 'undo' });
      expect(await everything(table)).toEqual(before);
      await p.send({ type: 'redo' });
      expect((await everything(table)).length).toBe(40);
    }
    await p.send({ type: 'undo' });
    expect(await everything(table)).toEqual(before);
  });

  it('the kept copy goes when the delete leaves the history', async () => {
    const path = join(tmp, 'a.csv');
    writeFileSync(path, 'id,name\n' + Array.from({ length: 50 }, (_, i) => `${i},n${i}`).join('\n') + '\n');
    const { p } = await open(path);
    const page = (await p.fetchPage(0, 50))!;

    // a new action after its undo: it can't be redone any more
    await p.send({ type: 'deleteRows', rowids: [page.rowids[1]] });
    expect(await stashes()).toHaveLength(1);
    await p.send({ type: 'undo' });
    await p.send({ type: 'editCell', rowid: page.rowids[2], columnIndex: 1, value: 'x' });
    expect(await stashes()).toEqual([]);

    // saved and reloaded / the panel closed
    await p.send({ type: 'deleteRows', rowids: [page.rowids[3]] });
    await p.send({ type: 'deleteRows', rowids: [page.rowids[4]] });
    expect(await stashes()).toHaveLength(2);
    p.dispose();
    await flush(engine);
    expect(await stashes()).toEqual([]);
  });

  it('…and when it is pushed out of the history (100 actions)', async () => {
    const path = join(tmp, 'a.csv');
    writeFileSync(path, 'id,name\n' + Array.from({ length: 300 }, (_, i) => `${i},n${i}`).join('\n') + '\n');
    const { p } = await open(path);
    const page = (await p.fetchPage(0, 300))!;
    await p.send({ type: 'deleteRows', rowids: [page.rowids[0]] });
    for (let i = 1; i <= 100; i++) {
      await p.send({ type: 'editCell', rowid: page.rowids[i], columnIndex: 1, value: `e${i}` });
    }
    expect(await stashes()).toEqual([]);
  });

  it('a column whose type changed since (a number edited to text): the rows still come back', async () => {
    const path = join(tmp, 'a.csv');
    writeFileSync(path, 'id,score\n' + Array.from({ length: 20 }, (_, i) => `${i},${i * 10}`).join('\n') + '\n');
    const { p, table } = await open(path);
    const page = (await p.fetchPage(0, 20))!;
    await p.send({ type: 'deleteRows', rowids: [page.rowids[5], page.rowids[6]] });
    await p.send({ type: 'editCell', rowid: page.rowids[0], columnIndex: 1, value: 'n/a' }); // score becomes text
    await p.send({ type: 'undo' }); // the edit
    await p.send({ type: 'undo' }); // the delete
    expect(p.last('error')).toBeUndefined();
    const rows = (await engine.query(`SELECT CAST(id AS VARCHAR), CAST(score AS VARCHAR) FROM "${table}" ORDER BY "__duckcsv_row_pos"`)).rows;
    expect(rows.slice(4, 8)).toEqual([['4', '40'], ['5', '50'], ['6', '60'], ['7', '70']]);
  });
});
