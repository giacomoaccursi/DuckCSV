#!/usr/bin/env node
/**
 * Download the DuckDB extensions listed in duckdb-extensions.json into
 * vendor/duckdb-extensions/<version>/<platform>/, verifying their SHA-256.
 * Files already present with the right hash are not downloaded again.
 *
 * Usage:
 *   node scripts/fetch-duckdb-extensions.js                 # download + verify
 *   node scripts/fetch-duckdb-extensions.js --update-hashes # after a version bump
 *
 * Also usable from tests: require('./scripts/fetch-duckdb-extensions').ensureDuckDbExtensions()
 */

'use strict';

const { createHash, randomBytes } = require('crypto');
const { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } = require('fs');
const { join } = require('path');

const ROOT = join(__dirname, '..');
const MANIFEST_PATH = join(ROOT, 'duckdb-extensions.json');
const VENDOR_DIR = join(ROOT, 'vendor', 'duckdb-extensions');

function readManifest(manifestPath = MANIFEST_PATH) {
  return JSON.parse(readFileSync(manifestPath, 'utf8'));
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

/** Directory holding the extension files for the manifest's version/platform. */
function extensionsDirFor(manifest = readManifest(), vendorDir = VENDOR_DIR) {
  return join(vendorDir, manifest.duckdbVersion, manifest.platform);
}

async function download(url, fetchImpl) {
  const res = await fetchImpl(url);
  if (!res.ok) { throw new Error(`GET ${url} → HTTP ${res.status}`); }
  return Buffer.from(await res.arrayBuffer());
}

/** Write atomically (unique temp + rename): an interrupted or concurrent write never leaves a bad file. */
function writeAtomic(file, buf) {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, buf);
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * Make sure every extension is present in vendorDir with the pinned hash.
 * @param {object} [options]
 * @param {boolean} [options.updateHashes] re-download and write the actual hashes into the manifest
 * @param {string} [options.manifestPath]
 * @param {string} [options.vendorDir]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {(msg: string) => void} [options.log]
 * @returns {Promise<string>} the directory containing the .wasm files
 */
async function ensureDuckDbExtensions({
  updateHashes = false,
  manifestPath = MANIFEST_PATH,
  vendorDir = VENDOR_DIR,
  fetchImpl = globalThis.fetch,
  log = () => {},
} = {}) {
  const manifest = readManifest(manifestPath);
  const dir = extensionsDirFor(manifest, vendorDir);
  mkdirSync(dir, { recursive: true });

  for (const [name, expected] of Object.entries(manifest.extensions)) {
    const file = join(dir, `${name}.duckdb_extension.wasm`);
    if (!updateHashes && existsSync(file) && sha256(readFileSync(file)) === expected) {
      log(`✓ ${name} (cached)`);
      continue;
    }

    const url = `${manifest.repository}/${manifest.duckdbVersion}/${manifest.platform}/${name}.duckdb_extension.wasm`;
    const buf = await download(url, fetchImpl);
    const actual = sha256(buf);

    if (updateHashes) {
      manifest.extensions[name] = actual;
    } else if (actual !== expected) {
      throw new Error(`SHA-256 mismatch for ${name}: expected ${expected}, got ${actual} (${url})`);
    }

    writeAtomic(file, buf);
    log(`↓ ${name} (${(buf.length / 1048576).toFixed(1)} MB)`);
  }

  if (updateHashes) {
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    log('duckdb-extensions.json updated: review the new hashes before committing');
  }
  return dir;
}

module.exports = { ensureDuckDbExtensions, extensionsDirFor, readManifest, VENDOR_DIR };

if (require.main === module) {
  ensureDuckDbExtensions({ updateHashes: process.argv.includes('--update-hashes'), log: m => console.log(`duckdb-extensions: ${m}`) })
    .catch(err => { console.error(`duckdb-extensions: ${err.message}`); process.exit(1); });
}
