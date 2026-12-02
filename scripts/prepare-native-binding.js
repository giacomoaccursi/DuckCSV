#!/usr/bin/env node
/**
 * Leave in node_modules the native DuckDB library of one VS Code target only,
 * before `vsce package --target <target>`: the VSIX for that platform ships
 * it (npm installs only the library of the machine it runs on).
 *
 *   node scripts/prepare-native-binding.js darwin-arm64
 *   node scripts/prepare-native-binding.js universal   (none: DuckDB-WASM is used)
 *
 * The library comes from npm (@duckdb/node-bindings-<target>, the version
 * @duckdb/node-bindings asks for), checked against the integrity npm records.
 */

'use strict';

const { execFileSync } = require('child_process');
const { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } = require('fs');
const { basename, dirname, join } = require('path');
const { tmpdir } = require('os');

const TARGETS = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64'];
const ROOT = join(__dirname, '..');
const SCOPE = join(ROOT, 'node_modules', '@duckdb');

const target = process.argv[2];
if (!target || (target !== 'universal' && !TARGETS.includes(target))) {
  console.error(`usage: prepare-native-binding.js <${[...TARGETS, 'universal'].join('|')}>`);
  process.exit(1);
}

const bindings = JSON.parse(readFileSync(join(SCOPE, 'node-bindings', 'package.json'), 'utf8'));

// Only this target's library (the others would be shipped for nothing: ~40 MB each)
for (const dir of readdirSync(SCOPE)) {
  if (dir.startsWith('node-bindings-') && dir !== `node-bindings-${target}`) {
    rmSync(join(SCOPE, dir), { recursive: true, force: true });
  }
}
if (target === 'universal') {
  console.log('No native DuckDB library: this VSIX uses DuckDB-WASM.');
  process.exit(0);
}

const name = `@duckdb/node-bindings-${target}`;
const version = bindings.optionalDependencies && bindings.optionalDependencies[name];
if (!version) { throw new Error(`${name} is not a dependency of @duckdb/node-bindings ${bindings.version}`); }
const dest = join(SCOPE, `node-bindings-${target}`);
const installed = existsSync(join(dest, 'package.json')) && JSON.parse(readFileSync(join(dest, 'package.json'), 'utf8')).version;
if (installed === version) {
  console.log(`${name}@${version} already in node_modules`);
  process.exit(0);
}

// npm pack checks the tarball against the registry's integrity
const work = mkdtempSync(join(tmpdir(), 'duckcsv-binding-'));
try {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const out = execFileSync(npm, ['pack', `${name}@${version}`, '--pack-destination', work, '--silent'], { encoding: 'utf8', shell: process.platform === 'win32' });
  const tarball = join(work, out.trim().split('\n').pop());
  // Unpacked where it is, by its name: GNU tar (Git's, first on Windows CI)
  // reads "C:\…" as a remote host; then copied (the temp folder can be on another drive)
  execFileSync('tar', ['-xzf', basename(tarball)], { cwd: work });
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(join(work, 'package'), dest, { recursive: true });
  console.log(`${name}@${version} → node_modules`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
