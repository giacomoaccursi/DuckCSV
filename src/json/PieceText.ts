/**
 * A file's bytes with changes made to them, without rewriting the file: a
 * list of pieces, each a part of the file or bytes put in its place (a
 * "piece table"). A change on a file of 1 GB costs a few small arrays.
 */

import { FileHandle } from 'fs/promises';

interface Piece {
  /** Where it is in the file (pieces of the file). */
  start: number;
  length: number;
  /** Its bytes, when they are not the file's. */
  added?: Buffer;
}

export class PieceText {
  private pieces: Piece[];
  /** Where each piece starts in the text. */
  private offsets: number[] = [];
  private total = 0;

  constructor(private file: FileHandle, fileSize: number) {
    this.pieces = fileSize > 0 ? [{ start: 0, length: fileSize }] : [];
    this.index();
  }

  get size(): number {
    return this.total;
  }

  /** Whether the text is no longer the file's. */
  get changed(): boolean {
    return !(this.pieces.length === 0 || (this.pieces.length === 1 && !this.pieces[0].added && this.pieces[0].start === 0));
  }

  /** The text is now `file`, as it is (after it was saved there). */
  async reset(file: FileHandle): Promise<void> {
    const old = this.file;
    this.file = file;
    const size = (await file.stat()).size;
    this.pieces = size > 0 ? [{ start: 0, length: size }] : [];
    this.index();
    if (old !== file) { await old.close().catch(() => { /* already closed */ }); }
  }

  async close(): Promise<void> {
    await this.file.close();
  }

  private index(): void {
    this.offsets = [];
    let at = 0;
    for (const piece of this.pieces) {
      this.offsets.push(at);
      at += piece.length;
    }
    this.total = at;
  }

  /** The piece `position` is in (the last one before it). */
  private pieceAt(position: number): number {
    let lo = 0;
    let hi = this.pieces.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.offsets[mid] <= position) { lo = mid; } else { hi = mid - 1; }
    }
    return lo;
  }

  async read(position: number, length: number): Promise<Buffer> {
    length = Math.max(0, Math.min(length, this.total - position));
    const out = Buffer.allocUnsafe(length);
    /** The parts of the file to read: where, how many bytes, where they go in `out`. */
    const reads: { at: number; count: number; to: number }[] = [];
    let done = 0;
    for (let p = this.pieceAt(position); done < length && p < this.pieces.length; p++) {
      const piece = this.pieces[p];
      const from = position + done - this.offsets[p];
      const count = Math.min(piece.length - from, length - done);
      if (piece.added) {
        piece.added.copy(out, done, from, from + count);
      } else {
        reads.push({ at: piece.start + from, count, to: done });
      }
      done += count;
    }
    // Many small pieces near each other in the file (a key added to every
    // item of a list): the file read once from the first to the last
    if (reads.length > 1) {
      let lo = Infinity;
      let hi = 0;
      for (const r of reads) { lo = Math.min(lo, r.at); hi = Math.max(hi, r.at + r.count); }
      if (hi - lo <= 2 * length + 65_536) {
        const all = Buffer.allocUnsafe(hi - lo);
        await this.readFile(all, 0, hi - lo, lo);
        for (const r of reads) { all.copy(out, r.to, r.at - lo, r.at - lo + r.count); }
        return out;
      }
    }
    for (const r of reads) { await this.readFile(out, r.to, r.count, r.at); }
    return out;
  }

  /** `count` bytes of the file from `at`, into `out` from `to`. */
  private async readFile(out: Buffer, to: number, count: number, at: number): Promise<void> {
    let read = 0;
    while (read < count) {
      const { bytesRead } = await this.file.read(out, to + read, count - read, at + read);
      if (bytesRead === 0) { throw new Error('The file became shorter while it was read.'); }
      read += bytesRead;
    }
  }

  /** Make a piece start at `position`; its index. */
  private split(position: number): number {
    if (position >= this.total) { return this.pieces.length; }
    const p = this.pieceAt(position);
    const offset = position - this.offsets[p];
    if (offset === 0) { return p; }
    const piece = this.pieces[p];
    const before: Piece = piece.added
      ? { start: 0, length: offset, added: piece.added.subarray(0, offset) }
      : { start: piece.start, length: offset };
    const after: Piece = piece.added
      ? { start: 0, length: piece.length - offset, added: piece.added.subarray(offset) }
      : { start: piece.start + offset, length: piece.length - offset };
    this.pieces.splice(p, 1, before, after);
    this.index();
    return p + 1;
  }

  /** Put `bytes` in place of the text from `start` to `end`; the bytes replaced. */
  async replace(start: number, end: number, bytes: Buffer): Promise<Buffer> {
    const old = await this.read(start, end - start);
    const first = this.split(start);
    const last = this.split(end);
    const added: Piece[] = bytes.length > 0 ? [{ start: 0, length: bytes.length, added: Buffer.from(bytes) }] : [];
    this.pieces.splice(first, last - first, ...added);
    this.index();
    return old;
  }

  /**
   * Put each part's `bytes` in place of the text from its `start` to its
   * `end`: parts in order, not overlapping, at their places in the text as it
   * is. One pass, however many parts (a key added to every item of a list).
   */
  replaceMany(parts: { start: number; end: number; bytes: Buffer }[]): void {
    const pieces: Piece[] = [];
    let at = 0;
    for (const part of parts) {
      this.copyPieces(at, part.start, pieces);
      if (part.bytes.length > 0) { pieces.push({ start: 0, length: part.bytes.length, added: Buffer.from(part.bytes) }); }
      at = part.end;
    }
    this.copyPieces(at, this.total, pieces);
    this.pieces = pieces;
    this.index();
  }

  /** Add to `out` the pieces of the text from `from` to `to` (those cut by them, in part). */
  private copyPieces(from: number, to: number, out: Piece[]): void {
    if (to <= from) { return; }
    for (let p = this.pieceAt(from); p < this.pieces.length && this.offsets[p] < to; p++) {
      const piece = this.pieces[p];
      const a = Math.max(from, this.offsets[p]) - this.offsets[p];
      const b = Math.min(to, this.offsets[p] + piece.length) - this.offsets[p];
      if (b <= a) { continue; }
      out.push(piece.added ? { start: 0, length: b - a, added: piece.added.subarray(a, b) } : { start: piece.start + a, length: b - a });
    }
  }

  /** Every byte, a few MB at a time. */
  async *chunks(size = 4 << 20): AsyncGenerator<Buffer> {
    for (let at = 0; at < this.total; at += size) {
      yield await this.read(at, Math.min(size, this.total - at));
    }
  }
}
