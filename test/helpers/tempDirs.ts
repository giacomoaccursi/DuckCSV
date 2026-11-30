/**
 * Temporary directories made by test helpers, removed after each test file
 * (test/setupTempDirs.ts) and when an engine that owns one is disposed.
 * A process 'exit' hook is not enough: vitest's workers may never emit it,
 * and each extension cache holds ~10 MB (tens of GB over many runs).
 */

import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

const dirs = new Set<string>();

export function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.add(dir);
  return dir;
}

/**
 * Remove now; still removed again after the test file (a worker shutting down may write late).
 *
 * Test folders are removed with `maxRetries`: engine.dispose() doesn't wait
 * for the worker to exit, and on Windows a file it still has open can't be
 * removed with its folder (ENOTEMPTY) until it has.
 */
export function removeTempDir(dir: string): void {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 10 }); } catch { /* ignore */ }
}

export function removeAllTempDirs(): void {
  for (const dir of dirs) { removeTempDir(dir); }
  dirs.clear();
}

process.on('exit', removeAllTempDirs);
