/**
 * What DuckDB's reading of a CSV file forgets, and saving must write back as
 * it was: the blank lines between its records, and the fields written
 * between quotes (or not) unlike the rest of their column ("Ann" among
 * unquoted names, an empty "" field). Read from the file itself, in the
 * background after it loads, by row id (the record's number): a row moved or
 * deleted takes its own along.
 *
 * Files with neither (most of them) are told apart at memory speed first, and
 * keep the fast writer.
 */

import { open } from 'fs/promises';
import { QuotedColumn } from '../shared/csvUtils';
import { decodeCp1252 } from '../shared/textEncoding';

export interface CsvFidelity {
  /**
   * The lines that are no record, before the record of each row (by its row id; -1: before the header): blank
   * ones ('') and comment ones (their text), and the lines DuckDB skipped at the top. `trailing`: after the last.
   */
  before: Map<number, string[]>;
  trailing: string[];
  /** Fields quoted though their column's style leaves them unquoted: by column position, row ids. */
  quotedCells: Map<number, number[]>;
  /**
   * Fields unquoted though their column's style quotes them (an empty field in a column quoting its values), or
   * though they have a quote in them (5" pipe): same.
   */
  plainCells: Map<number, number[]>;
}

export interface FidelityDialect {
  delimiter: string;
  quote: string;
  /** What escapes a quote inside quotes: the quote itself (doubled), or another character. */
  escape: string;
  header: boolean;
  /** Lines before the table. */
  skip: number;
  /** The character starting a comment line ('' for none): such lines are no records. */
  comment?: string;
  /** Not UTF-8: the file's bytes are read in it (see asciiChunks). */
  encoding?: 'windows-1252' | 'utf-16le' | 'utf-16be';
  /** How each column is quoted (see quotedFields), by position. */
  styles: QuotedColumn[];
  /** The records the table holds: the file must have as many, else its rows are not those records. */
  records: number;
}

const CHUNK = 4 << 20;
const NL = 0x0a;
const CR = 0x0d;

/**
 * `length` bytes of the file from `position`, into `buffer` at `offset`: the file is open only while it is read
 * (a long scan must not keep it from being replaced, on Windows, or listed as open).
 */
async function readChunk(path: string, buffer: Buffer, offset: number, length: number, position: number): Promise<number> {
  const file = await open(path, 'r');
  try {
    return (await file.read(buffer, offset, length, position)).bytesRead;
  } finally {
    await file.close();
  }
}

/**
 * The file's text in pieces, each byte a character of ASCII (what the scan looks for: delimiters, quotes, line
 * breaks) or 0x80 for any other: a UTF-16 file's two-byte units are read as such, a byte order mark left out.
 * A piece is valid until the next is asked for.
 */
async function* asciiChunks(path: string, encoding: FidelityDialect['encoding']): AsyncGenerator<Buffer> {
  const wide = encoding === 'utf-16le' || encoding === 'utf-16be';
  const little = encoding === 'utf-16le';
  const buffer = Buffer.allocUnsafe(CHUNK);
  let left: number | undefined;
  for (let position = 0, first = true; ; first = false) {
    const bytesRead = await readChunk(path, buffer, 0, CHUNK, position);
    if (bytesRead === 0) { return; }
    position += bytesRead;
    let view = buffer.subarray(0, bytesRead);
    if (wide) {
      // Units of two bytes: one cut between pieces goes with the next
      let bytes = left === undefined ? view : Buffer.concat([Buffer.from([left]), view]);
      left = undefined;
      if (bytes.length % 2 === 1) { left = bytes[bytes.length - 1]; bytes = bytes.subarray(0, bytes.length - 1); }
      const out = Buffer.allocUnsafe(bytes.length / 2);
      for (let i = 0, k = 0; i < bytes.length; i += 2, k++) {
        const lo = little ? bytes[i] : bytes[i + 1];
        const hi = little ? bytes[i + 1] : bytes[i];
        out[k] = hi === 0 && lo < 0x80 ? lo : 0x80;
      }
      view = out;
      // A byte order mark (U+FEFF) first
      if (first && bytes.length >= 2 && bytes[0] === (little ? 0xff : 0xfe) && bytes[1] === (little ? 0xfe : 0xff)) { view = out.subarray(1); }
    } else if (first && view[0] === 0xef && view[1] === 0xbb && view[2] === 0xbf) {
      view = view.subarray(3);
    }
    yield view;
  }
}

