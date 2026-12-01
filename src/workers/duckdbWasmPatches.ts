/**
 * Fixes for DuckDB-WASM's Node runtime (duckdb-node-blocking.cjs), applied to
 * the runtime object its WASM module calls (globalThis.DUCKDB_RUNTIME).
 */

import { fstatSync } from 'fs';

/** What of DuckDB-WASM's Node runtime and module the fixes use. */
export interface WasmRuntime {
  openFile(mod: WasmModule, fileId: number, flags: number): number;
  _files?: Map<string, number>;
  _filesById?: Map<number, number>;
  _fileInfoCache?: Map<number, { dataUrl?: string }>;
}
export interface WasmModule {
  HEAPF64: { [index: number]: number };
}

/**
 * openFile returns the size of the file it opened in a block it allocates,
 * written at HEAPF64[(block >> 3)] — a signed shift. Once DuckDB's memory is
 * past 2 GB (the user's 123 MB Parquet file takes ~1 GB loaded), the block
 * can be above 2 GB: the index is negative, the size is never written, and
 * DuckDB sees whatever was there — a file of 0 bytes ("too small to be a
 * Parquet file": saving that file failed). The size is written where it belongs.
 */
export function fixOpenFileAbove2GB(runtime: WasmRuntime, sizeOf: (fd: number) => number = fd => fstatSync(fd).size): void {
  const openFile = runtime.openFile;
  runtime.openFile = (mod: WasmModule, fileId: number, flags: number): number => {
    const block = openFile(mod, fileId, flags);
    const at = block >>> 0;
    if (at >= 2 ** 31) {
      const url = runtime._fileInfoCache?.get(fileId)?.dataUrl;
      const fd = runtime._filesById?.get(fileId) ?? (url === undefined ? undefined : runtime._files?.get(url));
      if (fd !== undefined) {
        mod.HEAPF64[at >>> 3] = sizeOf(fd);
        mod.HEAPF64[(at >>> 3) + 1] = 0;
      }
    }
    return block;
  };
}
