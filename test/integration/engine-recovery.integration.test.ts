/**
 * Integration tests: DuckDbEngine lifecycle and TableManager name allocation,
 * using the real worker.
 *
 *  - worker crash / cancel recovery (no hanging queries)
 *  - restart notifications for panels
 *  - dropFile() clears DuckDB's file cache without restarting
 *  - table names unique across every TableManager on the same engine
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine } from '../helpers/realEngine';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { TableManager } from '../../src/services/TableManager';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * Resolve/reject with the promise, or reject with 'TIMEOUT' if it hangs.
 * Generous: restarting the worker takes seconds when the machine is busy.
 */
function withTimeout<T>(p: Promise<T>, ms = 20_000): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error('TIMEOUT')), ms)),
  ]);
}

/** Kill the current worker the way a WASM crash / OOM would (not via cancel()). */
async function crashWorker(engine: DuckDbEngine): Promise<void> {
  const worker = (engine as any).worker;
  expect(worker).toBeTruthy();
  await worker.terminate();
  // Let the 'exit' event reach the engine
  await new Promise(r => setTimeout(r, 50));
}

describe('DuckDbEngine recovery', () => {
  let engine: DuckDbEngine;

  beforeEach(() => { engine = createRealEngine(); });
  afterEach(() => { engine.dispose(); });

  it('a worker crash rejects queries in flight instead of hanging', async () => {
    await engine.query('SELECT 1');
    const slow = engine.query('SELECT sum(hash(range)) FROM range(400000000)');
    // Capture the outcome right away (it settles while we wait for the crash)
    const outcome = withTimeout(slow).then(() => 'resolved', (e: Error) => e.message);
    await new Promise(r => setTimeout(r, 20));
    await crashWorker(engine);

    expect(await outcome).toMatch(/stopped unexpectedly/i);
  });

  it('works again after a crash', async () => {
    await engine.query('SELECT 1');
    await crashWorker(engine);

    const r = await withTimeout(engine.query('SELECT 42'));
    expect(r.rows).toEqual([['42']]);
  });

  it('cancel() before any worker exists does not break later crash recovery', async () => {
    engine.cancel();
    await engine.query('SELECT 1');
    await crashWorker(engine);

    const r = await withTimeout(engine.query('SELECT 2'));
    expect(r.rows).toEqual([['2']]);
  });

  it('a query sent just before cancel() is cancelled, never sent to the new worker', async () => {
    await engine.query('SELECT 1');
    const before = engine.query('SELECT 2'); // still waiting for the (ready) worker
    engine.cancel();
    const after = engine.query('SELECT 3'); // starts a new worker
    await expect(withTimeout(before)).rejects.toThrow(/cancelled/i);
    expect((await withTimeout(after)).rows).toEqual([['3']]);
  });

  it('cancel() rejects running queries and the engine works afterwards', async () => {
    await engine.query('SELECT 1');
    const slow = engine.query('SELECT sum(hash(range)) FROM range(400000000)');
    await new Promise(r => setTimeout(r, 20));
    engine.cancel();

    await expect(withTimeout(slow)).rejects.toThrow(/cancelled/i);
    const r = await withTimeout(engine.query('SELECT 3'));
    expect(r.rows).toEqual([['3']]);
  });

  it('notifies restart listeners on cancel and on crash, not on dispose', async () => {
    const reasons: string[] = [];
    engine.onDidRestart(reason => reasons.push(reason));

    await engine.query('SELECT 1');
    engine.cancel();
    expect(reasons).toEqual(['cancelled']);

    await engine.query('SELECT 1');
    await crashWorker(engine);
    expect(reasons).toEqual(['cancelled', 'crashed']);

    await engine.query('SELECT 1');
    engine.dispose();
    expect(reasons).toEqual(['cancelled', 'crashed']);
  });

  it('does not notify when cancel() is called with no worker running', async () => {
    const reasons: string[] = [];
    engine.onDidRestart(reason => reasons.push(reason));
    engine.cancel();
    expect(reasons).toEqual([]);
  });

  it('restart listeners can be disposed', async () => {
    const reasons: string[] = [];
    const sub = engine.onDidRestart(reason => reasons.push(reason));
    sub.dispose();
    await engine.query('SELECT 1');
    engine.cancel();
    expect(reasons).toEqual([]);
  });
});

