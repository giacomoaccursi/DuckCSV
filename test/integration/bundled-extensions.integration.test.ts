/**
 * Integration tests: DuckDB extensions bundled with the VSIX.
 *
 * DuckDB-WASM downloads extensions (json, parquet, icu) on first use and hangs
 * forever when offline. DuckCSV ships them and serves them from a private
 * cache. These tests run with an UNREACHABLE extension repository, so any
 * attempt to download would fail/hang and be caught by the timeouts.
 */

import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';
import { join } from 'path';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { createHash } from 'crypto';
import { Worker } from 'worker_threads';
import { buildSync } from 'esbuild';
import * as vscode from 'vscode';
import { createRealEngine, EXTENSIONS_DIR, OFFLINE_REPOSITORY, tempCacheDir } from '../helpers/realEngine';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { TableManager } from '../../src/services/TableManager';
import { cacheDirFor, seedExtensionCache } from '../../src/workers/bundledExtensions';
import { sqlPath } from '../helpers/sqlPath';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const manifest = require('../../duckdb-extensions.json');
const ROOT = join(__dirname, '..', '..');
const EXTENSION_NAMES = Object.keys(manifest.extensions);

/** Reject instead of hanging: a download attempt would block the worker forever. */
function withTimeout<T>(p: Promise<T>, ms = 15_000): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error('TIMEOUT (download attempt?)')), ms)),
  ]);
}

// DuckDB-WASM writes relative COPY targets into the process working directory
// (the repository!): always write Parquet test files to a temp directory.
const PARQUET_DIR = mkdtempSync(join(tmpdir(), 'duckcsv-parquet-out-'));
afterAll(() => {
  rmSync(PARQUET_DIR, { recursive: true, force: true });
  // Guard: nothing must leak into the repository (it would end up in the VSIX)
  expect(readdirSync(ROOT).filter(f => f.endsWith('.parquet'))).toEqual([]);
});
const pq = (name: string) => join(PARQUET_DIR, `${name}.parquet`);

const engines: DuckDbEngine[] = [];
function engine(options: Parameters<typeof createRealEngine>[0] = {}): DuckDbEngine {
  // DuckDB-WASM's extensions (native DuckDB has them built in)
  const e = createRealEngine({ kind: 'wasm', ...options });
  engines.push(e);
  return e;
}

afterEach(() => {
  while (engines.length) { engines.pop()!.dispose(); }
});

/** Every file under a directory with size + mtime (to detect any write). */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(dir)) { return out; }
  const walk = (d: string) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, entry.name);
      const st = statSync(p);
      out[p] = entry.isDirectory() ? `dir ${st.mtimeMs}` : `${st.size} ${st.mtimeMs}`;
      if (entry.isDirectory()) { walk(p); }
    }
  };
  walk(dir);
  return out;
}

/** Use every bundled extension once. */
async function useAllExtensions(e: DuckDbEngine): Promise<void> {
  await withTimeout(e.query(`SELECT json_serialize_sql('SELECT 1')`));
  await withTimeout(e.query(`COPY (SELECT 1 AS x) TO '${sqlPath(pq('all'))}' (FORMAT PARQUET)`));
  await withTimeout(e.query(`SELECT CAST(x AS VARCHAR) FROM read_parquet('${sqlPath(pq('all'))}')`));
  await withTimeout(e.query(`SELECT timezone('Europe/Rome', TIMESTAMPTZ '2024-01-01 00:00:00+00')`));
}

