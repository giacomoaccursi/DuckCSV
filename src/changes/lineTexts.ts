/**
 * The texts of the lines shown of two files compared (see lineDiff): read
 * from the files when asked for, a few at a time. A very long line (a
 * minified JSON file is one) is shown as a piece of it: a changed one
 * around what changed in it, compared with the line it became.
 */

import { open, FileHandle } from 'fs/promises';
import { LineIndex, indexRange, lineLength } from './lineIndex';
import { LineChange, diffLines } from './lineDiff';
import { decodeCp1252 } from '../shared/textEncoding';

/** A line's text; a long one's pieces, with the bytes left out between them (numbers). */
export type LineText = string | (string | number)[];

export type Side = 'a' | 'b';

/** Lines longer than this (bytes) are shown in part. */
export const LONG_LINE = 8192;
/** Bytes shown of a long line with nothing to compare it with: its start. */
const HEAD = 2000;
/** Bytes shown before and after what changed in a long line. */
const AROUND = 300;
/** Bytes shown of what changed in a long line, at each end of it when it is longer. */
const CHANGED = 2000;
/** Places shown where two long lines differ; past them, the rest left out. */
const MAX_REGIONS = 50;
const CHUNK = 1 << 16;

export class LineTexts {
  private files: { a?: Promise<FileHandle>; b?: Promise<FileHandle> } = {};
  private closed = false;
  /** The pieces shown of long lines changed, by their lines ("a:b"). */
  private readonly excerpts = new Map<string, { a: LineText; b: LineText }>();

  constructor(
    private readonly paths: { a: string; b: string },
    private readonly indexes: { a: LineIndex; b: LineIndex },
    private readonly changes: LineChange[],
  ) {}

  /** Lines [from, to) of one side. */
  async lines(side: Side, from: number, to: number): Promise<LineText[]> {
    const index = this.indexes[side];
    from = Math.max(0, from);
    to = Math.min(index.count, to);
    if (to <= from) { return []; }
    const texts: LineText[] = [];
    // Short lines: read in one go
    const file = await this.file(side);
    let start = from;
    const flush = async (end: number) => {
      if (end <= start) { return; }
      const first = index.starts[start];
      const bytes = Buffer.allocUnsafe(index.starts[end] - first);
      await readFully(file, bytes, first);
      for (let i = start; i < end; i++) {
        texts.push(lineText(decode(bytes.subarray(index.starts[i] - first, index.starts[i] - first + lineLength(index, i)), index.encoding)));
      }
    };
    for (let i = from; i < to; i++) {
      if (!this.isLong(side, i)) { continue; }
      await flush(i);
      texts.push(await this.longLine(side, i));
      start = i + 1;
    }
    await flush(to);
    return texts;
  }

  /** Lines [from, to) of a side exactly as written, their line breaks included (none cut short). */
  async text(side: Side, from: number, to: number): Promise<string> {
    return decode(await this.bytes(side, from, to), this.indexes[side].encoding);
  }

  /** The bytes of lines [from, to) of a side, their line breaks included. */
  async bytes(side: Side, from: number, to: number): Promise<Buffer> {
    const index = this.indexes[side];
    from = Math.max(0, from);
    to = Math.min(index.count, to);
    if (to <= from) { return Buffer.alloc(0); }
    const bytes = Buffer.allocUnsafe(index.starts[to] - index.starts[from]);
    await readFully(await this.file(side), bytes, index.starts[from]);
    return bytes;
  }

  async close(): Promise<void> {
    this.closed = true;
    const files = [this.files.a, this.files.b];
    this.files = {};
    for (const file of files) {
      if (file) { await file.then(handle => handle.close(), () => undefined); }
    }
  }

  /** A long line, or one changed into (or from) a long line: shown in part, both alike. */
  private isLong(side: Side, line: number): boolean {
    if (lineLength(this.indexes[side], line) > LONG_LINE) { return true; }
    const pair = this.pairOf(side, line);
    return pair !== undefined && lineLength(this.indexes[side === 'a' ? 'b' : 'a'], pair) > LONG_LINE;
  }

