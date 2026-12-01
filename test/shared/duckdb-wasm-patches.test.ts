/**
 * DuckDB-WASM's Node runtime opening a file once DuckDB's memory is past 2 GB.
 *
 * Its openFile writes the file's size in a block it allocates, at
 * HEAPF64[(block >> 3)]: for a block above 2 GB the index is negative and
 * the size is lost — DuckDB saw an empty file, and saving the user's large
 * Parquet file failed ("too small to be a Parquet file").
 *
 * `upstreamOpenFile` does what duckdb-node-blocking.cjs does (the same
 * expressions); the module's memory is a record of the writes.
 */

import { describe, it, expect } from 'vitest';
import { fixOpenFileAbove2GB, WasmModule, WasmRuntime } from '../../src/workers/duckdbWasmPatches';

const SIZE = 35_310_104;
const FD = 42;

function fakeRuntime(block: number) {
  const writes = new Map<number, number>();
  const mod: WasmModule & { _malloc: (n: number) => number } = {
    // A typed array ignores indexes it doesn't have (a negative one): so does this
    HEAPF64: new Proxy({}, { set: (_t, k, v) => { if (Number(k) >= 0) { writes.set(Number(k), v); } return true; } }) as any,
    _malloc: () => block,
  };
  const runtime: WasmRuntime = {
    _files: new Map(),
    _filesById: new Map([[7, FD]]),
    _fileInfoCache: new Map([[7, { dataUrl: '/tmp/piece-11.parquet' }]]),
    // duckdb-node-blocking.cjs: if(r&128)return 0; ... let _=fstatSync(o).size, l=p._malloc(2*8); return p.HEAPF64[(l>>3)+0]=+_, p.HEAPF64[(l>>3)+1]=0, l
    openFile(m: any, _fileId: number, flags: number) {
      if (flags & 128) { return 0; }
      const size = SIZE;
      const l = m._malloc(2 * 8);
      m.HEAPF64[(l >> 3) + 0] = +size;
      m.HEAPF64[(l >> 3) + 1] = 0;
      return l;
    },
  };
  return { runtime, mod, writes };
}

describe('Opening a file once DuckDB uses more than 2 GB', () => {
  it('as DuckDB-WASM does: the size of a file opened with a block above 2 GB is lost', () => {
    const { runtime, mod, writes } = fakeRuntime(2 ** 31 + 4096);
    runtime.openFile(mod, 7, 1);
    expect(writes.get((2 ** 31 + 4096) / 8)).toBeUndefined();
  });

  it('fixed: the size is where DuckDB reads it', () => {
    const { runtime, mod, writes } = fakeRuntime(2 ** 31 + 4096);
    fixOpenFileAbove2GB(runtime, fd => (fd === FD ? SIZE : -1));
    expect(runtime.openFile(mod, 7, 1)).toBe(2 ** 31 + 4096);
    expect(writes.get((2 ** 31 + 4096) / 8)).toBe(SIZE);
    expect(writes.get((2 ** 31 + 4096) / 8 + 1)).toBe(0);
  });

  it('a block near 4 GB, or returned as a negative number: the same', () => {
    for (const block of [2 ** 32 - 64, (2 ** 32 - 64) | 0]) {
      const { runtime, mod, writes } = fakeRuntime(block);
      fixOpenFileAbove2GB(runtime, () => SIZE);
      runtime.openFile(mod, 7, 1);
      expect(writes.get((2 ** 32 - 64) / 8)).toBe(SIZE);
    }
  });

  it('a block below 2 GB is left as DuckDB-WASM wrote it', () => {
    const { runtime, mod, writes } = fakeRuntime(1024);
    let asked = false;
    fixOpenFileAbove2GB(runtime, () => { asked = true; return -1; });
    runtime.openFile(mod, 7, 1);
    expect(writes.get(1024 / 8)).toBe(SIZE);
    expect(asked).toBe(false);
  });

  it('a file DuckDB-WASM did not open (no block): nothing written', () => {
    const { runtime, mod, writes } = fakeRuntime(2 ** 31 + 4096);
    fixOpenFileAbove2GB(runtime, () => SIZE);
    expect(runtime.openFile(mod, 7, 128)).toBe(0);
    expect(writes.size).toBe(0);
  });
});