describe('Bundled DuckDB extensions', () => {
  it('match the version and platform of the bundled DuckDB-WASM', async () => {
    const e = engine();
    const version = await e.query('PRAGMA version');
    const platform = await e.query('PRAGMA platform');
    expect(version.rows[0][0]).toBe(manifest.duckdbVersion);
    expect(platform.rows[0][0]).toBe(manifest.platform);
  });

  it('every extension in the manifest is present in vendor/', () => {
    for (const name of EXTENSION_NAMES) {
      const file = join(EXTENSIONS_DIR, manifest.duckdbVersion, manifest.platform, `${name}.duckdb_extension.wasm`);
      expect(existsSync(file), file).toBe(true);
    }
  });

  describe('offline (unreachable repository)', () => {
    it('json: json_serialize_sql works', async () => {
      const r = await withTimeout(engine().query(`SELECT json_serialize_sql('SELECT city FROM people') IS NOT NULL`));
      expect(r.rows).toEqual([['true']]);
    });

    it('parquet: write and read', async () => {
      const e = engine();
      await withTimeout(e.query(`COPY (SELECT 42 AS x) TO '${sqlPath(pq('offline'))}' (FORMAT PARQUET)`));
      const r = await withTimeout(e.query(`SELECT CAST(x AS VARCHAR) FROM read_parquet('${sqlPath(pq('offline'))}')`));
      expect(r.rows).toEqual([['42']]);
    });

    it('icu: time zone conversion', async () => {
      const r = await withTimeout(engine().query(
        `SELECT CAST(timezone('Europe/Rome', TIMESTAMPTZ '2024-07-01 10:00:00+00') AS VARCHAR)`
      ));
      expect(r.rows).toEqual([['2024-07-01 12:00:00']]);
    });

    it('all bundled extensions end up loaded from the private cache', async () => {
      const e = engine();
      await withTimeout(e.query(`SELECT json_serialize_sql('SELECT 1')`));
      await withTimeout(e.query(`COPY (SELECT 1 AS x) TO '${sqlPath(pq('l'))}' (FORMAT PARQUET)`));
      await withTimeout(e.query(`SELECT timezone('UTC', TIMESTAMPTZ '2024-01-01 00:00:00+00')`));
      const r = await e.query(
        `SELECT extension_name, loaded FROM duckdb_extensions() WHERE extension_name IN (${EXTENSION_NAMES.map(n => `'${n}'`).join(', ')}) ORDER BY 1`
      );
      expect(r.rows).toEqual([...EXTENSION_NAMES].sort().map(n => [n, 'true']));
    });

    it('TableManager opens a Parquet file', async () => {
      const e = engine();
      await e.query(`CREATE TABLE src AS SELECT * FROM (VALUES (1, 'Alice'), (2, 'Bob')) v(id, name)`);
      const bytes = await withTimeout(e.exportParquet('SELECT * FROM src'));
      const dir = mkdtempSync(join(tmpdir(), 'duckcsv-pq-'));
      try {
        const file = join(dir, 'people.parquet');
        writeFileSync(file, bytes);
        const tm = new TableManager(e);
        const meta = await withTimeout(tm.loadTable(vscode.Uri.file(file) as any));
        const page = await tm.getDataPage(meta.name, {
          filters: {}, sort: { columnIndex: -1, direction: 'none' }, searchTerm: '', offset: 0, limit: 10,
        });
        expect(page.rows).toEqual([['1', 'Alice'], ['2', 'Bob']]);
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
      }
    });
  });

  describe('extensions that are not bundled', () => {
    // No automatic downloads: DuckDB-WASM would block forever when offline
    it('fail at once with a clear error and DuckDB keeps working', async () => {
      const e = engine();
      // Start the worker first: "at once" is about the query, not the startup
      await withTimeout(e.query('SELECT 1'));
      for (const sql of [`SELECT * FROM read_xlsx('x.xlsx')`, `SELECT ST_Point(1, 2)`]) {
        await expect(withTimeout(e.query(sql), 10_000)).rejects.toThrow(/extension/i);
      }
      expect((await withTimeout(e.query('SELECT 42'))).rows).toEqual([['42']]);
    });

    it('do not prevent the bundled ones from working', async () => {
      const e = engine();
      // Start the worker first: "at once" is about the query, not the startup
      await withTimeout(e.query('SELECT 1'));
      await expect(withTimeout(e.query(`SELECT * FROM read_xlsx('x.xlsx')`), 10_000)).rejects.toThrow(/excel/i);
      expect((await withTimeout(e.query(`SELECT json_serialize_sql('SELECT 1') IS NOT NULL`))).rows).toEqual([['true']]);
      expect((await withTimeout(e.query(`SELECT CAST(timezone('UTC', TIMESTAMPTZ '2024-01-01 10:00:00+02') AS VARCHAR)`))).rows)
        .toEqual([['2024-01-01 08:00:00']]);
    });
  });

  describe('private cache', () => {
    it('is filled in the given cache directory', async () => {
      const cacheDir = tempCacheDir();
      const e = engine({ cacheDir });
      await withTimeout(e.query(`SELECT json_serialize_sql('SELECT 1')`));

      const dir = cacheDirFor(cacheDir, OFFLINE_REPOSITORY, manifest.duckdbVersion, manifest.platform);
      expect(readdirSync(dir).sort()).toEqual(EXTENSION_NAMES.map(n => `${n}.duckdb_extension.wasm`).sort());
      // DuckDB did not create anything else (e.g. download attempts for other hosts)
      expect(readdirSync(join(cacheDir, '.duckdb', 'extensions'))).toEqual([new URL(OFFLINE_REPOSITORY).host]);
    });

    it("the user's home directory is not used", async () => {
      const before = homedir();
      const e = engine();
      await withTimeout(e.query(`SELECT json_serialize_sql('SELECT 1')`));

      expect(homedir()).toBe(before); // the override is confined to the worker
      expect(existsSync(join(before, '.duckdb', 'extensions', new URL(OFFLINE_REPOSITORY).host))).toBe(false);
    });

    it("without bundled extensions either, the user's home directory is not used", async () => {
      // DuckDB tries to download the missing extension (it never answers
      // offline): where it would put it must be the private cache
      const e = engine({ extensionsDir: join(tmpdir(), 'duckcsv-no-such-extensions') });
      await withTimeout(e.query(`SELECT * FROM read_xlsx('x.xlsx')`), 3_000).catch(() => { /* hangs or fails: either way */ });
      expect(existsSync(join(homedir(), '.duckdb', 'extensions', new URL(OFFLINE_REPOSITORY).host))).toBe(false);
    });

    it('a corrupted cached extension is replaced', async () => {
      const cacheDir = tempCacheDir();
      const dir = cacheDirFor(cacheDir, OFFLINE_REPOSITORY, manifest.duckdbVersion, manifest.platform);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'json.duckdb_extension.wasm'), 'not a wasm file');

      const r = await withTimeout(engine({ cacheDir }).query(`SELECT json_serialize_sql('SELECT 1') IS NOT NULL`));
      expect(r.rows).toEqual([['true']]);
    });

    it('core queries still work when no bundled extensions are available', async () => {
      const r = await withTimeout(engine({ extensionsDir: join(tmpdir(), 'duckcsv-no-such-dir') }).query('SELECT 1 + 1'));
      expect(r.rows).toEqual([['2']]);
    });
  });

  describe('production configuration (default DuckDB repository)', () => {
    // As in extension.ts: no repository override, just a private cacheDir.
    // If DuckDB did not find a bundled extension it would download it and
    // (re)write the cached file: so the cache must stay byte-for-byte untouched.
    it('serves every extension from the cache without rewriting or adding files', async () => {
      const cacheDir = tempCacheDir();
      const e = engine({ cacheDir, extensionRepository: undefined });
      await e.query('SELECT 1'); // starts the worker and seeds the cache

      const seeded = snapshot(cacheDir);
      const dir = cacheDirFor(cacheDir, 'https://extensions.duckdb.org', manifest.duckdbVersion, manifest.platform);
      expect(readdirSync(dir).sort()).toEqual(EXTENSION_NAMES.map(n => `${n}.duckdb_extension.wasm`).sort());

      await useAllExtensions(e);

      expect(snapshot(cacheDir)).toEqual(seeded);
      const loaded = await e.query(`SELECT count(*) FROM duckdb_extensions() WHERE loaded AND extension_name IN (${EXTENSION_NAMES.map(n => `'${n}'`).join(', ')})`);
      expect(loaded.rows).toEqual([[String(EXTENSION_NAMES.length)]]);
    });

    it("leaves the user's ~/.duckdb exactly as it was", async () => {
      const userDuckDb = join(homedir(), '.duckdb');
      const before = snapshot(userDuckDb);
      const existedBefore = existsSync(userDuckDb);

      const e = engine({ extensionRepository: undefined });
      await useAllExtensions(e);
      e.dispose();

      expect(existsSync(userDuckDb)).toBe(existedBefore);
      expect(snapshot(userDuckDb)).toEqual(before);
    });
  });

  describe('fallback', () => {
    it('a cache directory that cannot be created does not break the engine', async () => {
      const blocker = join(tempCacheDir(), 'not-a-directory');
      writeFileSync(blocker, 'a file where the cache directory should be');

      // Core queries must work (extensions would fall back to DuckDB's default download)
      const r = await withTimeout(engine({ cacheDir: join(blocker, 'cache') }).query('SELECT 40 + 2'));
      expect(r.rows).toEqual([['42']]);
    });
  });

  describe('concurrent seeding (several VS Code windows share the storage)', () => {
    const bundle = join(ROOT, 'node_modules', '.cache', 'duckcsv-test', 'bundledExtensions.js');

    it('parallel seeds of the same cache never fail or leave corrupted/temporary files', async () => {
      buildSync({
        entryPoints: [join(ROOT, 'src', 'workers', 'bundledExtensions.ts')],
        bundle: true, platform: 'node', format: 'cjs', outfile: bundle, logLevel: 'silent',
      });
      const expected = Object.fromEntries(EXTENSION_NAMES.map(n => [
        `${n}.duckdb_extension.wasm`,
        createHash('sha256').update(readFileSync(join(EXTENSIONS_DIR, manifest.duckdbVersion, manifest.platform, `${n}.duckdb_extension.wasm`))).digest('hex'),
      ]));

      const WORKERS = 8;
      for (let round = 0; round < 10; round++) {
        const cacheHome = tempCacheDir();
        const gate = new Int32Array(new SharedArrayBuffer(4));
        const results = Array.from({ length: WORKERS }, () => new Promise<string>((resolve) => {
          const w = new Worker(`
            const { workerData, parentPort } = require('worker_threads');
            const { seedExtensionCache } = require(workerData.bundle);
            Atomics.wait(workerData.gate, 0, 0); // start all together
            try {
              seedExtensionCache({ bundledDir: workerData.bundledDir, cacheHome: workerData.cacheHome, repository: workerData.repository });
              parentPort.postMessage('ok');
            } catch (e) { parentPort.postMessage('ERROR ' + e.message); }
          `, { eval: true, workerData: { bundle, gate, bundledDir: EXTENSIONS_DIR, cacheHome, repository: OFFLINE_REPOSITORY } });
          w.once('message', (m: string) => { resolve(m); void w.terminate(); });
          w.once('error', (e: Error) => resolve('ERROR ' + e.message));
        }));
        await new Promise(r => setTimeout(r, 50)); // let every worker reach the gate
        Atomics.store(gate, 0, 1);
        Atomics.notify(gate, 0);

        expect(await Promise.all(results)).toEqual(Array(WORKERS).fill('ok'));
        const dir = cacheDirFor(cacheHome, OFFLINE_REPOSITORY, manifest.duckdbVersion, manifest.platform);
        expect(readdirSync(dir).sort()).toEqual(Object.keys(expected).sort()); // no *.tmp left behind
        for (const [f, hash] of Object.entries(expected)) {
          expect(createHash('sha256').update(readFileSync(join(dir, f))).digest('hex')).toBe(hash);
        }
      }
    });
  });

  describe('seedExtensionCache', () => {
    it('copies every bundled extension and is idempotent', () => {
      const cacheHome = tempCacheDir();
      const opts = { bundledDir: EXTENSIONS_DIR, cacheHome, repository: OFFLINE_REPOSITORY };
      expect(seedExtensionCache(opts)).toBe(EXTENSION_NAMES.length);

      const dir = cacheDirFor(cacheHome, OFFLINE_REPOSITORY, manifest.duckdbVersion, manifest.platform);
      const mtimes = readdirSync(dir).map(f => statSync(join(dir, f)).mtimeMs);
      expect(seedExtensionCache(opts)).toBe(EXTENSION_NAMES.length);
      expect(readdirSync(dir).map(f => statSync(join(dir, f)).mtimeMs)).toEqual(mtimes);

      for (const name of EXTENSION_NAMES) {
        const copied = readFileSync(join(dir, `${name}.duckdb_extension.wasm`));
        const original = readFileSync(join(EXTENSIONS_DIR, manifest.duckdbVersion, manifest.platform, `${name}.duckdb_extension.wasm`));
        expect(copied.equals(original)).toBe(true);
      }
    });

    it('returns 0 when the bundled directory does not exist', () => {
      expect(seedExtensionCache({ bundledDir: join(tmpdir(), 'duckcsv-missing'), cacheHome: tempCacheDir() })).toBe(0);
    });

    it('uses the default DuckDB repository host when none is given', () => {
      const cacheHome = tempCacheDir();
      seedExtensionCache({ bundledDir: EXTENSIONS_DIR, cacheHome });
      expect(readdirSync(join(cacheHome, '.duckdb', 'extensions'))).toEqual(['extensions.duckdb.org']);
    });
  });

  // Runs when the production bundle exists (CI runs `npm run compile` before tests):
  // proves the webpack-bundled worker serves extensions offline too.
  describe.runIf(existsSync(join(ROOT, 'dist', 'duckdb-worker.js')) && existsSync(join(ROOT, 'dist', 'extensions')))(
    'production bundle (dist/)', () => {
      it('serves the bundled extensions offline', async () => {
        const dist = join(ROOT, 'dist');
        const e = engine({ workerPath: join(dist, 'duckdb-worker.js'), wasmDir: dist, extensionsDir: join(dist, 'extensions') });
        const r = await withTimeout(e.query(`SELECT json_serialize_sql('SELECT 1') IS NOT NULL`));
        expect(r.rows).toEqual([['true']]);
        await withTimeout(e.query(`COPY (SELECT 1 AS x) TO '${sqlPath(pq('d'))}' (FORMAT PARQUET)`));
      });
    }
  );
});
