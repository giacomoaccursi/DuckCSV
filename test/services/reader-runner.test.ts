/**
 * A reader of SQLite and Excel files runs in a worker of its own, which
 * ends as soon as it has sent its answer: an answer that comes after the
 * worker ended is still the answer (CI, and a busy machine, saw "its reader
 * stopped": the main thread, where DuckDB WASM runs, busy past a short
 * wait); a reader that ended well is waited for, only one that ended
 * otherwise without an answer has stopped. The order the two arrive in
 * can't be forced here: these tests check what each case gives.
 */

import { describe, it, expect } from 'vitest';
import { writeFileSync } from 'fs';
import { join } from 'path';
import { makeTempDir } from '../helpers/tempDirs';
import { runReader } from '../../src/services/tableFileSource';

function reader(code: string): string {
  const file = join(makeTempDir('reader-'), 'reader.js');
  writeFileSync(file, `const { parentPort } = require('worker_threads');\n${code}\n`);
  return file;
}

const request = { action: 'list' as const, kind: 'excel' as const, path: '/data/book.xlsx' };

describe('runReader', () => {
  it('takes the answer of a reader that ends at once', async () => {
    for (let i = 0; i < 20; i++) {
      await expect(runReader(reader("parentPort.postMessage({ result: ['Sheet1'] }); process.exit(0);"), request)).resolves.toEqual(['Sheet1']);
    }
  });

  it("says why a reader couldn't read the file", async () => {
    await expect(runReader(reader("parentPort.postMessage({ error: 'not a workbook' });"), request))
      .rejects.toThrow('"book.xlsx" could not be read: not a workbook');
  });

  it('a reader ending in a failure, without an answer, has stopped', async () => {
    await expect(runReader(reader('process.exit(3);'), request)).rejects.toThrow('"book.xlsx" could not be read: its reader stopped');
  });

  it('a reader that ended well is waited for: stopped only if no answer comes in that time', async () => {
    const started = Date.now();
    await expect(runReader(reader('process.exit(0);'), request, 300)).rejects.toThrow('its reader stopped');
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
  });
});
