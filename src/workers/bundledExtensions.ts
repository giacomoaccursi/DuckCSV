/**
 * Bundled DuckDB extensions (json, parquet, icu) — no downloads at runtime.
 *
 * How DuckDB-WASM loads an extension under Node: it derives a cache path from
 * the extension URL,
 *   <os.homedir()>/.duckdb/extensions/<host>/<version>/<platform>/<name>.duckdb_extension.wasm
 * reads that file if it exists, and otherwise downloads it (hanging forever if
 * the download fails, e.g. offline).
 *
 * So we copy the extensions shipped in the VSIX into a PRIVATE cache directory
 * (the extension's global storage) and make os.homedir() point there — only
 * inside the DuckDB worker thread. DuckDB then finds every bundled extension on
 * disk, never contacts the network for them, and nothing is written to the
 * user's ~/.duckdb.
 *
 * NOTE: this relies on DuckDB-WASM internals (the cache path layout). Tests in
 * test/integration/bundled-extensions.integration.test.ts pin that behavior.
 */

import { createHash, randomBytes } from 'crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'fs';
import { join } from 'path';

export const DEFAULT_EXTENSION_REPOSITORY = 'https://extensions.duckdb.org';

export interface SeedOptions {
  /** Directory with the bundled files: <bundledDir>/<version>/<platform>/<name>.duckdb_extension.wasm */
  bundledDir: string;
  /** Private directory that will act as the worker's home directory. */
  cacheHome: string;
  /** Extension repository DuckDB will use (its host is part of the cache path). */
  repository?: string;
}

/** Cache directory DuckDB-WASM uses for a repository, version and platform. */
export function cacheDirFor(cacheHome: string, repository: string, version: string, platform: string): string {
  return join(cacheHome, '.duckdb', 'extensions', new URL(repository).host, version, platform);
}

function sameContent(a: string, b: string): boolean {
  const hash = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');
  return hash(a) === hash(b);
}

const RENAME_RETRY_DELAYS_MS = [20, 50, 100, 200, 400];

/**
 * rename(tmp, target), for a target other windows may be writing or reading
 * at the same moment: Windows refuses to replace it then (EPERM) — and that
 * window fell back to downloading the extensions (failing offline). Done if
 * the target meanwhile holds the right content, otherwise tried again.
 */
function replaceSharedFile(tmp: string, target: string, source: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(tmp, target);
      return;
    } catch (err) {
      try { if (sameContent(source, target)) { return; } } catch { /* being replaced */ }
      if (attempt >= RENAME_RETRY_DELAYS_MS.length) { throw err; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_RETRY_DELAYS_MS[attempt]);
    }
  }
}

/** Names of the bundled extensions (e.g. "json") found in `bundledDir`. */
export function bundledExtensionNames(bundledDir: string): string[] {
  if (!existsSync(bundledDir)) { return []; }
  const names = new Set<string>();
  for (const version of readdirSync(bundledDir)) {
    for (const platform of readdirSync(join(bundledDir, version))) {
      for (const file of readdirSync(join(bundledDir, version, platform))) {
        if (file.endsWith('.duckdb_extension.wasm')) { names.add(file.replace('.duckdb_extension.wasm', '')); }
      }
    }
  }
  return [...names].sort();
}

/**
 * Copy bundled extensions into the private cache (only missing or different
 * files). Returns the number of extension files available in the cache.
 */
export function seedExtensionCache({ bundledDir, cacheHome, repository = DEFAULT_EXTENSION_REPOSITORY }: SeedOptions): number {
  if (!existsSync(bundledDir)) { return 0; }
  let available = 0;

  for (const version of readdirSync(bundledDir)) {
    const versionDir = join(bundledDir, version);
    for (const platform of readdirSync(versionDir)) {
      const sourceDir = join(versionDir, platform);
      const targetDir = cacheDirFor(cacheHome, repository, version, platform);
      mkdirSync(targetDir, { recursive: true });

      for (const file of readdirSync(sourceDir)) {
        if (!file.endsWith('.duckdb_extension.wasm')) { continue; }
        const source = join(sourceDir, file);
        const target = join(targetDir, file);
        if (!existsSync(target) || !sameContent(source, target)) {
          // Unique temp name: several VS Code windows (extension hosts) share
          // the same global storage and may seed it at the same time.
          const tmp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
          try {
            copyFileSync(source, tmp);
            replaceSharedFile(tmp, target, source); // atomic: readers see the old or the new file, never a partial one
          } finally {
            rmSync(tmp, { force: true });
          }
        }
        available++;
      }
    }
  }
  return available;
}
