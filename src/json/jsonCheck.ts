/**
 * Whether a text is JSON, read in pieces (a file of any size, never held
 * whole): its grammar followed byte by byte — objects, lists, strings and
 * their escapes, numbers, true, false, null. A file of several values (one
 * per line) is JSON when each of them is.
 */

const enum Expect {
  /** A value. */
  Value,
  /** A value, or the end of the list just opened. */
  ValueOrEnd,
  /** A key, or the end of the object just opened. */
  KeyOrEnd,
  /** A key (after a comma in an object). */
  Key,
  /** The colon after a key. */
  Colon,
  /** A comma, or the end of the list or object. */
  CommaOrEnd,
  /** Nothing more (after the value of the file); another value if `several`. */
  Done,
}

const SPACE = new Set([0x20, 0x09, 0x0a, 0x0d]);
const BOM = [0xef, 0xbb, 0xbf];

export class JsonChecker {
  private readonly stack: number[] = [];
  private expect = Expect.Value;
  private inString = false;
  private escaped = false;
  /** The string being read is a key. */
  private key = false;
  /** A number or a literal being read. */
  private word = '';
  private failed = false;
  private values = 0;
  /** The first bytes, while they may be a UTF-8 byte order mark (not JSON's). */
  private head: number[] | undefined = [];

  /** `several`: a file of several values (one per line). */
  constructor(private readonly several = false) {}

  push(bytes: Uint8Array): void {
    let i = 0;
    // A byte order mark first, though cut between pieces
    for (; this.head && i < bytes.length; i++) {
      this.head.push(bytes[i]);
      if (bytes[i] !== BOM[this.head.length - 1]) { this.pushHead(); i++; break; }
      if (this.head.length === BOM.length) { this.head = undefined; }
    }
    for (; i < bytes.length && !this.failed; i++) { this.byte(bytes[i]); }
  }

  /** The first bytes were not a byte order mark: read as the text's. */
  private pushHead(): void {
    const head = this.head ?? [];
    this.head = undefined;
    for (const b of head) { if (!this.failed) { this.byte(b); } }
  }

  /** Whether all of it was JSON. */
  end(): boolean {
    if (this.head) { this.pushHead(); }
    if (this.word) { this.endWord(); }
    return !this.failed && !this.inString && this.stack.length === 0 && (this.expect === Expect.Done || (this.several && this.values > 0 && this.expect === Expect.Value));
  }

  private byte(b: number): void {
    if (this.inString) {
      if (this.escaped) { this.escaped = false; return; }
      if (b === 0x5c) { this.escaped = true; return; }
      if (b === 0x22) { this.inString = false; this.afterString(); return; }
      if (b < 0x20) { this.failed = true; }
      return;
    }
    if (this.word) {
      // A number or literal goes on while its characters do
      if ((b >= 0x30 && b <= 0x39) || (b >= 0x61 && b <= 0x7a) || b === 0x2b || b === 0x2d || b === 0x2e || b === 0x45) {
        this.word += String.fromCharCode(b);
        return;
      }
      this.endWord();
      if (this.failed) { return; }
    }
    if (SPACE.has(b)) { return; }
    switch (this.expect) {
      case Expect.Done:
        if (!this.several) { this.failed = true; return; }
        this.expect = Expect.Value;
        this.value(b);
        return;
      case Expect.Value:
        this.value(b);
        return;
      case Expect.ValueOrEnd:
        if (b === 0x5d) { this.close(0x5b); return; }
        this.value(b);
        return;
      case Expect.KeyOrEnd:
        if (b === 0x7d) { this.close(0x7b); return; }
        this.startKey(b);
        return;
      case Expect.Key:
        this.startKey(b);
        return;
      case Expect.Colon:
        if (b !== 0x3a) { this.failed = true; return; }
        this.expect = Expect.Value;
        return;
      case Expect.CommaOrEnd: {
        const top = this.stack[this.stack.length - 1];
        if (b === 0x2c) { this.expect = top === 0x7b ? Expect.Key : Expect.Value; return; }
        if ((b === 0x7d && top === 0x7b) || (b === 0x5d && top === 0x5b)) { this.close(top); return; }
        this.failed = true;
        return;
      }
    }
  }

  private value(b: number): void {
    if (b === 0x7b) { this.stack.push(0x7b); this.expect = Expect.KeyOrEnd; return; }
    if (b === 0x5b) { this.stack.push(0x5b); this.expect = Expect.ValueOrEnd; return; }
    if (b === 0x22) { this.inString = true; this.key = false; return; }
    if (b === 0x2d || (b >= 0x30 && b <= 0x39) || b === 0x74 || b === 0x66 || b === 0x6e) { this.word = String.fromCharCode(b); return; }
    this.failed = true;
  }

  private startKey(b: number): void {
    if (b !== 0x22) { this.failed = true; return; }
    this.inString = true;
    this.key = true;
  }

  private afterString(): void {
    if (this.key) { this.key = false; this.expect = Expect.Colon; return; }
    this.afterValue();
  }

  private endWord(): void {
    const word = this.word;
    this.word = '';
    if (!/^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)$/.test(word)) { this.failed = true; return; }
    this.afterValue();
  }

  private close(open: number): void {
    if (this.stack.pop() !== open) { this.failed = true; return; }
    this.afterValue();
  }

  private afterValue(): void {
    if (this.stack.length > 0) { this.expect = Expect.CommaOrEnd; return; }
    this.expect = Expect.Done;
    this.values++;
  }
}

/** Whether `text` (in pieces) is JSON. */
export async function isJson(pieces: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, several = false): Promise<boolean> {
  const checker = new JsonChecker(several);
  for await (const piece of pieces) { checker.push(piece); }
  return checker.end();
}