/** Whether the file has a quote or a blank line at all, by memory-speed searches (carrying a byte between chunks). */
async function mayDiffer(path: string, quote: number, comment: number, skip: number, encoding: FidelityDialect['encoding']): Promise<boolean> {
  // Lines before the table are kept
  if (skip > 0) { return true; }
  let carry = -1;
  let first = true;
  for await (const piece of asciiChunks(path, encoding)) {
    const view = carry >= 0 ? Buffer.concat([Buffer.from([carry]), piece]) : piece;
    if (quote >= 0 && view.includes(quote)) { return true; }
    if (comment >= 0 && view.includes(comment)) { return true; }
    // A blank line: two line breaks in a row (\n\n, \n\r of \n\r\n, \r\r); or the file's first byte one
    if (view.includes('\n\n') || view.includes('\n\r') || view.includes('\r\r')) { return true; }
    if (first && (view[0] === NL || view[0] === CR)) { return true; }
    first = false;
    carry = view.length > 0 ? view[view.length - 1] : carry;
  }
  return false;
}

interface Scan {
  /** Lines of the table (after the lines to skip) not yet reached: the lines to skip left. */
  skipLines: number;
  atStart: boolean;
  /** The line break just read was a \r: a \n after it is part of it. */
  afterCR: boolean;
  inQuotes: boolean;
  /** The quote just read inside quotes: closes the field, or (a quote after it) is one of two. */
  closed: boolean;
  /** The character just read inside quotes was the escape one (not the quote). */
  escaped: boolean;
  fieldQuoted: boolean;
  empty: boolean;
  needed: boolean;
  hasQuote: boolean;
  column: number;
  /** The record in the table (-1: the header, still to come when the file has one). */
  record: number;
  /** The lines before the next record (blank ones, comments, those skipped). */
  pending: string[];
  /** A line being read to keep its text (a skipped one, a comment): its bytes. */
  line: number[];
  /** The line being read is a comment. */
  comment: boolean;
}

