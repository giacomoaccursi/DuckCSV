/**
 * Integration tests: files whose name or folder contains characters DuckDB
 * would treat as glob patterns (* ? [ ] { } ( ) !) open, save and reload like
 * any other file.
 *
 * Also unit tests for shared/safeSourcePath.ts (alias fallbacks used on
 * systems without symlink rights, cleanup on errors).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { TableManager } from '../../src/services/TableManager';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';
import { AliasFs, needsSafeAlias, withSafeSourcePath } from '../../src/shared/safeSourcePath';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const extUri = vscode.Uri.file('/fake-extension');
// Windows doesn't allow * and ? in file names
const NAMES = [
  '{a,b}.csv', '{.csv', '}.csv', 'a*b.csv', '**.csv', 'what?.csv', '[1].csv', '(1).csv', '!bang.csv',
  "it's (1) [v2] {a,b} *.csv", 'dir{x}/f (1).csv', 'dir[1]/plain.csv', 'spaces and ünïcödé.csv',
].filter(name => process.platform !== 'win32' || !/[*?]/.test(name));
/**
 * Alias folders left behind that point at files under `root`. Other test files
 * running in parallel create their own aliases in the same temp folder, so
 * only aliases of this test's files are counted.
 */
function leftoverAliases(root: string): string[] {
  return readdirSync(tmpdir()).filter(f => f.startsWith('duckcsv-src-')).filter(dir => {
    try {
      return readdirSync(join(tmpdir(), dir)).some(entry => realpathSync(join(tmpdir(), dir, entry)).startsWith(realpathSync(root)));
    } catch {
      return false; // removed meanwhile
    }
  });
}

