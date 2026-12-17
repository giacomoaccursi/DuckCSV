/**
 * Helpers to run tests against the REAL DuckDB worker (src/workers/duckdb-worker.ts).
 *
 * The worker source is bundled with esbuild into node_modules/.cache so that its
 * external '@duckdb/duckdb-wasm' require resolves from the project's node_modules.
 */

import { join } from 'path';
import { mkdirSync, renameSync } from 'fs';
import { buildSync } from 'esbuild';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { makeTempDir, removeTempDir } from './tempDirs';

const ROOT = join(__dirname, '..', '..');

export const DUCKDB_DIST = join(ROOT, 'node_modules', '@duckdb', 'duckdb-wasm', 'dist');
export const WORKER_BUNDLE = join(ROOT, 'node_modules', '.cache', 'duckcsv-test', 'duckdb-worker.js');
export const READER_BUNDLE = join(ROOT, 'node_modules', '.cache', 'duckcsv-test', 'table-reader.js');
export const NATIVE_BUNDLE = join(ROOT, 'node_modules', '.cache', 'duckcsv-test', 'duckdb-native.js');

/**
 * The engine the tests run on: DuckDB-WASM (default) or native DuckDB
 * (DUCKCSV_TEST_ENGINE=native). The whole suite runs on both in CI.
 */
export const TEST_ENGINE: 'wasm' | 'native' = process.env.DUCKCSV_TEST_ENGINE === 'native' ? 'native' : 'wasm';

/** Bundled extensions downloaded by test/globalSetup.ts (scripts/fetch-duckdb-extensions.js). */
export const EXTENSIONS_DIR = join(ROOT, 'vendor', 'duckdb-extensions');

/**
 * Repository used by every test engine: unreachable on purpose, so a test that
 * needs an extension we do not bundle fails (or hangs and times out) instead
 * of silently downloading it.
 */
export const OFFLINE_REPOSITORY = 'https://unreachable.invalid';

/** A fresh private extension cache directory (removed after the test file, see tempDirs.ts). */
export function tempCacheDir(): string {
  return makeTempDir('duckcsv-ext-cache-');
}

/**
 * Bundle with esbuild into `outfile`, replacing it whole: test files run
 * side by side, each bundling once, and a worker started from a file being
 * written would read part of it ("Unexpected end of input"; WASM's
 * "_malloc" of null).
 */
export function bundleTo(options: Parameters<typeof buildSync>[0] & { outfile: string }): void {
  mkdirSync(join(options.outfile, '..'), { recursive: true });
  const part = `${options.outfile}.${process.pid}.part`;
  buildSync({ ...options, outfile: part });
  // (Windows: replaced while another test file reads it, now and then refused at first)
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(part, options.outfile);
      return;
    } catch (error) {
      if (attempt >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) { throw error; }
      const until = Date.now() + 50;
      while (Date.now() < until) { /* wait a little */ }
    }
  }
}

let bundled = false;

/** Bundle the current worker source (once per test file). */
export function bundleWorker(): string {
  if (!bundled) {
    bundleTo({
      entryPoints: [join(ROOT, 'src', 'workers', 'duckdb-worker.ts')],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      outfile: WORKER_BUNDLE,
      external: ['@duckdb/duckdb-wasm'],
      logLevel: 'silent',
    });
    bundled = true;
  }
  return WORKER_BUNDLE;
}

let readerBundled = false;

/** Bundle the current source of the worker reading the files DuckDB doesn't (once per test file). */
export function bundleReader(): string {
  if (!readerBundled) {
    bundleTo({
      entryPoints: [join(ROOT, 'src', 'workers', 'table-reader.ts')],
      bundle: true, platform: 'node', format: 'cjs', outfile: READER_BUNDLE, logLevel: 'silent',
    });
    readerBundled = true;
  }
  return READER_BUNDLE;
}

let nativeBundled = false;

/** Bundle the current native process source (once per test file). */
export function bundleNative(): string {
  if (!nativeBundled) {
    bundleTo({
      entryPoints: [join(ROOT, 'src', 'workers', 'duckdb-native.ts')],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      outfile: NATIVE_BUNDLE,
      external: ['@duckdb/node-api'],
      logLevel: 'silent',
    });
    nativeBundled = true;
  }
  return NATIVE_BUNDLE;
}

/**
 * Create a real DuckDbEngine backed by the bundled worker (or native process,
 * see TEST_ENGINE), configured like the extension (bundled extensions +
 * private cache) but guaranteed offline.
 */
export function createRealEngine(options: Partial<ConstructorParameters<typeof DuckDbEngine>[0]> = {}): DuckDbEngine {
  // Its own cache directory unless the test passes one: removed with the engine
  const ownCache = options.cacheDir === undefined ? tempCacheDir() : undefined;
  const engine = new DuckDbEngine({
    kind: TEST_ENGINE,
    // Two threads each: test files run side by side, each with its engines
    ...(TEST_ENGINE === 'native' ? { nativePath: bundleNative(), threads: 2 } : {}),
    workerPath: bundleWorker(),
    readerPath: bundleReader(),
    wasmDir: DUCKDB_DIST,
    extensionsDir: EXTENSIONS_DIR,
    cacheDir: ownCache,
    extensionRepository: OFFLINE_REPOSITORY,
    ...options,
  });
  if (ownCache) {
    const dispose = engine.dispose.bind(engine);
    engine.dispose = () => { dispose(); removeTempDir(ownCache); };
  }
  return engine;
}

/**
 * Stop the engine's worker thread (DuckDB-WASM) or process (native) the way a
 * crash or running out of memory would, not via cancel(); returns once the
 * engine has seen it.
 */
export async function crashEngine(engine: DuckDbEngine): Promise<void> {
  const host = (engine as any).worker;
  if (!host) { throw new Error('no worker running'); }
  host.stop();
  for (const started = Date.now(); (engine as any).worker === host;) {
    if (Date.now() - started > 10_000) { throw new Error('the engine did not see its worker stop'); }
    await new Promise(r => setTimeout(r, 10));
  }
}

/** Wait until every query queued so far on the worker has been processed. */
export async function flush(engine: DuckDbEngine): Promise<void> {
  await engine.query('SELECT 1');
}
