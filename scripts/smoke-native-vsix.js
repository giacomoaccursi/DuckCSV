#!/usr/bin/env node
/**
 * Check a platform's VSIX as users get it: unpack it, start the native DuckDB
 * process it ships (dist/duckdb-native.js, the library from its node_modules)
 * and run a query, a Parquet write and a read through it. Exits non-zero on
 * any failure. CI runs it on each operating system (see .github/workflows/ci.yml).
 *
 *   node scripts/smoke-native-vsix.js duckcsv-win32-x64.vsix win32-x64
 */

'use strict';

const { execFileSync, fork } = require('child_process');
const { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync } = require('fs');
const { join } = require('path');
const { tmpdir } = require('os');

const [vsix, target] = process.argv.slice(2);
if (!vsix || !target) {
  console.error('usage: smoke-native-vsix.js <file.vsix> <target>');
  process.exit(1);
}

const fail = (message) => { console.error(`FAIL: ${message}`); process.exit(1); };
const work = mkdtempSync(join(tmpdir(), 'duckcsv-smoke-'));
const cleanUp = () => rmSync(work, { recursive: true, force: true, maxRetries: 10 });

try {
  // A VSIX is a zip. On Windows, Windows' own tar (bsdtar, which reads zips;
  // not Git's GNU tar, first on CI's PATH), on a copy in the folder; unzip elsewhere
  if (process.platform === 'win32') {
    copyFileSync(vsix, join(work, 'package.zip'));
    const tar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    execFileSync(tar, ['-xf', 'package.zip'], { cwd: work });
  } else {
    execFileSync('unzip', ['-q', vsix, '-d', work]);
  }
} catch (err) {
  cleanUp();
  fail(`could not unpack ${vsix}: ${err.message}`);
}

const extension = join(work, 'extension');
const scope = join(extension, 'node_modules', '@duckdb');
const libraries = existsSync(scope) ? readdirSync(scope).filter(d => d.startsWith('node-bindings-')) : [];
if (libraries.join() !== `node-bindings-${target}`) {
  cleanUp();
  fail(`the VSIX should ship node-bindings-${target} only, it has: ${libraries.join(', ') || 'none'}`);
}

const parquet = join(work, 'smoke.parquet').replace(/\\/g, '/');
const child = fork(join(extension, 'dist', 'duckdb-native.js'), [], {
  serialization: 'advanced',
  execArgv: [],
  stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
});
const pending = new Map();
let nextId = 0;
const send = (msg) => new Promise((resolve, reject) => {
  const id = ++nextId;
  pending.set(id, { resolve, reject });
  child.send({ ...msg, id });
});
const timeout = setTimeout(() => { child.kill('SIGKILL'); cleanUp(); fail('no answer within 60 s'); }, 60_000);

child.on('message', async (msg) => {
  if (msg.type === 'initError') { clearTimeout(timeout); cleanUp(); fail(`native DuckDB did not start: ${msg.error}`); }
  if (msg.type === 'ready') {
    try {
      if (msg.bundledExtensions.join() !== 'icu,json,parquet') { throw new Error(`built-in extensions: ${msg.bundledExtensions.join()}`); }
      const [version, decimal, missing] = (await send({ type: 'query', sql: `SELECT version(), 1.25::DECIMAL(10,2), NULL` })).rows[0];
      if (decimal !== '1.25' || missing !== '') { throw new Error(`values read as ${JSON.stringify([decimal, missing])}`); }
      await send({ type: 'writeParquet', query: `SELECT range AS i, {'a': range} AS s FROM range(1000)`, path: parquet, compression: 'ZSTD' });
      const [count, last] = (await send({ type: 'query', sql: `SELECT count(*), max(i) FROM read_parquet('${parquet}')` })).rows[0];
      if (count !== '1000' || last !== '999') { throw new Error(`Parquet read back as ${count} rows, last ${last}`); }
      console.log(`OK: ${target} VSIX, native DuckDB ${version}`);
      clearTimeout(timeout);
      child.once('exit', () => { cleanUp(); process.exit(0); });
      child.disconnect();
    } catch (err) {
      clearTimeout(timeout);
      child.kill('SIGKILL');
      cleanUp();
      fail(err.message);
    }
    return;
  }
  const request = pending.get(msg.id);
  if (!request) { return; }
  pending.delete(msg.id);
  if (msg.error) { request.reject(new Error(msg.error)); } else { request.resolve(msg); }
});
child.on('exit', (code, signal) => {
  if (pending.size > 0 || nextId === 0) { clearTimeout(timeout); cleanUp(); fail(`the native process ended (${code ?? signal}) before answering`); }
});
child.send({ type: 'init', threads: 2 });