describe('File names with glob characters', () => {
  let engine: DuckDbEngine;
  let services: any;
  let created: FakeWebviewPanel[];
  let tmp: string;

  beforeEach(() => {
    engine = createRealEngine();
    services = { engine, queryHistory: new QueryHistoryService(fakeMemento()) };
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-names-'));
    vi.spyOn(vscode.window as any, 'showWarningMessage').mockImplementation(async () => undefined);
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  function file(rel: string, content: string): string {
    const path = join(tmp, rel);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, content);
    return path;
  }

  async function open(path: string): Promise<FakeWebviewPanel> {
    CsvPreviewPanel.createOrShow(extUri, services, vscode.Uri.file(path) as any, 1 as any);
    const p = created[created.length - 1];
    await p.send({ type: 'ready' });
    return p;
  }

  for (const name of NAMES) {
    it(`opens, saves and reloads: ${name}`, async () => {
      const path = file(name, 'id,name\n1,Alice\n2,Bob\n');
      const p = await open(path);
      expect(p.last('error'), JSON.stringify(p.last('error'))).toBeUndefined();
      expect((await p.fetchRows())).toEqual([['1', 'Alice'], ['2', 'Bob']]);

      // Save writes the real file
      const page = (await p.fetchPage(0, 10))!;
      await p.send({ type: 'editCell', rowid: page.rowids[0], columnIndex: 1, value: 'Zara' });
      await p.send({ type: 'save' });
      expect(readFileSync(path, 'utf8')).toBe('id,name\n1,Zara\n2,Bob\n');

      // A change on disk is picked up (no stale cache through the alias)
      writeFileSync(path, 'id,name\n1,Ann\n');
      const later = new Date(Date.now() + 60_000);
      utimesSync(path, later, later);
      await p.setVisible(true);
      expect((await p.fetchRows())).toEqual([['1', 'Ann']]);

      // Nothing left behind in the temp folder
      expect(leftoverAliases(tmp)).toEqual([]);
    });
  }

  it('a Parquet file with glob characters in its name opens', async () => {
    const tm = new TableManager(engine);
    await engine.query(`CREATE TABLE src AS SELECT 1 AS id, 'x' AS v`);
    const path = join(tmp, 'data {a,b} (1).parquet');
    writeFileSync(path, await engine.exportParquet('SELECT * FROM src'));
    const meta = await tm.loadTable(vscode.Uri.file(path) as any);
    const page = await tm.getDataPage(meta.name, { filters: {}, sort: { columnIndex: -1, direction: 'none' }, searchTerm: '', offset: 0, limit: 10 });
    expect(page.rows).toEqual([['1', 'x']]);
  });

  it('a file whose name looks like a pattern reads only that file (not its "matches")', async () => {
    // "{a,b}.csv" as a pattern would mean a.csv + b.csv
    file('a.csv', 'id,name\n100,from-a\n');
    file('b.csv', 'id,name\n200,from-b\n');
    const p = await open(file('{a,b}.csv', 'id,name\n1,literal\n'));
    expect((await p.fetchRows())).toEqual([['1', 'literal']]);
  });
});

describe('withSafeSourcePath', () => {
  function fakeFs(fail: { symlink?: boolean; link?: boolean; copy?: boolean } = {}) {
    const calls: string[] = [];
    const fs: AliasFs = {
      tmpdir: () => '/tmp-test',
      mkdtemp: async prefix => { calls.push('mkdtemp'); return `${prefix}XYZ`; },
      symlink: async () => { calls.push('symlink'); if (fail.symlink) { throw new Error('EPERM'); } },
      link: async () => { calls.push('link'); if (fail.link) { throw new Error('EXDEV'); } },
      copyFile: async () => { calls.push('copy'); if (fail.copy) { throw new Error('ENOSPC'); } },
      rm: async () => { calls.push('rm'); },
    };
    return { fs, calls };
  }

  it('plain paths are read directly (no alias, no temp folder)', async () => {
    const { fs, calls } = fakeFs();
    const seen = await withSafeSourcePath('/data/people.csv', async (p, kind) => [p, kind], fs);
    expect(seen).toEqual(['/data/people.csv', 'direct']);
    expect(calls).toEqual([]);
  });

  it('uses a symlink with a plain name, then removes the folder', async () => {
    const { fs, calls } = fakeFs();
    const seen = await withSafeSourcePath('/data/{a,b}.CSV', async (p, kind) => [p, kind], fs);
    expect(seen).toEqual([join('/tmp-test', 'duckcsv-src-XYZ', 'source.csv'), 'symlink']);
    expect(needsSafeAlias(seen[0] as string)).toBe(false);
    expect(calls).toEqual(['mkdtemp', 'symlink', 'rm']);
  });

  it('falls back to a hard link when symlinks are not allowed (Windows)', async () => {
    const { fs, calls } = fakeFs({ symlink: true });
    const kind = await withSafeSourcePath('/data/(1).csv', async (_p, k) => k, fs);
    expect(kind).toBe('hardlink');
    expect(calls).toEqual(['mkdtemp', 'symlink', 'link', 'rm']);
  });

  it('falls back to a copy when links are not possible (other volume)', async () => {
    const { fs, calls } = fakeFs({ symlink: true, link: true });
    const kind = await withSafeSourcePath('/data/(1).csv', async (_p, k) => k, fs);
    expect(kind).toBe('copy');
    expect(calls).toEqual(['mkdtemp', 'symlink', 'link', 'copy', 'rm']);
  });

  it('removes the folder when reading fails, and when even copying fails', async () => {
    const a = fakeFs();
    await expect(withSafeSourcePath('/d/{x}.csv', async () => { throw new Error('read failed'); }, a.fs)).rejects.toThrow('read failed');
    expect(a.calls.at(-1)).toBe('rm');

    const b = fakeFs({ symlink: true, link: true, copy: true });
    await expect(withSafeSourcePath('/d/{x}.csv', async () => 'never', b.fs)).rejects.toThrow('ENOSPC');
    expect(b.calls.at(-1)).toBe('rm');
  });

  it('recognizes every glob character', () => {
    for (const c of ['*', '?', '[', ']', '{', '}', '(', ')', '!']) { expect(needsSafeAlias(`/d/a${c}b.csv`)).toBe(true); }
    for (const p of ['/d/plain.csv', '/d/with spaces.csv', "/d/it's.csv", '/d/ünï-cödé_1.csv', 'C:\\Users\\me\\file.csv']) {
      expect(needsSafeAlias(p)).toBe(false);
    }
  });
});
