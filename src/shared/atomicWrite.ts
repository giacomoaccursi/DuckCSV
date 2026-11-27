/**
 * Atomic file writes: the content goes to a temporary file in the same folder,
 * which replaces the target with a single rename only once it is complete.
 * If anything fails, the original file is left exactly as it was and the
 * temporary file is removed.
 *
 *  - symlinks: the link's target is written (the link stays a link)
 *  - permissions: the original file mode (and owner/group, when allowed) is kept
 *  - read-only files are not overwritten (rename would bypass the mode)
 *  - every error is returned as a rejection (no stream 'error' events)
 */

import { constants } from 'fs';
import { access, chmod, chown, open, realpath, rename, rm, stat } from 'fs/promises';
import { randomBytes } from 'crypto';
import { basename, dirname, join } from 'path';

export type WriteChunk = (chunk: string | Uint8Array) => Promise<void>;

/**
 * Windows refuses to replace a file another program holds open without
 * sharing it (Excel with a CSV open) and, for a moment, one an antivirus or
 * the search indexer is reading: retry a few times (about 1.5 s in all).
 */
const RENAME_RETRY_DELAYS_MS = [50, 100, 200, 400, 750];
const HELD_ERROR_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

async function renameRetrying(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (!HELD_ERROR_CODES.has(code)) { throw err; }
      if (attempt >= RENAME_RETRY_DELAYS_MS.length) {
        throw new Error(
          `Cannot save "${basename(to)}": the file is in use by another program or can't be replaced (${code}). ` +
          'If it is open elsewhere (for example in Excel), close it there and save again.'
        );
      }
      await new Promise(resolve => setTimeout(resolve, RENAME_RETRY_DELAYS_MS[attempt]));
    }
  }
}

/**
 * Replace `targetPath` atomically with a file produced by `writeTemp`, which
 * receives the path of a not-yet-existing temporary file next to the target
 * and must create it (e.g. DuckDB's COPY TO).
 */
export async function replaceFileAtomic(targetPath: string, writeTemp: (tempPath: string) => Promise<void>): Promise<void> {
  // Write next to the real file when the path is a symlink
  const realTarget = await realpath(targetPath).catch(() => targetPath);
  const existing = await stat(realTarget).catch(() => undefined);

  if (existing) {
    try {
      await access(realTarget, constants.W_OK);
    } catch {
      throw new Error(`Cannot save "${basename(targetPath)}": the file is read-only.`);
    }
  }

  // Not ".tmp": DuckDB's COPY TO strips a ".tmp" suffix from the path it writes
  const tmp = join(dirname(realTarget), `.${basename(realTarget)}.duckcsv-${process.pid}-${randomBytes(6).toString('hex')}.part`);
  let renamed = false;
  try {
    await writeTemp(tmp);
    // Make the content durable before it replaces the original
    const handle = await open(tmp, 'r+');
    try { await handle.sync(); } finally { await handle.close(); }
    if (existing) {
      await chmod(tmp, existing.mode & 0o7777);
      // Keep owner/group when allowed (always a no-op for the file's own user)
      await chown(tmp, existing.uid, existing.gid).catch(() => { /* not permitted: keep ours */ });
    }
    await renameRetrying(tmp, realTarget);
    renamed = true;
  } finally {
    if (!renamed) {
      await rm(tmp, { force: true }).catch(() => { /* best effort */ });
      // DuckDB writes through its own "tmp_" sibling first
      await rm(join(dirname(tmp), `tmp_${basename(tmp)}`), { force: true }).catch(() => { /* best effort */ });
    }
  }
}

/** Atomic write of content produced in chunks by `produce`. */
export async function writeFileAtomic(targetPath: string, produce: (write: WriteChunk) => Promise<void>): Promise<void> {
  const existingMode = await realpath(targetPath).then(p => stat(p)).then(s => s.mode & 0o7777, () => 0o666);
  await replaceFileAtomic(targetPath, async tmp => {
    const handle = await open(tmp, 'wx', existingMode);
    try {
      // appendFile writes the whole chunk (write() may write only part of it)
      await produce(chunk => handle.appendFile(chunk));
    } finally {
      await handle.close();
    }
  });
}
