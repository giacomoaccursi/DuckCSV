/**
 * Safe source paths for DuckDB.
 *
 * DuckDB treats paths as glob patterns: characters such as * ? [ ] { } ( ) !
 * in a file or folder name make it look for other files ("{a,b}.csv" means
 * "a.csv or b.csv"), or fail. Escaping is not reliable across these
 * characters, so a path that contains any of them is read through an alias
 * with a plain name in a private temporary folder:
 *   1. a symbolic link (no copy),
 *   2. else a hard link (Windows without symlink rights, same volume),
 *   3. else a copy of the file.
 * The temporary folder is always removed once DuckDB has read the file.
 *
 * With `copy: true` the file is always read through a private copy that can
 * be written: DuckDB-WASM opens what it reads for reading and writing, which
 * fails for read-only files (and, on Windows, files open in Excel).
 */

import { chmod, copyFile, link, mkdtemp, rm, symlink } from 'fs/promises';
import { tmpdir } from 'os';
import { extname, join } from 'path';

const GLOB_CHARS = /[*?[\]{}()!]/;

/** Whether DuckDB could interpret `path` as a pattern. */
export function needsSafeAlias(path: string): boolean {
  return GLOB_CHARS.test(path);
}

export interface AliasFs {
  mkdtemp(prefix: string): Promise<string>;
  symlink(target: string, path: string): Promise<void>;
  link(existing: string, path: string): Promise<void>;
  copyFile(src: string, dest: string): Promise<void>;
  rm(path: string, options: { recursive: boolean; force: boolean }): Promise<void>;
  chmod(path: string, mode: number): Promise<void>;
  tmpdir(): string;
}

const nodeFs: AliasFs = { mkdtemp, symlink, link, copyFile, rm, chmod, tmpdir };

export type AliasKind = 'direct' | 'symlink' | 'hardlink' | 'copy';

/**
 * Run `read` with a path DuckDB reads literally: `realPath` itself when it is
 * safe, otherwise a temporary alias (removed afterwards, even on errors).
 */
export async function withSafeSourcePath<T>(
  realPath: string,
  read: (path: string, kind: AliasKind) => Promise<T>,
  fs: AliasFs = nodeFs,
  options: { copy?: boolean } = {},
): Promise<T> {
  if (!options.copy && !needsSafeAlias(realPath)) { return read(realPath, 'direct'); }

  const dir = await fs.mkdtemp(join(fs.tmpdir(), 'duckcsv-src-'));
  const alias = join(dir, `source${extname(realPath).toLowerCase().replace(GLOB_CHARS, '')}`);
  try {
    let kind: AliasKind = 'symlink';
    if (options.copy) {
      await fs.copyFile(realPath, alias);
      await fs.chmod(alias, 0o600); // a copy of a read-only file is read-only too
      kind = 'copy';
    } else {
      try {
        await fs.symlink(realPath, alias);
      } catch {
        try {
          await fs.link(realPath, alias);
          kind = 'hardlink';
        } catch {
          await fs.copyFile(realPath, alias);
          kind = 'copy';
        }
      }
    }
    return await read(alias, kind);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => { /* best effort */ });
  }
}
