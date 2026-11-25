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

export async function writeFileAtomic(targetPath: string, produce: (write: WriteChunk) => Promise<void>): Promise<void> {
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

  const tmp = join(dirname(realTarget), `.${basename(realTarget)}.duckcsv-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  const handle = await open(tmp, 'wx', existing ? existing.mode & 0o7777 : 0o666);
  let renamed = false;
  try {
    // appendFile writes the whole chunk (write() may write only part of it)
    await produce(chunk => handle.appendFile(chunk));
    await handle.sync();
    await handle.close();
    if (existing) {
      await chmod(tmp, existing.mode & 0o7777);
      // Keep owner/group when allowed (always a no-op for the file's own user)
      await chown(tmp, existing.uid, existing.gid).catch(() => { /* not permitted: keep ours */ });
    }
    await rename(tmp, realTarget);
    renamed = true;
  } finally {
    if (!renamed) {
      await handle.close().catch(() => { /* already closed */ });
      await rm(tmp, { force: true }).catch(() => { /* best effort */ });
    }
  }
}