  private file(side: Side): Promise<FileHandle> {
    // Closed: its files are not opened again (they may be gone)
    if (this.closed) { return Promise.reject(new Error('The comparison was closed.')); }
    return this.files[side] ??= open(this.paths[side], 'r');
  }

  /** A long line: around what changed if it changed into (or from) another line, otherwise its start. */
  private async longLine(side: Side, line: number): Promise<LineText> {
    const pair = this.pairOf(side, line);
    if (pair === undefined) {
      const index = this.indexes[side];
      const length = lineLength(index, line);
      const piece = await this.piece(side, line, 0, HEAD);
      return [piece.text, length - piece.end];
    }
    const [a, b] = side === 'a' ? [line, pair] : [pair, line];
    const key = `${a}:${b}`;
    let excerpt = this.excerpts.get(key);
    if (!excerpt) {
      excerpt = await this.excerpt(a, b);
      this.excerpts.set(key, excerpt);
    }
    return excerpt[side];
  }

  /** The line `line` of `side` is paired with, in its change (the n-th line removed with the n-th added). */
  private pairOf(side: Side, line: number): number | undefined {
    const [start, end, otherStart, otherEnd] = side === 'a' ? [0, 1, 2, 3] : [2, 3, 0, 1];
    let low = 0;
    let high = this.changes.length - 1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      const change = this.changes[middle];
      if (line < change[start]) { high = middle - 1; continue; }
      if (line >= change[end]) { low = middle + 1; continue; }
      const other = change[otherStart] + (line - change[start]);
      return other < change[otherEnd] ? other : undefined;
    }
    return undefined;
  }

  /**
   * The pieces shown of two long lines: a little around each place they
   * differ, what is the same between left out. Past their same start and
   * end, a long stretch is compared by its pieces between commas (the
   * items of a minified JSON file, the cells of a CSV line), so changes
   * far apart are each shown.
   */
  private async excerpt(a: number, b: number): Promise<{ a: LineText; b: LineText }> {
    const lengths = { a: lineLength(this.indexes.a, a), b: lineLength(this.indexes.b, b) };
    const starts = { a: this.indexes.a.starts[a], b: this.indexes.b.starts[b] };
    const files = { a: await this.file('a'), b: await this.file('b') };
    const shorter = Math.min(lengths.a, lengths.b);
    const prefix = await sameBytes(files.a, files.b, starts.a, starts.b, shorter, false);
    const suffix = await sameBytes(files.a, files.b, starts.a + lengths.a, starts.b + lengths.b, shorter - prefix, true);
    // Where they differ, in each line: [start, end) of a, of b
    let regions: Region[] = [[prefix, lengths.a - suffix, prefix, lengths.b - suffix]];
    if (lengths.a - suffix - prefix > CHANGED * 2 || lengths.b - suffix - prefix > CHANGED * 2) {
      const encoding = this.indexes.a.encoding;
      const [piecesA, piecesB] = await Promise.all([
        indexRange(files.a, starts.a + prefix, starts.a + lengths.a - suffix, encoding, ','),
        indexRange(files.b, starts.b + prefix, starts.b + lengths.b - suffix, encoding, ','),
      ]);
      const found = joinClose(diffLines(piecesA, piecesB).map(([a0, a1, b0, b1]): Region => [
        piecesA.starts[a0] - starts.a, piecesA.starts[a1] - starts.a, piecesB.starts[b0] - starts.b, piecesB.starts[b1] - starts.b,
      ]));
      if (found.length > 0) { regions = found.slice(0, MAX_REGIONS); }
    }
    const side = async (s: Side, line: number): Promise<LineText> => {
      const length = lengths[s];
      const [from, to] = s === 'a' ? [0, 1] : [2, 3];
      const parts: (string | number)[] = [];
      let at = 0;
      const show = async (start: number, end: number) => {
        const piece = await this.piece(s, line, Math.max(at, start), end);
        if (piece.start > at) { parts.push(piece.start - at); }
        parts.push(piece.text);
        at = piece.end;
      };
      for (const region of regions) {
        const start = Math.max(0, region[from] - AROUND);
        const end = Math.min(length, region[to] + AROUND);
        // A long stretch changed: its two ends
        if (region[to] - region[from] > CHANGED * 2) {
          await show(start, region[from] + CHANGED);
          await show(region[to] - CHANGED, end);
        } else {
          await show(start, end);
        }
      }
      if (length > at) { parts.push(length - at); }
      return parts;
    };
    return { a: await side('a', a), b: await side('b', b) };
  }

  /**
   * Bytes [from, to) of a line, as text: moved to where characters start
   * (a UTF-8 character is not cut); where it starts and ends then.
   */
  private async piece(side: Side, line: number, from: number, to: number): Promise<{ text: string; start: number; end: number }> {
    const index = this.indexes[side];
    const length = lineLength(index, line);
    to = Math.min(to, length);
    from = Math.min(from, to);
    const file = await this.file(side);
    // Read a few bytes more at each end, to find where characters start
    const extra = index.unit === 1 && index.encoding === 'utf-8' ? 3 : 0;
    const readFrom = Math.max(0, from - extra);
    const readTo = Math.min(length, to + extra);
    const bytes = Buffer.allocUnsafe(readTo - readFrom);
    await readFully(file, bytes, index.starts[line] + readFrom);
    let start = from;
    let end = to;
    if (extra > 0) {
      const at = (offset: number) => bytes[offset - readFrom];
      while (start > 0 && start < length && (at(start) & 0xc0) === 0x80) { start--; }
      while (end > start && end < length && (at(end) & 0xc0) === 0x80) { end--; }
    } else if (index.unit === 2) {
      start -= start % 2;
      end -= end % 2;
    }
    const text = decode(bytes.subarray(start - readFrom, end - readFrom), index.encoding);
    return { text: end === length ? lineText(text) : text, start, end };
  }
}

