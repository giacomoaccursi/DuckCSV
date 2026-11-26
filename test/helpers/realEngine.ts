/**
 * Helpers to run tests against the REAL DuckDB worker (src/workers/duckdb-worker.ts).
 *
 * The worker source is bundled with esbuild into node_modules/.cache so that its
 * external '@duckdb/duckdb-wasm' require resolves from the project's node_modules.
 */

import { join } from 'path';
import { mkdirSync } from 'fs';
import { buildSync } from 'esbuild';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { makeTempDir, removeTempDir } from './tempDirs';

const ROOT = join(__dirname, '..', '..');

export const DUCKDB_DIST = join(ROOT, 'node_modules', '@duckdb', 'duckdb-wasm', 'dist');
export const WORKER_BUNDLE = join(ROOT, 'node_modules', '.cache', 'duckcsv-test', 'duckdb-worker.js');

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

let bundled = false;

/** Bundle the current worker source (once per test file). */
export function bundleWorker(): string {
  if (!bundled) {
    mkdirSync(join(WORKER_BUNDLE, '..'), { recursive: true });
    buildSync({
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

/**
 * Create a real DuckDbEngine backed by the bundled worker, configured like the
 * extension (bundled extensions + private cache) but guaranteed offline.
 */
export function createRealEngine(options: Partial<ConstructorParameters<typeof DuckDbEngine>[0]> = {}): DuckDbEngine {
  // Its own cache directory unless the test passes one: removed with the engine
  const ownCache = options.cacheDir === undefined ? tempCacheDir() : undefined;
  const engine = new DuckDbEngine({
    workerPath: bundleWorker(),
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

/** Wait until every query queued so far on the worker has been processed. */
export async function flush(engine: DuckDbEngine): Promise<void> {
  await engine.query('SELECT 1');
}
