import { realpath } from 'fs/promises';
import { resolve } from 'path';

/** Whether two paths are the same file (symlinks resolved). */
export async function samePath(a: string, b: string): Promise<boolean> {
  const real = (p: string) => realpath(p).catch(() => resolve(p));
  return (await real(a)) === (await real(b));
}
