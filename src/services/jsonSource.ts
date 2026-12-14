/**
 * Reading JSON files with DuckDB: an array of objects, an object per line
 * (NDJSON), or a single object.
 */

import { open } from 'fs/promises';
import { basename } from 'path';

/** The largest objects read (DuckDB's default: 16 MB); it sets this much memory aside. */
const MAX_OBJECT_BYTES = 1 << 30;

/**
 * Read `filePath` with `read`, given the expression to select from
 * (`sqlPath`: its path in SQL, possibly an alias). DuckDB's defaults first;
 * read again when they don't suit the file:
 * - it decides the columns on the first 20,480 objects, and fails at a later
 *   one with a new key or a value of another type: then on all of them;
 * - it refuses objects over 16 MB (a whole file can be a single one).
 */
export async function readJsonFile(filePath: string, sqlPath: string, read: (source: string) => Promise<unknown>): Promise<void> {
  const { size, arrayAfterBom } = await inspect(filePath);
  // After a byte order mark DuckDB takes an array for one value
  const format = arrayAfterBom ? ", format='array'" : '';
  let sample = '';
  let objectSize = '';
  for (;;) {
    try {
      await read(`read_json_auto('${sqlPath}'${format}${sample}${objectSize})`);
      return;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!objectSize && /"maximum_object_size" of \d+ bytes exceeded/.test(message) && size < MAX_OBJECT_BYTES) {
        objectSize = `, maximum_object_size=${size + 1}`;
      } else if (!sample && /JSON transform error/.test(message)) {
        sample = ', sample_size=-1';
      } else {
        // Where it stops being JSON, with the file's own name (DuckDB may have read an alias)
        const where = /Malformed JSON in file "[^\n]*?", ([^\n]+)/.exec(message)?.[1];
        if (!where) { throw error; }
        throw new Error(`"${basename(filePath)}" can't be read as JSON: ${where}`);
      }
    }
  }
}

async function inspect(filePath: string): Promise<{ size: number; arrayAfterBom: boolean }> {
  const file = await open(filePath, 'r');
  try {
    const { size } = await file.stat();
    const start = Buffer.alloc(Math.min(size, 1024));
    await file.read(start, 0, start.length, 0);
    return { size, arrayAfterBom: /^﻿\s*\[/.test(start.toString('utf8')) };
  } finally {
    await file.close();
  }
}
