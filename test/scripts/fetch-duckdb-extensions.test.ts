/**
 * Tests for scripts/fetch-duckdb-extensions.js (build-time download of the
 * bundled DuckDB extensions). Uses a temporary manifest and a fake fetch.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'crypto';
import { join } from 'path';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';

const { ensureDuckDbExtensions } = require('../../scripts/fetch-duckdb-extensions.js');

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const CONTENT = { json: Buffer.from('fake json extension'), parquet: Buffer.from('fake parquet extension') };

describe('fetch-duckdb-extensions', () => {
  let tmp: string;
  let manifestPath: string;
  let vendorDir: string;
  let requested: string[];
  let served: Record<string, Buffer | number>; // file content, or an HTTP status to return

  const fakeFetch = async (url: string) => {
    requested.push(url);
    const name = url.split('/').pop()!.replace('.duckdb_extension.wasm', '');
    const body = served[name];
    if (typeof body === 'number') { return { ok: false, status: body, arrayBuffer: async () => new ArrayBuffer(0) }; }
    return { ok: true, status: 200, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) };
  };

  const dir = () => join(vendorDir, 'v9.9.9', 'wasm_eh');
  const file = (name: string) => join(dir(), `${name}.duckdb_extension.wasm`);
  const run = (opts: object = {}) => ensureDuckDbExtensions({ manifestPath, vendorDir, fetchImpl: fakeFetch, ...opts });

  function writeManifest(hashes: Record<string, string>) {
    writeFileSync(manifestPath, JSON.stringify({
      duckdbVersion: 'v9.9.9', platform: 'wasm_eh', repository: 'https://example.invalid', extensions: hashes,
    }));
  }

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-fetch-'));
    manifestPath = join(tmp, 'manifest.json');
    vendorDir = join(tmp, 'vendor');
    requested = [];
    served = { ...CONTENT };
    writeManifest({ json: sha(CONTENT.json), parquet: sha(CONTENT.parquet) });
  });

  afterEach(() => { rmSync(tmp, { recursive: true, force: true, maxRetries: 10 }); });

  it('downloads every extension from the pinned URL and verifies it', async () => {
    const out = await run();

    expect(out).toBe(dir());
    expect(requested).toEqual([
      'https://example.invalid/v9.9.9/wasm_eh/json.duckdb_extension.wasm',
      'https://example.invalid/v9.9.9/wasm_eh/parquet.duckdb_extension.wasm',
    ]);
    expect(readFileSync(file('json')).equals(CONTENT.json)).toBe(true);
    expect(readFileSync(file('parquet')).equals(CONTENT.parquet)).toBe(true);
  });

  it('does not download files already present with the right hash', async () => {
    await run();
    requested = [];
    await run();
    expect(requested).toEqual([]);
  });

  it('re-downloads a corrupted file in vendor/', async () => {
    await run();
    writeFileSync(file('parquet'), 'corrupted');
    requested = [];

    await run();

    expect(requested).toEqual(['https://example.invalid/v9.9.9/wasm_eh/parquet.duckdb_extension.wasm']);
    expect(readFileSync(file('parquet')).equals(CONTENT.parquet)).toBe(true);
  });

  it('rejects a download with the wrong hash and writes nothing', async () => {
    served.parquet = Buffer.from('tampered content');

    await expect(run()).rejects.toThrow(/SHA-256 mismatch for parquet/);
    expect(existsSync(file('parquet'))).toBe(false);
    expect(readdirSync(dir()).filter(f => f.endsWith('.tmp'))).toEqual([]);
  });

  it('keeps an existing valid file when a re-download would not match', async () => {
    await run();
    writeFileSync(file('json'), 'corrupted');
    served.json = Buffer.from('tampered content');

    await expect(run()).rejects.toThrow(/SHA-256 mismatch for json/);
    // The corrupted file is not replaced with an unverified one
    expect(readFileSync(file('json'), 'utf8')).toBe('corrupted');
  });

  it('fails on HTTP errors', async () => {
    served.json = 404;
    await expect(run()).rejects.toThrow(/HTTP 404/);
    expect(existsSync(file('json'))).toBe(false);
  });

  it('--update-hashes writes the actual hashes into the manifest', async () => {
    writeManifest({ json: 'old', parquet: 'old' });

    await run({ updateHashes: true });

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    expect(manifest.extensions).toEqual({ json: sha(CONTENT.json), parquet: sha(CONTENT.parquet) });
    // ...and the next normal run accepts them without downloading again
    requested = [];
    await run();
    expect(requested).toEqual([]);
  });

  it('the real manifest pins a hash for every extension', () => {
    const real = JSON.parse(readFileSync(join(__dirname, '..', '..', 'duckdb-extensions.json'), 'utf8'));
    expect(Object.keys(real.extensions).sort()).toEqual(['icu', 'json', 'parquet']);
    for (const h of Object.values(real.extensions)) { expect(h).toMatch(/^[0-9a-f]{64}$/); }
  });
});
