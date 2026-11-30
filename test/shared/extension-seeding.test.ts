/**
 * Seeding the private extension cache while other VS Code windows do the same.
 *
 * Windows refuses to replace a file another process is replacing or reading
 * at that moment (EPERM). The window that got the refusal could not use the
 * bundled extensions and fell back to downloading them — failing offline.
 * The rename is simulated refused here, as Windows does.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import { join } from 'path';
import { makeTempDir, removeTempDir } from '../helpers/tempDirs';

const refusals: { times: number; before?: (target: string) => void } = { times: 0 };

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    renameSync: (from: fs.PathLike, to: fs.PathLike) => {
      if (refusals.times > 0) {
        refusals.times--;
        refusals.before?.(String(to));
        throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), { code: 'EPERM' });
      }
      return actual.renameSync(from, to);
    },
  };
});

const { seedExtensionCache, cacheDirFor } = await import('../../src/workers/bundledExtensions');

describe('Seeding the extension cache while another window does', () => {
  let bundledDir: string;
  let cacheHome: string;
  const EXT = 'json.duckdb_extension.wasm';
  const CONTENT = 'the json extension';
  const target = () => join(cacheDirFor(cacheHome, 'https://extensions.duckdb.org', 'v1', 'wasm_eh'), EXT);

  beforeEach(() => {
    bundledDir = makeTempDir('duckcsv-seed-bundled-');
    cacheHome = makeTempDir('duckcsv-seed-home-');
    fs.mkdirSync(join(bundledDir, 'v1', 'wasm_eh'), { recursive: true });
    fs.writeFileSync(join(bundledDir, 'v1', 'wasm_eh', EXT), CONTENT);
    refusals.times = 0;
    refusals.before = undefined;
  });
  afterEach(() => {
    removeTempDir(bundledDir);
    removeTempDir(cacheHome);
  });

  const leftovers = () => fs.readdirSync(join(target(), '..')).filter(f => f !== EXT);

  it('refused because another window was putting the same file there: done', () => {
    refusals.times = 1;
    refusals.before = t => fs.writeFileSync(t, CONTENT);
    expect(seedExtensionCache({ bundledDir, cacheHome })).toBe(1);
    expect(fs.readFileSync(target(), 'utf8')).toBe(CONTENT);
    expect(leftovers()).toEqual([]);
  });

  it('refused for a moment (another window reading it): tried again', () => {
    refusals.times = 2;
    expect(seedExtensionCache({ bundledDir, cacheHome })).toBe(1);
    expect(fs.readFileSync(target(), 'utf8')).toBe(CONTENT);
    expect(leftovers()).toEqual([]);
  });

  it('an old version there, refused for a moment: replaced, not kept', () => {
    fs.mkdirSync(join(target(), '..'), { recursive: true });
    fs.writeFileSync(target(), 'an older json extension');
    refusals.times = 1;
    expect(seedExtensionCache({ bundledDir, cacheHome })).toBe(1);
    expect(fs.readFileSync(target(), 'utf8')).toBe(CONTENT);
  });

  it('refused every time: the error is reported, nothing left behind', () => {
    refusals.times = 100;
    expect(() => seedExtensionCache({ bundledDir, cacheHome })).toThrow(/EPERM/);
    expect(fs.existsSync(target())).toBe(false);
    expect(leftovers()).toEqual([]);
  });
});
