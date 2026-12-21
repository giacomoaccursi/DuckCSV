/**
 * Integration tests: DuckCSV does not keep the files it reads open, and reads
 * a file it saved again correctly.
 *
 * DuckDB-WASM opens what it reads for reading and writing. A file left open
 * can't be removed with its folder on Windows, other programs (Excel) see it
 * as in use, and saving over it can fail. And DuckDB's file cache didn't
 * notice a file replaced by a save: a saved Parquet file failed to be read
 * again ("Invalid data").
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'fs';
import { execSync } from 'child_process';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { sqlPath } from '../helpers/sqlPath';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';

const extUri = vscode.Uri.file('/fake-extension');

/** Files this process has open whose path contains `needle` (lsof), or undefined without lsof. */
function openFiles(needle: string): string[] | undefined {
  try {
    return execSync(`lsof -p ${process.pid} -Fn`, { stdio: ['ignore', 'pipe', 'ignore'] }).toString()
      .split('\n').filter(line => line.startsWith('n') && line.includes(needle));
  } catch {
    return undefined;
  }
}
const hasLsof = process.platform !== 'win32' && openFiles('') !== undefined;

describe('Files read and saved by DuckCSV', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-handles-'));
    vi.spyOn(vscode.window as any, 'showWarningMessage').mockImplementation(async () => undefined);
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

  it.skipIf(!hasLsof)('no file is left open after loading, sorting, editing and saving', async () => {
    const csv = join(tmp, 'kept.csv');
    writeFileSync(csv, 'id,name\n1,Ann\n2,Bob\n');
    const p = await open(csv);
    // (the file is read once more, in the background, for what DuckDB's reading forgets, see csvFidelity)
    await vi.waitFor(() => expect(openFiles('kept.csv')).toEqual([]));
    await p.send({ type: 'sort', columnIndex: 1, direction: 'desc' });
    const page = (await p.fetchPage(0, 10))!;
    await p.send({ type: 'editCell', rowid: page.rowids[0], columnIndex: 1, value: 'Zed' });
    await p.send({ type: 'save' });
    expect(openFiles('kept.csv')).toEqual([]);

    const pq = join(tmp, 'kept.parquet');
    await engine.query(`COPY (SELECT 1 AS a) TO '${sqlPath(pq)}' (FORMAT PARQUET)`);
    await open(pq);
    expect(openFiles('kept.parquet')).toEqual([]);
  });

  // DuckDB-WASM knows a file by the name a query used — forward slashes on
  // Windows: dropping it by its Windows name (backslashes) did nothing there.
  // Elsewhere that name is simulated, "/" written "\".
  it('a file dropped by its Windows name is closed, and read again as it is now', async () => {
    const path = join(tmp, 'again.parquet');
    const replaceWith = async (rows: number) => {
      const next = join(tmp, `next-${rows}.parquet`);
      await engine.query(`COPY (SELECT range AS i FROM range(${rows})) TO '${sqlPath(next)}' (FORMAT PARQUET)`);
      renameSync(next, path);
    };
    const rows = async () => Number((await engine.query(`SELECT count(*) FROM read_parquet('${sqlPath(path)}')`)).rows[0][0]);
    const windowsName = process.platform === 'win32' ? path : path.replace(/\//g, '\\');

    await replaceWith(3);
    expect(await rows()).toBe(3);
    await engine.dropFile(windowsName);
    if (hasLsof) { expect(openFiles('again.parquet')).toEqual([]); }
    await replaceWith(5);
    expect(await rows()).toBe(5);
  });

  // A query of the user's may read the file itself (SELECT * FROM 'data.parquet'):
  // DuckDB then had it open — on Windows saving could not replace it ("in use
  // by another program": DuckCSV itself), and the next such query could read
  // what DuckDB kept of the old file
  for (const format of ['parquet', 'csv']) {
    it(`a ${format} file a query read directly: saved, not left open, read again as saved`, async () => {
      const path = join(tmp, `direct.${format}`);
      await engine.query(`COPY (SELECT 1 AS id, 'a' AS note UNION ALL SELECT 2, 'b') TO '${sqlPath(path)}' (FORMAT ${format})`);
      const p = await open(path);
      const read = async () => (await engine.query(`SELECT note FROM '${sqlPath(path)}' ORDER BY id`)).rows.map(r => r[0]);
      expect(await read()).toEqual(['a', 'b']);
      const page = (await p.fetchPage(0, 10))!;
      await p.send({ type: 'editCell', rowid: page.rowids[0], columnIndex: 1, value: 'saved' });
      p.clearMessages();
      await p.send({ type: 'save' });
      expect(p.last('saveFailed')).toBeUndefined();
      if (hasLsof) { expect(openFiles(`direct.${format}`)).toEqual([]); }
      expect(await read()).toEqual(['saved', 'b']);
    });
  }

  it('a Parquet file saved by DuckCSV is read again by the same engine', async () => {
    const pq = join(tmp, 'data.parquet');
    await engine.query(`COPY (SELECT 1 AS id, 'a' AS note UNION ALL SELECT 2, 'b') TO '${sqlPath(pq)}' (FORMAT PARQUET)`);
    const p = await open(pq);
    const page = (await p.fetchPage(0, 10))!;
    await p.send({ type: 'editCell', rowid: page.rowids[0], columnIndex: 1, value: 'saved' });
    await p.send({ type: 'save' });
    expect(p.last('error')).toBeUndefined();
    const again = await engine.query(`SELECT note FROM read_parquet('${sqlPath(pq)}') ORDER BY id`);
    expect(again.rows.map(r => r[0])).toEqual(['saved', 'b']);
  });
});