describe('DuckDbEngine.dropFile (file cache)', () => {
  let engine: DuckDbEngine;
  let tmp: string;

  beforeEach(() => {
    engine = createRealEngine();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-dropfile-'));
  });
  afterEach(() => {
    engine.dispose();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  for (const name of ['plain.csv', 'with (parens) [and brackets] {braces}.csv', "quote's.csv"]) {
    it(`TableManager re-reads a changed file without restarting: ${name}`, async () => {
      const path = join(tmp, name);
      const tm = new TableManager(engine);
      const reasons: string[] = [];
      engine.onDidRestart(r => reasons.push(r));

      writeFileSync(path, 'a,b\n1,old\n');
      const meta = await tm.loadTable(vscode.Uri.file(path) as any);
      writeFileSync(path, 'a,b\n1,new\n2,more\n');
      await tm.loadTable(vscode.Uri.file(path) as any, meta.name);

      const r = await engine.query(`SELECT CAST(a AS VARCHAR), b FROM "${meta.name}" ORDER BY a`);
      expect(r.rows).toEqual([['1', 'new'], ['2', 'more']]);
      expect(reasons).toEqual([]);
    });
  }

  it('dropFile on a file never opened is harmless', async () => {
    await expect(engine.dropFile(join(tmp, 'never-opened.csv'))).resolves.toBeUndefined();
    const r = await engine.query('SELECT 1');
    expect(r.rows).toEqual([['1']]);
  });
});

describe('TableManager name allocation across panels', () => {
  let engine: DuckDbEngine;
  let tmp: string;

  beforeEach(() => {
    engine = createRealEngine();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-names-'));
  });
  afterEach(() => {
    engine.dispose();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  function csv(name: string, content: string) {
    const p = join(tmp, name);
    writeFileSync(p, content);
    return vscode.Uri.file(p) as any;
  }

  it('two managers asking for the same name get different tables', async () => {
    const tm1 = new TableManager(engine);
    const tm2 = new TableManager(engine);
    const m1 = await tm1.loadTable(csv('x1.csv', 'v\none\n'), 'data');
    const m2 = await tm2.loadTable(csv('x2.csv', 'v\ntwo\n'), 'data');

    expect(m1.name).toBe('data');
    expect(m2.name).toBe('data_2');
    expect((await engine.query(`SELECT v FROM "data"`)).rows).toEqual([['one']]);
    expect((await engine.query(`SELECT v FROM "data_2"`)).rows).toEqual([['two']]);
  });

  it('derived names avoid tables owned by other managers', async () => {
    const tm1 = new TableManager(engine);
    const tm2 = new TableManager(engine);
    const uri = csv('people.csv', 'v\n1\n');
    expect((await tm1.loadTable(uri)).name).toBe('people');
    expect((await tm2.loadTable(uri)).name).toBe('people_2');
  });

  it('a manager reloading its own table keeps the name', async () => {
    const tm = new TableManager(engine);
    const uri = csv('people.csv', 'v\n1\n');
    const m1 = await tm.loadTable(uri);
    const m2 = await tm.loadTable(uri, m1.name);
    expect(m2.name).toBe(m1.name);
    expect(tm.getLoadedTables()).toHaveLength(1);
  });

  it('dropping a table frees its name', async () => {
    const tm1 = new TableManager(engine);
    const tm2 = new TableManager(engine);
    const uri = csv('people.csv', 'v\n1\n');
    const m1 = await tm1.loadTable(uri);
    await tm1.dropTable(m1.name);
    expect((await tm2.loadTable(uri)).name).toBe('people');
  });

  it('dropAllTables frees every name', async () => {
    const tm1 = new TableManager(engine);
    const tm2 = new TableManager(engine);
    await tm1.loadTable(csv('a.csv', 'v\n1\n'));
    await tm1.loadTable(csv('b.csv', 'v\n1\n'));
    await tm1.dropAllTables();
    expect((await tm2.loadTable(csv('a.csv', 'v\n1\n'))).name).toBe('a');
    expect((await tm2.loadTable(csv('b.csv', 'v\n1\n'))).name).toBe('b');
  });

  it('registered tables (query results) reserve their names too', async () => {
    const tm1 = new TableManager(engine);
    const tm2 = new TableManager(engine);
    await engine.query(`CREATE TABLE "people" AS SELECT 1 AS v`);
    tm1.registerTable({
      name: 'people', filePath: '', delimiter: 'Comma', delimiterChar: ',',
      headers: ['v'], columnTypes: ['INTEGER'], originalTypes: ['INTEGER'], rowCount: 1,
    });
    expect((await tm2.loadTable(csv('people.csv', 'v\n9\n'))).name).toBe('people_2');
    tm1.unregisterTable('people');
    expect((await engine.query(`SELECT v FROM "people"`)).rows).toEqual([['1']]);
  });

  it('separate engines do not share names', async () => {
    const other = createRealEngine();
    try {
      const tm1 = new TableManager(engine);
      const tm2 = new TableManager(other);
      const uri = csv('people.csv', 'v\n1\n');
      expect((await tm1.loadTable(uri)).name).toBe('people');
      expect((await tm2.loadTable(uri)).name).toBe('people');
    } finally {
      other.dispose();
    }
  });
});
