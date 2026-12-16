/**
 * Text files not in UTF-8: CSV files written by Excel and older programs on
 * Windows (Windows-1252, the "ANSI" of Western Europe: à è ì ò ù €), or in
 * UTF-16 with a byte order mark. DuckDB reads UTF-8: such a file is read
 * through a UTF-8 copy, and saved back in its own encoding.
 */

import { createReadStream } from 'fs';
import { mkdtemp, open } from 'fs/promises';
import { tmpdir } from 'os';
import { basename, join } from 'path';

export type TextEncoding = 'utf-8' | 'windows-1252' | 'utf-16le' | 'utf-16be';

/** Windows-1252's bytes 0x80–0x9F (the others are Latin-1's: the same as their code points). */
const CP1252_HIGH = [
  0x20ac, 0x81, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0x8d, 0x017d, 0x8f,
  0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0x9d, 0x017e, 0x0178,
];
const CP1252_BYTE = new Map<number, number>(CP1252_HIGH.map((code, i) => [code, 0x80 + i]));

/** What its encoding is called where users see it. */
export function encodingLabel(encoding: TextEncoding): string {
  return { 'utf-8': 'UTF-8', 'windows-1252': 'Windows-1252 (ANSI)', 'utf-16le': 'UTF-16 LE', 'utf-16be': 'UTF-16 BE' }[encoding];
}

/**
 * A file's encoding: UTF-16 by its byte order mark; UTF-8 if all of it is
 * valid UTF-8 (read through); otherwise Windows-1252, which reads any byte.
 */
export async function detectEncoding(path: string): Promise<TextEncoding> {
  const file = await open(path, 'r');
  try {
    const head = Buffer.alloc(3);
    const { bytesRead } = await file.read(head, 0, 3, 0);
    if (bytesRead >= 2 && head[0] === 0xff && head[1] === 0xfe) { return 'utf-16le'; }
    if (bytesRead >= 2 && head[0] === 0xfe && head[1] === 0xff) { return 'utf-16be'; }
  } finally {
    await file.close();
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20 })) {
      decoder.decode(chunk as Buffer, { stream: true });
    }
    decoder.decode();
    return 'utf-8';
  } catch {
    return 'windows-1252';
  }
}

/** Decode Windows-1252 bytes. */
export function decodeCp1252(bytes: Buffer): string {
  let text = bytes.toString('latin1');
  if (/[\x80-\x9f]/.test(text)) {
    text = text.replace(/[\x80-\x9f]/g, c => String.fromCharCode(CP1252_HIGH[c.charCodeAt(0) - 0x80]));
  }
  return text;
}

/** Windows-1252's byte for a character, if it has one. */
function cp1252Byte(code: number): number | undefined {
  return code < 0x80 || (code >= 0xa0 && code <= 0xff) ? code : CP1252_BYTE.get(code);
}

/** A text's characters Windows-1252 has no byte for (at most `max`). */
export function notInCp1252(text: string, max = 5): string[] {
  const missing: string[] = [];
  for (const ch of text) {
    if (ch.length === 1 && cp1252Byte(ch.charCodeAt(0)) !== undefined) { continue; }
    if (!missing.includes(ch)) { missing.push(ch); }
    if (missing.length >= max) { break; }
  }
  return missing;
}

/** Encode text as Windows-1252; characters it has no byte for: an error naming them. */
export function encodeCp1252(text: string): Buffer {
  const out = Buffer.allocUnsafe(text.length);
  for (let i = 0; i < text.length; i++) {
    const byte = cp1252Byte(text.charCodeAt(i));
    if (byte === undefined) { throw new UnencodableError(notInCp1252(text)); }
    out[i] = byte;
  }
  return out;
}

/** Text with characters its file's encoding can't hold. */
export class UnencodableError extends Error {
  constructor(readonly characters: string[]) {
    super(`characters Windows-1252 can't hold: ${characters.map(c => JSON.stringify(c)).join(', ')}`);
  }
}

/** A decoder of `encoding` to UTF-8 text, piece by piece (a character cut between pieces is kept for the next). */
export function decoderFor(encoding: Exclude<TextEncoding, 'utf-8'>): (bytes: Buffer, last: boolean) => string {
  if (encoding === 'windows-1252') { return bytes => decodeCp1252(bytes); }
  let carry: Buffer = Buffer.alloc(0);
  let first = true;
  const decoder = new TextDecoder('utf-16le');
  return (bytes, last) => {
    let data = carry.length > 0 ? Buffer.concat([carry, bytes]) : bytes;
    const even = data.length - (data.length % 2);
    carry = Buffer.from(data.subarray(even));
    data = data.subarray(0, even);
    if (encoding === 'utf-16be') { data = Buffer.from(data).swap16(); }
    // Its byte order mark is the file's: not part of the text
    if (first && data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) { data = data.subarray(2); }
    first = false;
    return decoder.decode(data, { stream: !last });
  };
}

/** An encoder of UTF-8 text to `encoding` (UTF-16: its byte order mark first). */
export function encoderFor(encoding: Exclude<TextEncoding, 'utf-8'>): (text: string, first: boolean) => Buffer {
  if (encoding === 'windows-1252') { return text => encodeCp1252(text); }
  return (text, first) => {
    const bytes = Buffer.from((first ? '﻿' : '') + text, 'utf16le');
    return encoding === 'utf-16be' ? bytes.swap16() : bytes;
  };
}

/**
 * A UTF-8 copy of a file in `encoding`, in a folder of its own (the
 * caller removes `dir`), under the file's own name.
 */
export async function utf8Copy(path: string, encoding: Exclude<TextEncoding, 'utf-8'>): Promise<{ path: string; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'duckcsv-text-'));
  const copy = join(dir, basename(path));
  const out = await open(copy, 'w');
  try {
    const decode = decoderFor(encoding);
    for await (const chunk of createReadStream(path, { highWaterMark: 4 << 20 })) {
      await out.write(decode(chunk as Buffer, false));
    }
    await out.write(decode(Buffer.alloc(0), true));
  } finally {
    await out.close();
  }
  return { path: copy, dir };
}

/** Write a UTF-8 file's text in `encoding`, piece by piece. */
export async function writeEncoded(utf8Path: string, encoding: Exclude<TextEncoding, 'utf-8'>, write: (bytes: Buffer) => Promise<void>): Promise<void> {
  const decoder = new TextDecoder('utf-8');
  const encode = encoderFor(encoding);
  let first = true;
  for await (const chunk of createReadStream(utf8Path, { highWaterMark: 4 << 20 })) {
    await write(encode(decoder.decode(chunk as Buffer, { stream: true }), first));
    first = false;
  }
  const rest = decoder.decode();
  if (rest || first) { await write(encode(rest, first)); }
}
