/**
 * A CSV file's records from its lines (see lineIndex): a line inside a
 * quoted value goes on with the record before it. And the fields of
 * records, as written (to put a change of the file back, see ChangesPanel).
 */

import { open } from 'fs/promises';
import { LineIndex } from './lineIndex';

const CHUNK = 4 << 20;

/**
 * The record each line is part of (-1: one of the `skip` lines before the
 * table). Quotes are counted: a line ends inside a quoted value when it
 * has an odd number of them, from where its record started (a quote after
 * the `escape` character, when it is not the quote, not counted).
 */
export async function recordOfLines(path: string, index: LineIndex, quote: string, skip = 0, escape = ''): Promise<Int32Array> {
  const records = new Int32Array(index.count);
  if (index.count === 0) { return records; }
  const code = quote ? quote.charCodeAt(0) : -1;
  const escapeCode = escape && escape !== quote ? escape.charCodeAt(0) : -1;
  const state: ScanState = { line: 0, record: -1, inQuotes: false, escaped: false };
  const file = await open(path, 'r');
  try {
    const end = index.starts[index.count];
    const buffer = Buffer.allocUnsafe(Math.min(CHUNK, Math.max(index.unit, end - index.starts[0])));
    for (let position = index.starts[0]; position < end;) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, end - position), position);
      const usable = bytesRead - (bytesRead % index.unit);
      if (usable === 0) { break; }
      scanRecords(buffer, usable, position, index, code, escapeCode, skip, state, records);
      position += usable;
    }
  } finally {
    await file.close();
  }
  return records;
}

interface ScanState {
  /** The next line to give its record. */
  line: number;
  record: number;
  inQuotes: boolean;
  /** The last character was the escape one, inside quotes: the next is taken as it is. */
  escaped: boolean;
}

/** Bytes [0, length) of `buffer`, at `base` in the file: each line starting there given its record. */
function scanRecords(
  buffer: Buffer, length: number, base: number, index: LineIndex, quote: number, escape: number, skip: number, state: ScanState, records: Int32Array
): void {
  let { line, record, inQuotes, escaped } = state;
  const unit = index.unit;
  const bigEndian = index.encoding === 'utf-16be';
  let next = line < index.count ? index.starts[line] : Infinity;
  for (let i = 0; i < length; i += unit) {
    const at = base + i;
    while (at >= next) {
      if (line < skip) {
        records[line] = -1;
      } else {
        if (!inQuotes) { record++; }
        records[line] = record;
      }
      line++;
      next = line < index.count ? index.starts[line] : Infinity;
    }
    const byte = unit === 1 ? buffer[i] : bigEndian ? (buffer[i] === 0 ? buffer[i + 1] : -1) : (buffer[i + 1] === 0 ? buffer[i] : -1);
    if (escaped) { escaped = false; continue; }
    if (line <= skip) { continue; }
    if (inQuotes && byte === escape) { escaped = true; continue; }
    if (byte === quote) { inQuotes = !inQuotes; }
  }
  Object.assign(state, { line, record, inQuotes, escaped });
}

/**
 * The records of `text` (whole records, as the file writes them), each its
 * fields as written: quotes taken off, two quotes one (or, with an `escape`
 * character that is not the quote, the character after it as it is).
 * Blank lines are no records (DuckDB reads none from them).
 */
export function parseRecords(text: string, delimiter: string, quote: string, escape = ''): string[][] {
  const escapes = !!escape && escape !== quote;
  const records: string[][] = [];
  let fields: string[] = [];
  let field = '';
  let quoted = false;
  let started = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (escapes && text.startsWith(escape, i) && i + escape.length < text.length) {
        i += escape.length;
        field += text[i];
        continue;
      }
      if (quote && text.startsWith(quote, i)) {
        if (text.startsWith(quote, i + quote.length)) { field += quote; i += 2 * quote.length - 1; continue; }
        quoted = false;
        i += quote.length - 1;
        continue;
      }
      field += c;
      continue;
    }
    if (quote && field === '' && text.startsWith(quote, i)) {
      quoted = true;
      started = true;
      i += quote.length - 1;
      continue;
    }
    if (text.startsWith(delimiter, i)) {
      fields.push(field);
      field = '';
      started = true;
      i += delimiter.length - 1;
      continue;
    }
    if (c === '\r' || c === '\n') {
      if (c === '\r' && text[i + 1] === '\n') { i++; }
      if (started || field !== '') { fields.push(field); records.push(fields); }
      fields = [];
      field = '';
      started = false;
      continue;
    }
    field += c;
    started = true;
  }
  if (started || field !== '') { fields.push(field); records.push(fields); }
  return records;
}