/** Scan the file's records, or undefined when there is nothing to keep (or the file isn't what the table holds). */
export async function scanCsvFidelity(path: string, dialect: FidelityDialect): Promise<CsvFidelity | undefined> {
  const { delimiter, quote, escape } = dialect;
  const single = (c: string) => c.length === 1 && c.charCodeAt(0) < 128;
  const comment = dialect.comment ?? '';
  if (!single(delimiter) || (quote && !single(quote)) || (escape && !single(escape)) || (comment && !single(comment))) { return undefined; }
  // The text of lines kept is read from the bytes: not in a file of two-byte units (a comment or lines skipped there are not kept)
  const wide = dialect.encoding === 'utf-16le' || dialect.encoding === 'utf-16be';
  if (wide && (comment || dialect.skip > 0)) { return undefined; }
  // No quote character (read without quotes): a " in a field is no quoting, and kept as it is
  const q = quote ? quote.charCodeAt(0) : -1;
  const DOUBLE_QUOTE = 0x22;
  const c = comment ? comment.charCodeAt(0) : -1;
  if (!(await mayDiffer(path, q >= 0 ? q : DOUBLE_QUOTE, c, dialect.skip, dialect.encoding))) { return undefined; }
  const text = (bytes: number[]): string => (dialect.encoding === 'windows-1252' ? decodeCp1252(Buffer.from(bytes)) : Buffer.from(bytes).toString('utf8'));

  const d = delimiter.charCodeAt(0);
  const esc = quote && escape && escape !== quote ? escape.charCodeAt(0) : -1;
  const columns = dialect.styles.length;
  const result: CsvFidelity = { before: new Map(), trailing: [], quotedCells: new Map(), plainCells: new Map() };
  const s: Scan = {
    skipLines: dialect.skip, atStart: true, afterCR: false, inQuotes: false, closed: false, escaped: false,
    fieldQuoted: false, empty: true, needed: false, hasQuote: false, column: 0, record: dialect.header ? -1 : 0, pending: [], line: [], comment: false,
  };
  let records = 0;

  const endField = () => {
    if (s.record >= 0 && s.column < columns) {
      const style = dialect.styles[s.column];
      if (s.fieldQuoted) {
        // Quoted though nothing needs it, and its column doesn't
        if (!s.needed && !(style === 'all' || (style === 'values' && !s.empty))) { add(result.quotedCells, s.column, s.record); }
      } else if (s.hasQuote || style === 'all' || (style === 'values' && !s.empty)) {
        // Unquoted though its column quotes, or with a quote in it (5" pipe)
        add(result.plainCells, s.column, s.record);
      }
    }
    s.column++;
    s.fieldQuoted = false;
    s.empty = true;
    s.needed = false;
    s.hasQuote = false;
  };
  const endRecord = () => {
    endField();
    if (s.record >= 0) { records++; }
    s.record++;
    s.column = 0;
    s.atStart = true;
  };
  const add = (cells: Map<number, number[]>, column: number, row: number) => {
    const list = cells.get(column);
    if (list) { list.push(row); } else { cells.set(column, [row]); }
  };

  /** One chunk: a synchronous loop (state kept in locals would be slower to hand back and forth than in `s`). */
  const scan = (view: Buffer, from: number) => {
    for (let i = from; i < view.length; i++) {
      const b = view[i];
      if (s.skipLines > 0) {
        // Lines before the table: counted by their breaks, whatever is in them; their text is kept
        if (b === NL && s.afterCR) { s.afterCR = false; continue; }
        s.afterCR = b === CR;
        if (b === NL || b === CR) { s.skipLines--; s.pending.push(text(s.line)); s.line = []; } else { s.line.push(b); }
        continue;
      }
      if (s.comment) {
        // A comment line: its text is kept
        if (b === NL || b === CR) { s.afterCR = b === CR; s.comment = false; s.pending.push(text(s.line)); s.line = []; } else { s.line.push(b); }
        continue;
      }
      if (s.inQuotes) {
        if (s.escaped) { s.escaped = false; s.needed = true; s.empty = false; continue; }
        if (b === esc) { s.escaped = true; continue; }
        if (b === q) { s.inQuotes = false; s.closed = true; continue; }
        if (b === d || b === NL || b === CR) { s.needed = true; }
        s.empty = false;
        continue;
      }
      if (s.closed) {
        s.closed = false;
        // Two quotes in a row inside quotes: one quote, still inside
        if (b === q && esc < 0) { s.inQuotes = true; s.needed = true; s.empty = false; continue; }
      }
      if (b === NL && s.afterCR) { s.afterCR = false; continue; }
      s.afterCR = false;
      if (b === NL || b === CR) {
        s.afterCR = b === CR;
        if (s.atStart) { s.pending.push(''); } else { endRecord(); }
        continue;
      }
      if (s.atStart && b === c) { s.comment = true; s.line = [b]; continue; }
      if (s.atStart) {
        s.atStart = false;
        if (s.pending.length > 0) { result.before.set(s.record, s.pending); s.pending = []; }
      }
      if (b === d) { endField(); continue; }
      if (b === q && s.empty && !s.fieldQuoted) { s.fieldQuoted = true; s.inQuotes = true; continue; }
      if (b === q || (q < 0 && b === DOUBLE_QUOTE)) { s.hasQuote = true; }
      s.empty = false;
    }
  };

  for await (const view of asciiChunks(path, dialect.encoding)) {
    scan(view, 0);
    // Let the extension host work between chunks
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  // A last record without its line break
  // (a comment line without its line break is the last line)
  if (s.comment) { s.pending.push(text(s.line)); }
  if (!s.atStart) { endRecord(); } else { result.trailing = s.pending; }
  if (records !== dialect.records) { return undefined; }
  const none = result.before.size === 0 && result.trailing.length === 0 && result.quotedCells.size === 0 && result.plainCells.size === 0;
  return none ? undefined : result;
}
