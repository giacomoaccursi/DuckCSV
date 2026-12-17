/**
 * The lines of a text file without their text: where each starts, and two
 * hashes of its bytes. Two files are compared by these (see lineDiff), and
 * only the lines shown are read (see LineReader): a file of millions of
 * lines is held as a few numbers each.
 */

import { open, FileHandle } from 'fs/promises';
import { TextEncoding } from '../shared/textEncoding';

export interface LineIndex {
  /** Number of lines: a line break at the end ends the last line (no empty line after it). */
  readonly count: number;
  /** Byte where each line starts; `starts[count]` is where the text ends. */
  readonly starts: Float64Array;
  /** Two hashes of each line's bytes, its line break left out (a \r before it is kept); the second mixes in its length. */
  readonly h1: Uint32Array;
  readonly h2: Uint32Array;
  /** The last line ends with a line break. */
  readonly lastBreak: boolean;
  /** Bytes per code unit: 2 for UTF-16 (its line break is two bytes). */
  readonly unit: 1 | 2;
  readonly encoding: TextEncoding;
}

const CHUNK = 4 << 20;
const A0 = 0x811c9dc5;
const B0 = 0x9747b28c;

/** Index the lines of the file at `path`, written in `encoding` (UTF-8 if none). */
export async function indexLines(path: string, encoding: TextEncoding = 'utf-8'): Promise<LineIndex> {
  const file = await open(path, 'r');
  try {
    const size = (await file.stat()).size;
    // A byte order mark is not part of the first line
    const head = Buffer.alloc(3);
    const { bytesRead } = await file.read(head, 0, 3, 0);
    let from = 0;
    if (encoding === 'utf-8' && bytesRead >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) { from = 3; }
    if ((encoding === 'utf-16le' || encoding === 'utf-16be') && bytesRead >= 2 &&
      ((head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff))) { from = 2; }
    return await indexRange(file, from, size, encoding, '\n');
  } finally {
    await file.close();
  }
}

/**
 * Index bytes [from, to) of an open file as pieces ended by `separator` (a
 * character of one byte in UTF-8: \n for lines, a comma for the pieces of a
 * very long line); `starts` are where they are in the file.
 */
export async function indexRange(file: FileHandle, from: number, to: number, encoding: TextEncoding, separator: string): Promise<LineIndex> {
  const unit: 1 | 2 = encoding === 'utf-16le' || encoding === 'utf-16be' ? 2 : 1;
  const code = separator.charCodeAt(0);
  // UTF-16: \n is 0A 00 (little-endian) or 00 0A
  const breakFirst = encoding === 'utf-16be' ? 0 : code;
  const breakSecond = encoding === 'utf-16be' ? code : 0;
  let capacity = 1 << 10;
  let starts = new Float64Array(capacity + 1);
  let h1 = new Uint32Array(capacity);
  let h2 = new Uint32Array(capacity);
  let count = 0;
  let a = A0;
  let b = B0;
  let length = 0;
  /** The line hashed so far ends; the next starts at `next`. */
  const endLine = (next: number) => {
    if (count === capacity) {
      capacity *= 2;
      starts = grow(starts, capacity + 1);
      h1 = grow(h1, capacity);
      h2 = grow(h2, capacity);
    }
    h1[count] = a >>> 0;
    h2[count] = (b ^ Math.imul(length, 0x27d4eb2d)) >>> 0;
    count++;
    starts[count] = next;
    a = A0;
    b = B0;
    length = 0;
  };

  const buffer = Buffer.allocUnsafe(Math.min(CHUNK, Math.max(unit, to - from)));
  let position = from;
  starts[0] = position;
  let lineStart = position;
  while (position < to) {
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, to - position), position);
    // UTF-16: whole code units (an odd last byte is left out)
    const end = bytesRead - (bytesRead % unit);
    if (end === 0) { break; }
    if (unit === 1) {
      for (let i = 0; i < end; i++) {
        const byte = buffer[i];
        if (byte === code) {
          lineStart = position + i + 1;
          endLine(lineStart);
          continue;
        }
        a = Math.imul(a ^ byte, 0x01000193);
        b = Math.imul(b ^ byte, 0x85ebca6b);
        b = (b << 13) | (b >>> 19);
        length++;
      }
    } else {
      for (let i = 0; i < end; i += 2) {
        const first = buffer[i];
        const second = buffer[i + 1];
        if (first === breakFirst && second === breakSecond) {
          lineStart = position + i + 2;
          endLine(lineStart);
          continue;
        }
        a = Math.imul(Math.imul(a ^ first, 0x01000193) ^ second, 0x01000193);
        b = Math.imul(b ^ (first | (second << 8)), 0x85ebca6b);
        b = (b << 13) | (b >>> 19);
        length += 2;
      }
    }
    position += end;
  }
  // The last line, if the text does not end with a line break
  const lastBreak = count > 0 && lineStart === position;
  if (lineStart < position) { endLine(position); }
  return { count, starts: starts.subarray(0, count + 1), h1: h1.subarray(0, count), h2: h2.subarray(0, count), lastBreak, unit, encoding };
}

function grow<T extends Float64Array | Uint32Array>(array: T, length: number): T {
  const bigger = new (array.constructor as new (n: number) => T)(length);
  bigger.set(array);
  return bigger;
}

/** Byte length of line `i`, its line break left out. */
export function lineLength(index: LineIndex, i: number): number {
  const breakBytes = i < index.count - 1 || index.lastBreak ? index.unit : 0;
  return index.starts[i + 1] - index.starts[i] - breakBytes;
}
