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
 * On macOS it holds both Intel and Apple Silicon: only the target's is kept.
 */

'use strict';

const { execFileSync } = require('child_process');
const { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } = require('fs');
const { basename, dirname, join } = require('path');
const { tmpdir } = require('os');

const TARGETS = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64'];
const ROOT = join(__dirname, '..');
const SCOPE = join(ROOT, 'node_modules', '@duckdb');

/** Mach-O CPU types of the macOS targets. */
const CPU_TYPES = { 'darwin-arm64': 0x0100000c, 'darwin-x64': 0x01000007 };
const FAT_MAGIC = 0xcafebabe;
const FAT_MAGIC_64 = 0xcafebabf;

/**
 * Keep in a universal ("fat") Mach-O file only its slice for `cpuType`, as
 * `lipo -thin` does (packaging runs on Linux, without lipo): npm's macOS
 * library holds Intel and Apple Silicon, 107 MB, half of it shipped for
 * nothing. The slice is a whole library, its code signature in it.
 * Returns whether the file held several architectures (one is left as it is).
 * Written as a new file in its place: macOS kills a process reading a signed
 * library rewritten in place (lipo -info did, exit 137).
 */
function thinMachO(path, cpuType) {
  const file = readFileSync(path);
  const magic = file.length >= 8 ? file.readUInt32BE(0) : 0;
  if (magic !== FAT_MAGIC && magic !== FAT_MAGIC_64) { return false; }
  const wide = magic === FAT_MAGIC_64;
  const entry = wide ? 32 : 20;
  const count = file.readUInt32BE(4);
  for (let i = 0; i < count; i++) {
    const at = 8 + i * entry;
    if (file.readInt32BE(at) !== cpuType) { continue; }
    const offset = wide ? Number(file.readBigUInt64BE(at + 8)) : file.readUInt32BE(at + 8);
    const size = wide ? Number(file.readBigUInt64BE(at + 16)) : file.readUInt32BE(at + 12);
    writeFileSync(`${path}.thin`, file.subarray(offset, offset + size));
    renameSync(`${path}.thin`, path);
    return true;
  }
  throw new Error(`${basename(path)}: no slice for CPU type 0x${cpuType.toString(16)}`);
}

function main(target) {
  const bindings = JSON.parse(readFileSync(join(SCOPE, 'node-bindings', 'package.json'), 'utf8'));

  // Only this target's library (the others would be shipped for nothing: ~40 MB each)
  for (const dir of readdirSync(SCOPE)) {
    if (dir.startsWith('node-bindings-') && dir !== `node-bindings-${target}`) {
      rmSync(join(SCOPE, dir), { recursive: true, force: true });
    }
  }
  if (target === 'universal') {
    console.log('No native DuckDB library: this VSIX uses DuckDB-WASM.');
    return;
  }

  const name = `@duckdb/node-bindings-${target}`;
  const version = bindings.optionalDependencies && bindings.optionalDependencies[name];
  if (!version) { throw new Error(`${name} is not a dependency of @duckdb/node-bindings ${bindings.version}`); }
  const dest = join(SCOPE, `node-bindings-${target}`);
  const installed = existsSync(join(dest, 'package.json')) && JSON.parse(readFileSync(join(dest, 'package.json'), 'utf8')).version;
  if (installed === version) {
    console.log(`${name}@${version} already in node_modules`);
  } else {
    download(name, version, dest);
  }

  // Of a macOS library, the target's architecture only
  const cpuType = CPU_TYPES[target];
  if (cpuType === undefined) { return; }
  for (const file of readdirSync(dest)) {
    if (/\.(dylib|node)$/.test(file) && thinMachO(join(dest, file), cpuType)) {
      console.log(`${file}: ${target} only`);
    }
  }
}

/** Put the package `name`@`version` from npm at `dest`. */
function download(name, version, dest) {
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
}

module.exports = { thinMachO, CPU_TYPES };

if (require.main === module) {
  const target = process.argv[2];
  if (!target || (target !== 'universal' && !TARGETS.includes(target))) {
    console.error(`usage: prepare-native-binding.js <${[...TARGETS, 'universal'].join('|')}>`);
    process.exit(1);
  }
  main(target);
}
