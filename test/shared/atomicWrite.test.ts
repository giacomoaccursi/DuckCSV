/**
 * Atomic save when another program holds the file (Windows).
 *
 * On Windows, replacing a file fails while another program has it open
 * without sharing it (Excel with a CSV open), and fails for a moment while an
 * antivirus or the search indexer reads a new file. The rename is retried a
 * few times; if it keeps failing, the error says what to do, the original is
 * untouched and no temporary file is left.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';

/** How many of the next renames fail, and with which code. */
const failing = { count: 0, code: 'EPERM', calls: 0 };

vi.mock('fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs/promises')>();
  return {
    ...real,
    rename: async (from: string, to: string) => {
      failing.calls++;
      if (failing.count > 0) {
        failing.count--;
        throw Object.assign(new Error(`${failing.code}: operation not permitted, rename '${from}' -> '${to}'`), { code: failing.code });
      }
      return real.rename(from, to);
    },
  };
});

const { writeFileAtomic } = await import('../../src/shared/atomicWrite');

describe('Saving over a file another program holds', () => {
  let tmp: string;
  let path: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-held-'));
    path = join(tmp, 'data.csv');
    writeFileSync(path, 'old\n');
    failing.count = 0;
    failing.calls = 0;
  });

  afterEach(() => { rmSync(tmp, { recursive: true, force: true, maxRetries: 10 }); });

  const save = () => writeFileAtomic(path, write => write('new\n'));

  for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
    it(`a moment of ${code} (antivirus, indexer) is retried and the save succeeds`, async () => {
      failing.code = code;
      failing.count = 3;
      await save();
      expect(readFileSync(path, 'utf8')).toBe('new\n');
      expect(failing.calls).toBe(4);
      expect(readdirSync(tmp)).toEqual(['data.csv']);
    });
  }

  it('a file kept open elsewhere: a clear error, the original intact, no temporary file', async () => {
    failing.code = 'EBUSY';
    failing.count = 1000;
    await expect(save()).rejects.toThrow(/data\.csv.*(open|in use).*another program.*close/i);
    expect(readFileSync(path, 'utf8')).toBe('old\n');
    expect(readdirSync(tmp)).toEqual(['data.csv']);
    expect(failing.calls).toBeLessThan(20); // gives up after a few tries
  });

  it('other errors are not retried', async () => {
    failing.code = 'ENOSPC';
    failing.count = 1;
    await expect(save()).rejects.toThrow(/ENOSPC/);
    expect(failing.calls).toBe(1);
    expect(readFileSync(path, 'utf8')).toBe('old\n');
  });
});
