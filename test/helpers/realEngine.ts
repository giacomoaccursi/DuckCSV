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

const ROOT = join(__dirname, '..', '..');

export const DUCKDB_DIST = join(ROOT, 'node_modules', '@duckdb', 'duckdb-wasm', 'dist');
export const WORKER_BUNDLE = join(ROOT, 'node_modules', '.cache', 'duckcsv-test', 'duckdb-worker.js');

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

/** Create a real DuckDbEngine backed by the bundled worker. */
export function createRealEngine(): DuckDbEngine {
  return new DuckDbEngine({ workerPath: bundleWorker(), wasmDir: DUCKDB_DIST });
}

/** Wait until every query queued so far on the worker has been processed. */
export async function flush(engine: DuckDbEngine): Promise<void> {
  await engine.query('SELECT 1');
}