/** A line's text without the \r of a \r\n line break. */
function lineText(text: string): string {
  return text.endsWith('\r') ? text.slice(0, -1) : text;
}

/** Where two lines differ: [start, end) of the first, of the second (bytes). */
type Region = [number, number, number, number];

/** Places closer than what is shown around them: one. */
function joinClose(regions: Region[]): Region[] {
  const joined: Region[] = [];
  for (const region of regions) {
    const last = joined[joined.length - 1];
    if (last && region[0] - last[1] <= AROUND * 2) {
      last[1] = region[1];
      last[3] = region[3];
    } else {
      joined.push([...region]);
    }
  }
  return joined;
}

function decode(bytes: Buffer, encoding: string): string {
  switch (encoding) {
    case 'windows-1252': return decodeCp1252(bytes);
    case 'utf-16le': return bytes.toString('utf16le');
    case 'utf-16be': return Buffer.from(bytes).swap16().toString('utf16le');
    default: return bytes.toString('utf8');
  }
}

async function readFully(file: FileHandle, bytes: Buffer, position: number): Promise<void> {
  let done = 0;
  while (done < bytes.length) {
    const { bytesRead } = await file.read(bytes, done, bytes.length - done, position + done);
    if (bytesRead === 0) { bytes.fill(0x20, done); return; }
    done += bytesRead;
  }
}

/**
 * How many bytes are the same at the start of two lines (`fromEnd`: at
 * their end, `a` and `b` then where they end), up to `max`.
 */
async function sameBytes(fileA: FileHandle, fileB: FileHandle, a: number, b: number, max: number, fromEnd: boolean): Promise<number> {
  const bufferA = Buffer.allocUnsafe(CHUNK);
  const bufferB = Buffer.allocUnsafe(CHUNK);
  let same = 0;
  while (same < max) {
    const size = Math.min(CHUNK, max - same);
    const at = fromEnd ? [a - same - size, b - same - size] : [a + same, b + same];
    await readFully(fileA, bufferA.subarray(0, size), at[0]);
    await readFully(fileB, bufferB.subarray(0, size), at[1]);
    if (fromEnd) {
      for (let i = size - 1; i >= 0; i--) {
        if (bufferA[i] !== bufferB[i]) { return same + (size - 1 - i); }
      }
    } else {
      for (let i = 0; i < size; i++) {
        if (bufferA[i] !== bufferB[i]) { return same + i; }
      }
    }
    same += size;
  }
  return max;
}
