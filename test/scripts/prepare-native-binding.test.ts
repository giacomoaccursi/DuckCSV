/**
 * Tests for scripts/prepare-native-binding.js: the macOS VSIXs ship their
 * own architecture of native DuckDB only. npm's macOS library holds both
 * (Intel and Apple Silicon: 107 MB, half of it never used); the VSIX for one
 * of them took the other one along. Packaging runs on Linux (no lipo): the
 * script takes the architecture's slice out of the file itself.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { join } from 'path';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';

const { thinMachO, CPU_TYPES } = require('../../scripts/prepare-native-binding.js');

const X86_64 = 0x01000007;
const ARM64 = 0x0100000c;

/** A universal ("fat") Mach-O file holding `slices` (32-bit or 64-bit header), each at a 16-byte boundary. */
function fat(slices: { cpu: number; bytes: Buffer }[], wide = false): Buffer {
  const entry = wide ? 32 : 20;
  let offset = 8 + entry * slices.length;
  const parts: Buffer[] = [];
  const header = Buffer.alloc(offset);
  header.writeUInt32BE(wide ? 0xcafebabf : 0xcafebabe, 0);
  header.writeUInt32BE(slices.length, 4);
  slices.forEach(({ cpu, bytes }, i) => {
    offset = Math.ceil(offset / 16) * 16;
    const at = 8 + entry * i;
    header.writeInt32BE(cpu, at);
    header.writeInt32BE(0, at + 4);
    if (wide) {
      header.writeBigUInt64BE(BigInt(offset), at + 8);
      header.writeBigUInt64BE(BigInt(bytes.length), at + 16);
      header.writeUInt32BE(4, at + 24);
    } else {
      header.writeUInt32BE(offset, at + 8);
      header.writeUInt32BE(bytes.length, at + 12);
      header.writeUInt32BE(4, at + 16);
    }
    parts.push(bytes);
    offset += bytes.length;
  });
  // Lay the slices out at their offsets
  const out = Buffer.alloc(offset);
  header.copy(out, 0);
  let at = 8 + entry * slices.length;
  for (const bytes of parts) {
    at = Math.ceil(at / 16) * 16;
    bytes.copy(out, at);
    at += bytes.length;
  }
  return out;
}

describe('prepare-native-binding: one architecture per macOS VSIX', () => {
  const dirs: string[] = [];
  afterEach(() => { while (dirs.length) { rmSync(dirs.pop()!, { recursive: true, force: true }); } });
  const temp = () => { const d = mkdtempSync(join(tmpdir(), 'duckcsv-thin-')); dirs.push(d); return d; };

  const intel = Buffer.from('\xcf\xfa\xed\xfe intel slice', 'latin1');
  const apple = Buffer.from('\xcf\xfa\xed\xfe apple silicon slice, longer', 'latin1');

  it('the VS Code targets know their CPU types', () => {
    expect(CPU_TYPES).toEqual({ 'darwin-arm64': ARM64, 'darwin-x64': X86_64 });
  });

  it.each([false, true])('a universal library keeps only the slice of the architecture (64-bit header: %s)', (wide) => {
    const dir = temp();
    const lib = join(dir, 'libduckdb.dylib');
    for (const [cpu, slice] of [[ARM64, apple], [X86_64, intel]] as const) {
      writeFileSync(lib, fat([{ cpu: X86_64, bytes: intel }, { cpu: ARM64, bytes: apple }], wide));
      expect(thinMachO(lib, cpu)).toBe(true);
      expect(readFileSync(lib)).toEqual(slice);
    }
  });

  it('a library of one architecture is left as it is', () => {
    const dir = temp();
    const lib = join(dir, 'libduckdb.dylib');
    writeFileSync(lib, apple);
    expect(thinMachO(lib, ARM64)).toBe(false);
    expect(readFileSync(lib)).toEqual(apple);
  });

  it('a universal library without the architecture: an error, the file untouched', () => {
    const dir = temp();
    const lib = join(dir, 'libduckdb.dylib');
    const both = fat([{ cpu: X86_64, bytes: intel }]);
    writeFileSync(lib, both);
    expect(() => thinMachO(lib, ARM64)).toThrow(/no slice for CPU type/);
    expect(readFileSync(lib)).toEqual(both);
  });

  // The real library as npm installs it (not yet thinned here), where lipo and codesign can check the result
  const real = join(__dirname, '../../node_modules/@duckdb/node-bindings-darwin-arm64/libduckdb.dylib');
  const universal = existsSync(real) && readFileSync(real).readUInt32BE(0) === 0xcafebabe;
  it.runIf(process.platform === 'darwin' && universal)(
    "npm's macOS library: the same bytes as lipo -thin, DuckDB Labs' signature still valid", () => {
      const dir = temp();
      for (const [arch, cpu] of [['arm64', ARM64], ['x86_64', X86_64]] as const) {
        const ours = join(dir, `ours-${arch}.dylib`);
        const lipo = join(dir, `lipo-${arch}.dylib`);
        writeFileSync(ours, readFileSync(real));
        expect(thinMachO(ours, cpu)).toBe(true);
        execFileSync('lipo', [real, '-thin', arch, '-output', lipo]);
        expect(readFileSync(ours).equals(readFileSync(lipo))).toBe(true);
        execFileSync('codesign', ['--verify', ours]); // throws if not valid
      }
    }, 60_000);
});
