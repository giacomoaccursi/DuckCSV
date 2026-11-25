/**
 * Vitest global setup: make sure the bundled DuckDB extensions are present in
 * vendor/ (downloaded once, SHA-256 verified) before any test starts a worker.
 */

const { ensureDuckDbExtensions } = require('../scripts/fetch-duckdb-extensions.js');

export default async function setup(): Promise<void> {
  await ensureDuckDbExtensions();
}
