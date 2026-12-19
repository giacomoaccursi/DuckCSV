/**
 * A JSON file read as a tree, of any size: never parsed whole. Its bytes are
 * scanned in pieces; a container's scan records how many items it has and
 * where every CHECKPOINT-th one starts, so any part of it is read again
 * from the nearest one. Only the items asked for are decoded.
 *
 * A file of several values (NDJSON, JSON Lines) is a list of them: its
 * root has kind 'lines'.
 */

import { createReadStream } from 'fs';
import { mkdtemp, open, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { basename, join } from 'path';
import { PieceText } from './PieceText';
import { writeFileAtomic } from '../shared/atomicWrite';
import { patchJson } from './patchJson';
import { isJson } from './jsonCheck';

export type JsonKind = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null';
/** Keys and indexes from the root; '*' (in writeList) stands for every item of a list. */
export type JsonPath = (string | number)[];

/** A value as the tree shows it. */
export interface JsonNode {
  key: string | number;
  kind: JsonKind;
  /** Scalars: the text shown (a string decoded), possibly cut. */
  value?: string;
  /** A value cut: its size in the file, in bytes. */
  bytes?: number;
  /** Objects and lists: how many keys / items. */
  count?: number;
  /** Objects: their first keys. */
  keys?: string[];
  /** Lists: the kind of their first item. */
  itemKind?: JsonKind;
  /** Lists and objects, when asked for: how they start (`{id: 1, name: "Ann", …}`). */
  preview?: string;
  /** An object in a list, when asked for (the grid's rows): its keys and values. */
  cells?: JsonNode[];
}

/** A change made: enough to undo and redo it. */
export interface JsonEdit {
  start: number;
  removed: Buffer;
  inserted: Buffer;
  /** The list or object whose items changed (read again). */
  parent?: number;
  /** How many items `parent` gained (1) or lost (-1). */
  items?: number;
  /** The whole value of the file replaced. */
  root: boolean;
  /**
   * A change in several places (a key added to every item of a list): each
   * part at its place in the text before the change, in order; `removed`
   * and `inserted` are then empty.
   */
  parts?: JsonEditPart[];
}

export interface JsonEditPart {
  start: number;
  removed: Buffer;
  inserted: Buffer;
}

/** A list of the file (see JsonDocument.lists). */
export interface JsonList {
  /** With '*' for the lists in every item of a list. */
  path: JsonPath;
  /** Its items (not for the lists of every item). */
  count?: number;
  itemKind: JsonKind;
}

export interface JsonMatch {
  path: JsonPath;
  /** The key or value found (decoded, possibly cut). */
  text: string;
  /** Whether the key matched (else the value). */
  inKey: boolean;
}

/** Thrown when the file stops being JSON. */
export class JsonSyntaxError extends Error {}

type ContainerKind = 'object' | 'array' | 'lines';

/** Where a value is in the file. */
interface Ref {
  kind: JsonKind | 'lines';
  /** Its first byte (the virtual list of a file of several values: -1). */
  start: number;
  /** After its last byte. */
  end: number;
}

/** A container scanned through. */
interface Scanned {
  /** -1: only its first checkpoints are known (it changed after them, see afterChange). */
  count: number;
  /** After its closing bracket (the end of the text, for a file of several values); -1: not known. */
  end: number;
  /** Where item i * CHECKPOINT starts (its key, in an object). */
  checkpoints: number[];
}

/** An item met while scanning a container. */
interface Child {
  index: number;
  key?: string;
  kind: JsonKind;
  /** Where the item starts: its key in an object, else its value. */
  itemStart: number;
  /** After its key (in an object). */
  keyEnd?: number;
  /** Its value, from its first byte to after its last. */
  start: number;
  end: number;
  count: number;
  keys: string[];
  itemKind?: JsonKind;
}

const CHUNK = 1 << 20;
/** What a scan reads at first (then four times more each time, up to CHUNK). */
const FIRST_READ = 16 << 10;
export const CHECKPOINT = 1000;
/** The longest scalar text sent to the tree. */
const SCALAR_LIMIT = 400;
/** Keys longer than this (in bytes) are cut. */
const KEY_LIMIT = 1024;
const FIRST_KEYS = 3;

const OBJ = 0x7b, OBJ_END = 0x7d, ARR = 0x5b, ARR_END = 0x5d, QUOTE = 0x22, BACKSLASH = 0x5c, COMMA = 0x2c, COLON = 0x3a;

function isSpace(b: number): boolean {
  return b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09;
}

/**
 * Inside a string, from `i`: where its closing quote is in `buf`, or -1 when
 * the string goes on past it (`escaped`: `buf` ends in the middle of an escape).
 */
function closingQuote(buf: Buffer, i: number): { at: number; escaped: boolean } {
  for (;;) {
    const quote = buf.indexOf(QUOTE, i);
    const end = quote < 0 ? buf.length : quote;
    let k = end;
    while (k > i && buf[k - 1] === BACKSLASH) { k--; }
    const odd = ((end - k) & 1) === 1;
    if (quote < 0) { return { at: -1, escaped: odd }; }
    if (!odd) { return { at: quote, escaped: false }; }
    i = quote + 1;
  }
}

function scalarKind(b: number): JsonKind | undefined {
  if (b === 0x74 || b === 0x66) { return 'boolean'; }
  if (b === 0x6e) { return 'null'; }
  if (b === 0x2d || (b >= 0x30 && b <= 0x39)) { return 'number'; }
  return undefined;
}

/** A string's raw bytes (without quotes) as text: escapes decoded when possible. */
function decodeString(raw: Buffer, cut = false): string {
  let text = raw.toString('utf8');
  if (cut) {
    // A character or an escape cut in two
    text = text.replace(/\uFFFD+$/, '').replace(/\\(u[0-9a-fA-F]{0,3})?$/, '');
  }
  try {
    return JSON.parse(`"${text}"`);
  } catch {
    return text;
  }
}

export class JsonDocument {
  private scanned = new Map<number, Scanned>();
  private readonly refs = new Map<string, Ref>();
  private root!: Ref;

  /** A part of the file read already (see inMemory): read from it, not the file. */
  private memory: { buf: Buffer; base: number } | undefined;

  private constructor(private readonly text: PieceText, readonly filePath: string, private readonly lines: boolean) {}

  /** The text's size, in bytes (with the changes made). */
  get size(): number {
    return this.text.size;
  }

  /** The same text, its bytes `base` to `base + buf.length` read from `buf`. */
  private inMemory(buf: Buffer, base: number): JsonDocument {
    const doc = new JsonDocument(this.text, this.filePath, this.lines);
    doc.memory = { buf, base };
    doc.root = this.root;
    return doc;
  }

  /**
   * Open `filePath`. A file of several values (or `lines`: a .ndjson / .jsonl
   * file) has a list of them as its root.
   */
  static async open(filePath: string, lines = false): Promise<JsonDocument> {
    const file = await open(filePath, 'r');
    try {
      const doc = new JsonDocument(new PieceText(file, (await file.stat()).size), filePath, lines);
      await doc.readRoot(lines);
      return doc;
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  async close(): Promise<void> {
    await this.text.close();
    await this.dropCopy();
  }

  /** The root: its kind and, for a list or an object, its size. */
  get rootKind(): JsonKind | 'lines' {
    return this.root.kind;
  }

  /** After a UTF-8 byte order mark: 3, else 0. */
  private bom = 0;

  private async readRoot(lines: boolean): Promise<void> {
    const head = await this.read(0, Math.min(3, this.size));
    this.bom = head.length === 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf ? 3 : 0;
    // A list or an object: scanned once, if nothing follows it
    const first = lines ? -1 : await this.firstByte(this.bom);
    if (first >= 0) {
      const b = (await this.read(first, 1))[0];
      if (b === OBJ || b === ARR) {
        const ref: Ref = { kind: b === OBJ ? 'object' : 'array', start: first, end: this.size };
        const scan = await this.scan(ref, first + 1, 0);
        if (await this.firstByte(scan.end!) < 0) {
          this.root = { ...ref, end: scan.end! };
          this.scanned.set(first, scan);
          return;
        }
      }
    }
    await this.readValues(lines);
  }

  /** Where the first byte that is not a space is, from `from` (-1: none). */
  private async firstByte(from: number): Promise<number> {
    for (let pos = from; pos < this.size; pos += CHUNK) {
      const buf = await this.read(pos, Math.min(CHUNK, this.size - pos));
      for (let i = 0; i < buf.length; i++) { if (!isSpace(buf[i])) { return pos + i; } }
    }
    return -1;
  }

  /** The file's values: one is the root, several a list of them. */
  private async readValues(lines: boolean): Promise<void> {
    const all: Ref = { kind: 'lines', start: this.bom - 1, end: this.size };
    let first: Child | undefined;
    const scan = await this.scan(all, this.bom, 0, ch => { if (ch.index === 0) { first = { ...ch }; } });
    this.scanned.set(all.start, scan);
    if (!first) { throw new JsonSyntaxError(`"${basename(this.filePath)}" holds no JSON value.`); }
    this.root = scan.count === 1 && !lines ? { kind: first.kind, start: first.start, end: first.end } : all;
  }

  /** The root as a node of the tree. */
  async rootNode(): Promise<JsonNode> {
    const node: JsonNode = { key: '$', kind: this.root.kind === 'lines' ? 'array' : this.root.kind };
    if (this.root.kind === 'lines' || this.root.kind === 'array' || this.root.kind === 'object') {
      const [page, count] = await Promise.all([this.page(this.root, 0, 1), this.countOf(this.root)]);
      node.count = count;
      if (this.root.kind === 'object') { node.keys = (await this.page(this.root, 0, FIRST_KEYS)).map(c => c.key!); }
      else if (page[0]) { node.itemKind = page[0].kind; }
    } else {
      Object.assign(node, await this.scalar(this.root));
    }
    return node;
  }

  /**
   * The list best shown as a table when the file opens; null: the tree.
   * A list of objects (or a file of several values) is the table; so is the
   * one list of objects holding most of an object of a few keys (an API's
   * `{"status": …, "results": [...]}`). Anything else opens as a tree.
   */
  async tableToOpen(): Promise<JsonPath | null> {
    const root = this.root;
    if (root.kind === 'lines') { return []; }
    if (root.kind === 'array') { return (await this.page(root, 0, 1))[0]?.kind === 'object' ? [] : null; }
    if (root.kind !== 'object') { return null; }
    const KEYS = 50;
    const items = await this.page(root, 0, KEYS + 1);
    if (items.length > KEYS) { return null; }
    const lists = items.filter(ch => ch.kind === 'array' && ch.itemKind === 'object');
    if (lists.length !== 1 || lists[0].end - lists[0].start < (root.end - root.start) / 2) { return null; }
    return [lists[0].key!];
  }

  /**
   * The file's lists, from the root down: each with its size; a list in the
   * items of a list as the lists of every item (`$.orders[*].lines`, read in
   * the first item). At most `max`, looking at most `reads` lists and objects.
   */
  async lists(max = 60, reads = 300): Promise<JsonList[]> {
    const found: JsonList[] = [];
    const queue: { ref: Ref; path: JsonPath; depth: number }[] = [{ ref: this.root, path: [], depth: 0 }];
    while (queue.length > 0 && found.length < max && reads > 0) {
      const { ref, path, depth } = queue.shift()!;
      if (!isContainer(ref.kind) || depth > 6) { continue; }
      reads--;
      const list = ref.kind === 'array' || ref.kind === 'lines';
      if (list) {
        const every = path.includes('*');
        const items = await this.page(ref, 0, 1);
        if (items.length > 0) {
          found.push({ path, count: every ? undefined : await this.countOf(ref), itemKind: items[0].kind });
          // What is in its items: read in the first one
          queue.push({ ref: { kind: items[0].kind, start: items[0].start, end: items[0].end }, path: [...path, '*'], depth: depth + 1 });
        }
      } else {
        for (const ch of await this.page(ref, 0, 200)) {
          if (ch.kind === 'object' || ch.kind === 'array') {
            queue.push({ ref: { kind: ch.kind, start: ch.start, end: ch.end }, path: [...path, ch.key!], depth: depth + 1 });
          }
        }
      }
    }
    return found;
  }

  /** The position of each step of `path` in its list or object (where a key is among the keys). */
  async positions(path: JsonPath): Promise<number[]> {
    const positions: number[] = [];
    let ref = this.root;
    for (const segment of path) {
      if (typeof segment === 'number') {
        positions.push(segment);
      } else {
        let index = -1;
        if (ref.kind === 'object') {
          await this.scan(ref, ref.start + 1, 0, ch => { if (ch.key === segment) { index = ch.index; } return index >= 0; });
        }
        if (index < 0) { throw new Error(`${pathText(path)} is not in the file.`); }
        positions.push(index);
      }
      ref = (await this.resolveFrom(ref, [segment]))!;
      if (!ref) { throw new Error(`${pathText(path)} is not in the file.`); }
    }
    return positions;
  }

  /**
   * Items `from` to `from + limit` of the list or object at `path`, and how
   * many it has; with `previews`, how its lists and objects start. With
   * `cells`, the keys and values of each object of a list (one with more
   * keys than `cells`: none).
   */
  async children(path: JsonPath, from: number, limit: number, previews = false, cells = 0): Promise<{ count: number; nodes: JsonNode[] }> {
    const ref = await this.resolve(path);
    if (!isContainer(ref.kind)) { return { count: 0, nodes: [] }; }
    const count = await this.countOf(ref);
    const items = await this.page(ref, from, limit);
    const list = ref.kind !== 'object';
    const nodes = await Promise.all(items.map(async ch => {
      const node = await this.nodeOf(ch, previews);
      // An object in a list, as a row: its keys and values (not when it has more than `cells`)
      if (list && cells > 0 && ch.kind === 'object' && ch.count <= cells) {
        node.cells = await Promise.all((await this.page(ch, 0, cells)).map(key => this.nodeOf(key, previews)));
      }
      return node;
    }));
    return { count, nodes };
  }

  /** The JSON text of the value at `path`; undefined when larger than `maxBytes`. */
  async valueText(path: JsonPath, maxBytes: number): Promise<string | undefined> {
    const ref = await this.resolve(path);
    const start = Math.max(ref.start, 0);
    if (ref.end - start > maxBytes) { return undefined; }
    if (ref.kind !== 'lines') { return (await this.read(start, ref.end - start)).toString('utf8'); }
    // Several values: as the list they are
    const items: string[] = [];
    await this.forEachInMemory(ref, async (ch, doc) => { items.push((await doc.read(ch.start, ch.end - ch.start)).toString('utf8')); });
    return `[${items.join(',\n')}]`;
  }

  /** The kind of the value at `path` (undefined: there is none). */
  async kindAt(path: JsonPath): Promise<JsonKind | 'lines' | undefined> {
    return (await this.resolve(path).catch(() => undefined))?.kind;
  }

  // ─── Lists written out as tables ─────────────────────────────────────────

  /**
   * Write the list at `path` to `write` as a JSON array. With a '*' in the
   * path, the lists it leads to in every item of a list, one after the
   * other: each item an object with `parentKey` (the index of the item it
   * came from) first, and "parent_id" (that item's "id", when it has one
   * that is a plain value) — a value that is not an object is under "value".
   * More "*": the index at each, `parentKey`_2, _3… (the lines of every
   * line of every order: the order's index, then the line's).
   * `transform`: what to write of each item that is an object (its text as
   * it is, by default). Returns how many items were written.
   */
  async writeList(
    path: JsonPath, write: (text: string) => Promise<void>,
    { parentKey = 'parent_index', transform }: { parentKey?: string; transform?: (text: string) => string } = {}
  ): Promise<number> {
    const star = path.indexOf('*');
    let written = 0;
    // Written in pieces of about 1 MB
    let pending: string[] = [];
    let pendingSize = 0;
    const flush = async () => {
      if (pending.length > 0) { await write(pending.join('')); }
      pending = [];
      pendingSize = 0;
    };
    const out = async (text: string) => {
      pending.push(written === 0 ? `[${text}` : `,\n${text}`);
      pendingSize += text.length;
      written++;
      if (pendingSize > CHUNK) { await flush(); }
    };
    const list = path.slice(0, star < 0 ? path.length : star);
    const base = await this.resolve(list);
    if (base.kind !== 'array' && base.kind !== 'lines') { throw new Error(`${pathText(list)} is not a list.`); }
    const parentKeys = (level: number) => JSON.stringify(level === 0 ? parentKey : `${parentKey}_${level + 1}`);
    // The items of the lists `rest` leads to below `ref`, a "*" in it going
    // through every item of a list: each with the index of the item at each
    // "*" it went through (parent_index, parent_index_2…)
    const emit = async (doc: JsonDocument, ref: Ref, rest: JsonPath, indexes: number[], parentId: string): Promise<void> => {
      const next = rest.indexOf('*');
      const list = await doc.resolveFrom(ref, next < 0 ? rest : rest.slice(0, next));
      if (!list || list.kind !== 'array') { return; }
      await doc.forEachItem(list, async ch => {
        if (next >= 0) { await emit(doc, ch, rest.slice(next + 1), [...indexes, ch.index], parentId); return; }
        let raw = (await doc.read(ch.start, ch.end - ch.start)).toString('utf8');
        if (transform && ch.kind === 'object') { raw = transform(raw); }
        const prefix = indexes.map((index, level) => `${parentKeys(level)}:${index}`).join(',') + parentId;
        const empty = ch.kind === 'object' && /^\{\s*\}$/.test(raw);
        await out(ch.kind === 'object'
          ? `{${prefix}${empty ? '' : ','}${raw.slice(1)}`
          : `{${prefix},"value":${raw}}`);
      });
    };
    await this.forEachInMemory(base, async (item, doc) => {
      if (star < 0) {
        const text = (await doc.read(item.start, item.end - item.start)).toString('utf8');
        await out(transform && item.kind === 'object' ? transform(text) : text);
        return;
      }
      // Its item's id, to join the two tables on
      const id = item.kind === 'object' ? await doc.findKey(item as Ref, 'id') : undefined;
      const parentId = id && id.kind !== 'object' && id.kind !== 'array'
        ? `,"parent_id":${(await doc.read(id.start, id.end - id.start)).toString('utf8')}`
        : '';
      await emit(doc, item, path.slice(star + 1), [item.index], parentId);
    });
    await flush();
    await write(written === 0 ? '[]' : ']');
    return written;
  }

  /**
   * Every item of a container, in order, each with a document that has it in
   * memory: the items are read a few MB at a time.
   */
  private async forEachInMemory(ref: Ref, visit: (ch: Child, doc: JsonDocument) => Promise<void>): Promise<void> {
    const count = await this.countOf(ref);
    for (let from = 0; from < count; from += CHECKPOINT) {
      const items = await this.page(ref, from, CHECKPOINT);
      for (let i = 0; i < items.length;) {
        // As many items as fit in 16 MB (one at least)
        let j = i + 1;
        while (j < items.length && items[j].end - items[i].start <= 16 * CHUNK) { j++; }
        const start = items[i].start;
        const doc = this.inMemory(await this.read(start, items[j - 1].end - start), start);
        for (; i < j; i++) { await visit(items[i], doc); }
      }
    }
  }

  // ─── Changes ─────────────────────────────────────────────────────────────
  //
  // Each change replaces only the bytes of what changed: the rest of the
  // file stays as it is, byte for byte (spaces, key order, numbers).

  /** Whether the text was changed since it was read or saved. */
  get changed(): boolean {
    return this.text.changed || this.copyDir !== undefined;
  }

  /** Put the value `json` (JSON text) in place of the value at `path`. */
  async setValue(path: JsonPath, json: string): Promise<JsonEdit> {
    if (path.length === 0 && this.root.kind === 'lines') {
      throw new Error('This file holds several values: change them one at a time.');
    }
    const value = checkedJson(json, path.length === 1 && this.root.kind === 'lines');
    const ref = await this.resolve(path);
    return this.change(ref.start, ref.end, value, undefined, path.length === 0);
  }

  /** Rename the key `path` leads to. */
  async renameKey(path: JsonPath, key: string): Promise<JsonEdit> {
    const last = path[path.length - 1];
    if (typeof last !== 'string') { throw new Error(`${pathText(path)} is not a key.`); }
    const parentPath = path.slice(0, -1);
    const parent = await this.resolve(parentPath);
    const item = await this.findKey(parent, last);
    if (!item) { throw new Error(`${pathText(path)} is not in the file.`); }
    if (key !== last && await this.findKey(parent, key)) { throw new Error(`${pathText(parentPath)} already has the key ${JSON.stringify(key)}.`); }
    return this.change(item.itemStart, item.keyEnd!, JSON.stringify(key));
  }

  /** Remove the item (or key and value) `path` leads to, with its comma. */
  async remove(path: JsonPath): Promise<JsonEdit> {
    if (path.length === 0) { throw new Error("The file's value can't be removed: change it instead."); }
    const parent = await this.resolve(path.slice(0, -1));
    const index = await this.indexIn(parent, path);
    const items = await this.page(parent, Math.max(0, index - 1), index > 0 ? 3 : 2);
    const at = items.findIndex(c => c.index === index);
    const [prev, item, next] = [items[at - 1], items[at], items[at + 1]];
    if (parent.kind === 'lines' && !prev && !next) { throw new Error("The file's only value can't be removed: change it instead."); }
    // The comma (or line end) after it, or else the one before it
    const [start, end] = next ? [item.itemStart, next.itemStart] : prev ? [prev.end, item.end] : [item.itemStart, item.end];
    return this.change(start, end, '', parent.start, false, -1);
  }

  /**
   * Insert the value `json` in the list at `path` as its item `index` (its
   * size: at the end), or in the object at `path` under `key` (before its
   * key number `index`). Spaces and line breaks are those of the items around.
   */
  async insert(path: JsonPath, index: number, json: string, key?: string): Promise<JsonEdit> {
    const ref = await this.resolve(path);
    if (!isContainer(ref.kind)) { throw new Error(`${pathText(path)} is not a list or an object.`); }
    const object = ref.kind === 'object';
    if (object && key === undefined) { throw new Error('A key is needed to add to an object.'); }
    if (object && await this.findKey(ref, key!)) { throw new Error(`${pathText(path)} already has the key ${JSON.stringify(key)}.`); }
    const value = checkedJson(json, ref.kind === 'lines');
    const count = await this.countOf(ref);
    index = Math.max(0, Math.min(index, count));
    const near = count === 0 ? [] : await this.page(ref, Math.max(0, index - 1), 2);
    const before = near.find(c => c.index === index - 1);
    const after = near.find(c => c.index === index);
    const sibling = after ?? before;
    const colon = object && sibling ? (await this.read(sibling.keyEnd!, sibling.start - sibling.keyEnd!)).toString('utf8') : ': ';
    const item = object ? `${JSON.stringify(key)}${colon}${value}` : value;
    if (ref.kind === 'lines') {
      return after
        ? this.change(after.itemStart, after.itemStart, `${item}\n`, ref.start, false, 1)
        : this.change(before!.end, before!.end, `\n${item}`, ref.start, false, 1);
    }
    if (after) { return this.change(after.itemStart, after.itemStart, `${item},${await this.spaceBefore(after.itemStart)}`, ref.start, false, 1); }
    if (before) { return this.change(before.end, before.end, `,${await this.spaceBefore(before.itemStart)}${item}`, ref.start, false, 1); }
    return this.change(ref.start + 1, ref.start + 1, item, ref.start, false, 1);
  }

  /**
   * Give the object at `path` the value `json` under `key`: the key's value
   * replaced, or the key added at its end (none for null: a key missing
   * reads as null). The changes made (none or one).
   */
  async setKey(path: JsonPath, key: string, json: string): Promise<JsonEdit[]> {
    return this.setKeys(path, [key], json);
  }

  /**
   * As setKey, through objects inside it: `keys` lead from the object at
   * `path` to the value. An object on the way that is missing (or null)
   * is made, with the value in it.
   */
  async setKeys(path: JsonPath, keys: string[], json: string): Promise<JsonEdit[]> {
    let at = path;
    for (let i = 0; i < keys.length; i++) {
      const ref = await this.resolve(at);
      if (ref.kind !== 'object') { throw new Error(`${pathText(at)} is not an object: change it in the tree.`); }
      const child = await this.findKey(ref, keys[i]);
      const last = i === keys.length - 1;
      if (child && (last || child.kind === 'object')) {
        if (last) {
          // A list or object changed as a whole (the inspector sends the whole value): only what differs changes in its text
          const nested = child.kind === 'object' || child.kind === 'array';
          const text = nested ? patchJson((await this.read(child.start, child.end - child.start)).toString('utf8'), json) : json;
          return [await this.setValue([...at, keys[i]], text)];
        }
        at = [...at, keys[i]];
        continue;
      }
      if (child && child.kind !== 'null') { throw new Error(`${pathText([...at, keys[i]])} is not an object: change it in the tree.`); }
      // Missing (or null): made, with the value in it (none for null: missing reads as null)
      if (json.trim() === 'null' && !child) { return []; }
      const value = keys.slice(i + 1).reduceRight((inner, key) => `{${JSON.stringify(key)}: ${inner}}`, json);
      return child ? [await this.setValue([...at, keys[i]], value)] : [await this.insert(at, Number.MAX_SAFE_INTEGER, value, keys[i])];
    }
    return [];
  }

  /** Insert a copy of the item `path` leads to (in a list) after it. */
  async duplicate(path: JsonPath): Promise<JsonEdit> {
    const parentPath = path.slice(0, -1);
    const parent = await this.resolve(parentPath);
    const index = path[path.length - 1];
    if (typeof index !== 'number' || (parent.kind !== 'array' && parent.kind !== 'lines')) {
      throw new Error('Only an item of a list can be duplicated (the keys of an object are unique).');
    }
    const item = await this.resolve(path);
    return this.insert(parentPath, index + 1, (await this.read(item.start, item.end - item.start)).toString('utf8'));
  }

  // ─── A key in every item of a list (the grid's columns) ─────────────────
  //
  // One change in as many places as items: the list read once, the text
  // changed in one pass (see PieceText.replaceMany), undone in one step.

  /** Give each object of the list at `path` that lacks the key `key` the value `json`, at its end. */
  async addKeyToItems(path: JsonPath, key: string, json: string): Promise<JsonEdit> {
    const pretty = checkedJson(json, false);
    // (on one line in a file of one value per line)
    const oneLine = compactJson(pretty);
    return this.changeItems(path, `Every item of ${pathText(path)} has the key ${JSON.stringify(key)} already.`, async (doc, keys, item, lines) => {
      if (keys.some(k => k.key === key)) { return []; }
      const value = lines ? oneLine : pretty;
      const last = keys[keys.length - 1];
      if (!last) { return [{ start: item.start + 1, end: item.start + 1, text: `${JSON.stringify(key)}: ${value}` }]; }
      const colon = (await doc.read(last.keyEnd!, last.start - last.keyEnd!)).toString('utf8');
      // The spaces before its last key; none (its only key, on one line): one, if its colon has one
      const space = await doc.spaceBefore(last.itemStart) || (colon.includes(' ') ? ' ' : '');
      return [{ start: last.end, end: last.end, text: `,${space}${JSON.stringify(key)}${colon}${value}` }];
    });
  }

  /** Remove the key `key` (and its value) from each object of the list at `path` that has it. */
  async removeKeyFromItems(path: JsonPath, key: string): Promise<JsonEdit> {
    return this.changeItems(path, `No item of ${pathText(path)} has the key ${JSON.stringify(key)}.`, async (_doc, keys) => {
      const at = keys.findIndex(k => k.key === key);
      if (at < 0) { return []; }
      const [prev, it, next] = [keys[at - 1], keys[at], keys[at + 1]];
      // With the comma after it, or else the one before it (as remove)
      const [start, end] = next ? [it.itemStart, next.itemStart] : prev ? [prev.end, it.end] : [it.itemStart, it.end];
      return [{ start, end, text: '' }];
    });
  }

  /** Rename the key `key` to `to` in each object of the list at `path` that has it. */
  async renameKeyInItems(path: JsonPath, key: string, to: string): Promise<JsonEdit> {
    return this.changeItems(path, `No item of ${pathText(path)} has the key ${JSON.stringify(key)}.`, async (_doc, keys, item) => {
      const it = keys.find(k => k.key === key);
      if (!it || key === to) { return []; }
      if (keys.some(k => k.key === to)) { throw new Error(`${pathText([...path, item.index])} already has the key ${JSON.stringify(to)}.`); }
      return [{ start: it.itemStart, end: it.keyEnd!, text: JSON.stringify(to) }];
    });
  }

  /**
   * One change to the objects of the list at `path`: `partsOf` gives what to
   * change in each (from its keys); `none`: the error when nothing is.
   */
  private async changeItems(
    path: JsonPath, none: string,
    partsOf: (doc: JsonDocument, keys: Child[], item: Child, lines: boolean) => Promise<{ start: number; end: number; text: string }[]>
  ): Promise<JsonEdit> {
    const list = await this.resolve(path);
    if (list.kind !== 'array' && list.kind !== 'lines') { throw new Error(`${pathText(path)} is not a list.`); }
    const parts: { start: number; end: number; bytes: Buffer; removed: Buffer }[] = [];
    let objects = 0;
    await this.forEachInMemory(list, async (item, doc) => {
      if (item.kind !== 'object') { return; }
      objects++;
      const keys = await doc.page(item, 0, Number.MAX_SAFE_INTEGER);
      for (const part of await partsOf(doc, keys, item, list.kind === 'lines')) {
        // (copied: not a view of the part of the file read, kept with the change)
        parts.push({ start: part.start, end: part.end, bytes: Buffer.from(part.text, 'utf8'), removed: Buffer.from(await doc.read(part.start, part.end - part.start)) });
      }
    });
    if (objects === 0) { throw new Error(`The items of ${pathText(path)} are not objects: they have no keys.`); }
    if (parts.length === 0) { throw new Error(none); }
    await this.changeParts(parts.map(p => ({ start: p.start, end: p.end, bytes: p.bytes })), list.start);
    return {
      start: parts[0].start, removed: Buffer.alloc(0), inserted: Buffer.alloc(0), parent: list.start, root: false,
      parts: parts.map(p => ({ start: p.start, removed: p.removed, inserted: p.bytes })),
    };
  }

  /** Change the text in several places at once (see replaceMany): what was read of it, as after one change over them all. */
  private async changeParts(parts: { start: number; end: number; bytes: Buffer }[], parent: number | undefined): Promise<void> {
    this.text.replaceMany(parts);
    const first = parts[0].start;
    const last = parts[parts.length - 1].end;
    const delta = parts.reduce((sum, p) => sum + p.bytes.length - (p.end - p.start), 0);
    await this.afterChange(first, last, last - first + delta, parent, false);
  }

  /**
   * Bytes [start, end) of the text made `inserted` (a change of the file put
   * back), if the text is JSON then — read through once, never held whole —
   * and read again from its root. Not JSON: nothing changed, undefined.
   */
  async replaceText(start: number, end: number, inserted: Buffer): Promise<JsonEdit | undefined> {
    const removed = await this.text.replace(start, end, inserted);
    if (!(await isJson(this.text.chunks(), this.lines || this.root.kind === 'lines'))) {
      await this.text.replace(start, start + inserted.length, removed);
      return undefined;
    }
    await this.afterChange(start, end, inserted.length, undefined, true);
    return { start, removed, inserted, parent: undefined, root: true };
  }

  async undo(edit: JsonEdit): Promise<void> {
    if (edit.parts) {
      // Each part where it is after the change: moved by those before it
      let shift = 0;
      await this.changeParts(edit.parts.map(p => {
        const start = p.start + shift;
        shift += p.inserted.length - p.removed.length;
        return { start, end: start + p.inserted.length, bytes: p.removed };
      }), edit.parent);
      return;
    }
    await this.text.replace(edit.start, edit.start + edit.inserted.length, edit.removed);
    await this.afterChange(edit.start, edit.start + edit.inserted.length, edit.removed.length, edit.parent, edit.root, -(edit.items ?? 0));
  }

  async redo(edit: JsonEdit): Promise<void> {
    if (edit.parts) {
      await this.changeParts(edit.parts.map(p => ({ start: p.start, end: p.start + p.removed.length, bytes: p.inserted })), edit.parent);
      return;
    }
    await this.text.replace(edit.start, edit.start + edit.removed.length, edit.inserted);
    await this.afterChange(edit.start, edit.start + edit.removed.length, edit.inserted.length, edit.parent, edit.root, edit.items ?? 0);
  }

  /**
   * Write the text to `target` (the file itself by default: it is replaced
   * only once the new one is complete).
   */
  async save(target = this.filePath): Promise<void> {
    if (target !== this.filePath) {
      await writeFileAtomic(target, async write => {
        for await (const chunk of this.text.chunks()) { await write(chunk); }
      });
      return;
    }
    // Windows can't replace a file that is open — this one is, to be read:
    // the text is written to a copy, read from it (the file closed), then
    // the copy replaces the file. Not replaced: the text stays the copy's.
    const dir = await mkdtemp(join(tmpdir(), 'duckcsv-json-save-'));
    const copy = join(dir, basename(this.filePath));
    try {
      const out = await open(copy, 'w');
      try {
        for await (const chunk of this.text.chunks()) { await out.write(chunk); }
      } finally {
        await out.close();
      }
      await this.text.reset(await open(copy, 'r'));
      await this.dropCopy();
      this.copyDir = dir;
      await writeFileAtomic(this.filePath, async write => {
        for await (const chunk of createReadStream(copy, { highWaterMark: 4 << 20 })) { await write(chunk as Buffer); }
      });
      // The file is the text now: read from it (the same bytes, at the same places)
      await this.text.reset(await open(this.filePath, 'r'));
      await this.dropCopy();
    } catch (error) {
      if (this.copyDir !== dir) { await rm(dir, { recursive: true, force: true }).catch(() => { /* best effort */ }); }
      throw error;
    }
  }

  /** The folder of the copy the text is read from, when saving over the file failed (see save). */
  private copyDir: string | undefined;

  private async dropCopy(): Promise<void> {
    const dir = this.copyDir;
    this.copyDir = undefined;
    if (dir) { await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => { /* best effort */ }); }
  }

  /** `items`: how many items `parent` gains or loses by it. */
  private async change(start: number, end: number, text: string, parent?: number, root = false, items = 0): Promise<JsonEdit> {
    const inserted = Buffer.from(text, 'utf8');
    const removed = await this.text.replace(start, end, inserted);
    await this.afterChange(start, end, inserted.length, parent, root, items);
    return { start, removed, inserted, parent, root, ...(items ? { items } : {}) };
  }

  /**
   * After the bytes `start` to `end` became `length` bytes: what was read of
   * the containers after them moves, of those around them its end and later
   * checkpoints move. The container whose items changed (`parent`, which
   * gained `items` items) keeps its size; its checkpoints after the change
   * are read again when needed, as is any container the change cut into.
   */
  private async afterChange(start: number, end: number, length: number, parent: number | undefined, root: boolean, items = 0): Promise<void> {
    this.refs.clear();
    if (root) {
      this.scanned.clear();
      await this.readRoot(this.lines);
      return;
    }
    const delta = length - (end - start);
    const lines = this.root.kind === 'lines' ? this.root.start : undefined;
    const next = new Map<number, Scanned>();
    for (const [at, scan] of this.scanned) {
      if (scan.end >= 0 && scan.end <= start) {
        next.set(at, scan);
      } else if (at >= end && at !== lines) {
        next.set(at + delta, { count: scan.count, end: scan.end < 0 ? -1 : scan.end + delta, checkpoints: scan.checkpoints.map(c => c + delta) });
      } else if (at < start) {
        const around = scan.end >= 0 && (end < scan.end || (at === lines && end <= scan.end));
        if (at === parent && around && scan.count >= 0) {
          // Its items changed: their number is known; its checkpoints up to
          // the change stay (the item at one is the same number), those after
          // it are read again when needed
          next.set(at, { count: scan.count + items, end: scan.end + delta, checkpoints: scan.checkpoints.filter(c => c <= start) });
          continue;
        }
        // Around the change: its checkpoints before it stay, those after it
        // move; from one the change cut into (or, in `parent`, from the
        // change on: the items' numbers changed) it is read again when needed
        const checkpoints: number[] = [];
        let whole = at !== parent;
        for (const c of scan.checkpoints) {
          if (c < start || (c === start && end > start && whole)) { checkpoints.push(c); } else if (c >= end && whole) { checkpoints.push(c + delta); } else { whole = false; break; }
        }
        next.set(at, whole && around ? { count: scan.count, end: scan.end + delta, checkpoints } : { count: -1, end: -1, checkpoints });
      }
    }
    this.scanned = next;
    if (this.root.kind === 'lines') {
      this.root.end = this.size;
    } else if (this.root.start < start && end < this.root.end) {
      this.root.end += delta;
    }
  }

  private async findKey(ref: Ref, key: string): Promise<Child | undefined> {
    if (ref.kind !== 'object') { return undefined; }
    let found: Child | undefined;
    await this.scan(ref, ref.start + 1, 0, ch => {
      if (ch.key === key) { found = { ...ch }; }
      return found !== undefined;
    });
    return found;
  }

  /** The position of the item `path` leads to in its container `parent`. */
  private async indexIn(parent: Ref, path: JsonPath): Promise<number> {
    const last = path[path.length - 1];
    if (typeof last === 'number') {
      // (read up to it only: rows deleted from the last one up read little)
      if ((parent.kind === 'array' || parent.kind === 'lines') && last >= 0 && (await this.page(parent, last, 1))[0]?.index === last) { return last; }
    } else {
      const item = await this.findKey(parent, last);
      if (item) { return item.index; }
    }
    throw new Error(`${pathText(path)} is not in the file.`);
  }

  /** The spaces and line breaks just before `position`. */
  private async spaceBefore(position: number): Promise<string> {
    const from = Math.max(0, position - 256);
    const bytes = await this.read(from, position - from);
    let i = bytes.length;
    while (i > 0 && isSpace(bytes[i - 1])) { i--; }
    return bytes.subarray(i).toString('utf8');
  }

  // ─── Search ──────────────────────────────────────────────────────────────

  /**
   * The keys and values containing `query` (letters A–Z in any case), at most
   * `max` of them; `more`: there are others. `cancelled` is checked as it goes.
   */
  async search(query: string, max: number, cancelled: () => boolean = () => false): Promise<{ matches: JsonMatch[]; more: boolean }> {
    const needle = foldBytes(Buffer.from(query.toLowerCase(), 'utf8'));
    const matches: JsonMatch[] = [];
    if (needle.length === 0) { return { matches, more: false }; }
    const fail = failureTable(needle);
    const rootIsLines = this.root.kind === 'lines';

    // Where the scan is: one frame per open container, the file's values first
    interface Frame { object: boolean; index: number; key?: string; expectKey: boolean }
    const frames: Frame[] = [{ object: false, index: -1, expectKey: false }];
    // Keys are kept as their bytes (latin1), decoded for a match's path only
    const decodeKey = (raw: string) => decodeString(Buffer.from(raw.slice(0, KEY_LIMIT), 'latin1'), raw.length > KEY_LIMIT);
    const pathHere = (): JsonPath => {
      const path = frames.map(f => (f.object ? decodeKey(f.key!) : f.index));
      return rootIsLines ? path : path.slice(1);
    };
    let more = false;
    let state = 0;          // matched so far
    let found = false;      // the token matched
    let inString = false;
    let escaped = false;
    let inScalar = false;
    let isKey = false;
    let tokenStart = 0;
    let keyRaw = '';
    const startValue = () => { const top = frames[frames.length - 1]; if (!top.object) { top.index++; } };
    const record = async (end: number, inKey: boolean) => {
      if (!found) { return; }
      found = false;
      const path = pathHere();
      if (matches.length >= max) { more = true; return; }
      const last = matches[matches.length - 1];
      if (last && pathText(last.path) === pathText(path)) { return; }
      matches.push({ path, inKey, text: inKey ? path[path.length - 1] as string : await this.tokenText(tokenStart, end) });
    };

    // A piece where the query can't start is only followed through (its
    // strings skipped): A–Z in any case, and other letters too, may match here
    const maybe = new RegExp(needle.toString('latin1').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    for (let offset = this.bom; offset < this.size && !more; offset += CHUNK) {
      if (cancelled()) { break; }
      const length = Math.min(CHUNK, this.size - offset);
      // With the start of the next piece: a match may begin here and end there
      const ahead = await this.read(offset, Math.min(length + needle.length - 1, this.size - offset));
      const buf = ahead.subarray(0, length);
      const look = maybe.test(ahead.toString('latin1'));
      for (let i = 0; i < buf.length && !more; i++) {
        // (a match begun in the piece before is still followed)
        if (!look && inString && !escaped && state === 0) {
          const quote = closingQuote(buf, i);
          const end = quote.at < 0 ? buf.length : quote.at;
          if (isKey && keyRaw.length <= KEY_LIMIT) { keyRaw += buf.toString('latin1', i, end); }
          if (quote.at < 0) { escaped = quote.escaped; i = buf.length - 1; continue; }
          i = quote.at;
        }
        const b = buf[i];
        if (inString) {
          if (escaped) { escaped = false; } else if (b === BACKSLASH) { escaped = true; } else if (b === QUOTE) {
            inString = false;
            if (isKey) {
              frames[frames.length - 1].key = keyRaw;
              await record(offset + i + 1, true);
            } else {
              await record(offset + i + 1, false);
            }
            continue;
          }
          if (isKey && keyRaw.length <= KEY_LIMIT) { keyRaw += String.fromCharCode(b); }
          if (!found) {
            state = advance(needle, fail, state, b);
            if (state === needle.length) { found = true; state = 0; }
          }
          continue;
        }
        if (inScalar) {
          if (isSpace(b) || b === COMMA || b === OBJ_END || b === ARR_END) {
            inScalar = false;
            await record(offset + i, false);
          } else {
            if (!found) {
              state = advance(needle, fail, state, b);
              if (state === needle.length) { found = true; state = 0; }
            }
            continue;
          }
        }
        if (isSpace(b)) { continue; }
        const top = frames[frames.length - 1];
        if (b === OBJ || b === ARR) {
          startValue();
          frames.push({ object: b === OBJ, index: -1, expectKey: b === OBJ });
        } else if (b === OBJ_END || b === ARR_END) {
          if (frames.length > 1) { frames.pop(); }
        } else if (b === COMMA) {
          if (top.object) { top.expectKey = true; }
        } else if (b === COLON) {
          top.expectKey = false;
        } else if (b === QUOTE) {
          inString = true;
          isKey = top.object && top.expectKey;
          if (isKey) { keyRaw = ''; } else { startValue(); }
          tokenStart = offset + i;
          state = 0;
          found = false;
        } else {
          startValue();
          inScalar = true;
          tokenStart = offset + i;
          state = advance(needle, fail, 0, b);
          found = state === needle.length;
          if (found) { state = 0; }
        }
      }
    }
    if (inScalar && !more) { await record(this.size, false); }
    return { matches, more };
  }

  private async tokenText(start: number, end: number): Promise<string> {
    const length = Math.min(end - start, SCALAR_LIMIT);
    const raw = await this.read(start, length);
    if (raw[0] !== QUOTE) { return raw.toString('utf8'); }
    const cut = end - start > SCALAR_LIMIT;
    return decodeString(raw.subarray(1, cut ? raw.length : raw.length - 1), cut);
  }

  // ─── Paths ───────────────────────────────────────────────────────────────

  private async resolve(path: JsonPath): Promise<Ref> {
    const ref = await this.resolveFrom(this.root, path);
    if (!ref) { throw new Error(`${pathText(path)} is not in the file.`); }
    return ref;
  }

  /** The value at `path` below `from`; undefined when there is none. */
  private async resolveFrom(from: Ref, path: JsonPath): Promise<Ref | undefined> {
    let ref: Ref | undefined = from;
    for (let i = 0; i < path.length && ref; i++) {
      const id = `${ref.start}:${JSON.stringify(path[i])}`;
      const known = this.refs.get(id);
      if (known) { ref = known; continue; }
      ref = await this.childRef(ref, path[i]);
      if (ref) {
        if (this.refs.size > 100_000) { this.refs.clear(); }
        this.refs.set(id, ref);
      }
    }
    return ref;
  }

  private async childRef(ref: Ref, segment: string | number): Promise<Ref | undefined> {
    if (!isContainer(ref.kind)) { return undefined; }
    let found: Child | undefined;
    if (typeof segment === 'number') {
      if (ref.kind === 'object') { return undefined; }
      found = (await this.page(ref, segment, 1))[0];
    } else {
      if (ref.kind !== 'object') { return undefined; }
      await this.scan(ref, ...this.startOf(ref, 0, undefined), ch => {
        if (ch.key === segment) { found = { ...ch }; }
        return found !== undefined;
      });
    }
    return found && { kind: found.kind, start: found.start, end: found.end };
  }

  // ─── Scanning ────────────────────────────────────────────────────────────

  /** How many items a container has (known after a change without scanning it again, see afterChange). */
  private async countOf(ref: Ref): Promise<number> {
    const known = this.scanned.get(ref.start);
    return known && known.count >= 0 ? known.count : (await this.scanOf(ref)).count;
  }

  /** The container scanned through (once): its size and all its checkpoints. */
  private async scanOf(ref: Ref): Promise<Scanned> {
    const known = this.scanned.get(ref.start);
    if (known && known.count >= 0 && known.checkpoints.length >= Math.ceil(known.count / CHECKPOINT)) { return known; }
    // Only its first checkpoints known: from the last of them
    const from = known && known.checkpoints.length > 1 ? known.checkpoints.length - 1 : 0;
    const scan = from > 0 ? await this.scan(ref, known!.checkpoints[from], from * CHECKPOINT) : await this.scan(ref, ref.start + 1, 0);
    if (from > 0) { scan.checkpoints = [...known!.checkpoints.slice(0, from), ...scan.checkpoints.slice(from)]; }
    this.scanned.set(ref.start, scan);
    return scan;
  }

  /**
   * Where to start reading item `index` of `ref`: the nearest item before it
   * read already (items read one after the other, a column of the grid: not
   * each from the start), else the nearest checkpoint, if known.
   */
  private startOf(ref: Ref, index: number, scan: Scanned | undefined): [number, number] {
    const at = Math.floor(index / CHECKPOINT);
    const [base, baseIndex] = !scan || at === 0 || at >= scan.checkpoints.length ? [ref.start + 1, 0] : [scan.checkpoints[at], at * CHECKPOINT];
    if (ref.kind !== 'object') {
      for (let i = index; i > baseIndex; i--) {
        const known = this.refs.get(`${ref.start}:${i}`);
        if (known) { return [known.start, i]; }
      }
    }
    return [base, baseIndex];
  }

  /** An item of a list read: where it is kept (see startOf, resolveFrom), until the text changes. */
  private remember(ref: Ref, ch: Child): void {
    if (this.refs.size > 100_000) { this.refs.clear(); }
    this.refs.set(`${ref.start}:${ch.index}`, { kind: ch.kind, start: ch.start, end: ch.end });
  }

  /** Items `from` to `from + limit` of a container. */
  private async page(ref: Ref, from: number, limit: number): Promise<Child[]> {
    const items: Child[] = [];
    if (limit <= 0) { return items; }
    let scan = this.scanned.get(ref.start);
    if (from >= CHECKPOINT && (!scan || Math.floor(from / CHECKPOINT) >= scan.checkpoints.length)) { scan = await this.scanOf(ref); }
    const [offset, index] = this.startOf(ref, from, scan);
    const list = ref.kind !== 'object';
    await this.scan(ref, offset, index, ch => {
      if (list) { this.remember(ref, ch); }
      if (ch.index >= from) { items.push({ ...ch, keys: [...ch.keys] }); }
      return items.length >= limit;
    });
    return items;
  }

  /** Every item of a container, in order (read in pages). */
  private async forEachItem(ref: Ref, visit: (ch: Child) => Promise<void>): Promise<void> {
    const count = await this.countOf(ref);
    for (let from = 0; from < count; from += CHECKPOINT) {
      for (const ch of await this.page(ref, from, CHECKPOINT)) { await visit(ch); }
    }
  }

  /** An item as a node; with `preview`, how it starts (a list or object not empty). */
  private async nodeOf(ch: Child, preview = false): Promise<JsonNode> {
    const node: JsonNode = { key: ch.key ?? ch.index, kind: ch.kind };
    if (ch.kind === 'object') {
      node.count = ch.count;
      node.keys = ch.keys;
    } else if (ch.kind === 'array') {
      node.count = ch.count;
      if (ch.itemKind) { node.itemKind = ch.itemKind; }
    } else {
      Object.assign(node, await this.scalar(ch));
    }
    if (preview && (ch.kind === 'object' || ch.kind === 'array') && ch.count > 0) {
      node.preview = previewOf((await this.read(ch.start, Math.min(PREVIEW_BYTES, ch.end - ch.start))).toString('utf8'));
    }
    return node;
  }

  private async scalar(ref: { kind: string; start: number; end: number }): Promise<Pick<JsonNode, 'value' | 'bytes'>> {
    const size = ref.end - ref.start;
    const value = await this.tokenText(ref.start, ref.end);
    return size > SCALAR_LIMIT ? { value, bytes: size } : { value };
  }

  private async read(position: number, length: number): Promise<Buffer> {
    const memory = this.memory;
    if (memory && position >= memory.base && position + length <= memory.base + memory.buf.length) {
      return memory.buf.subarray(position - memory.base, position - memory.base + length);
    }
    return this.text.read(position, length);
  }

  /** "… can't be read as JSON: `what` at line 3, column 7`after`." */
  private async syntaxError(position: number, what: string, after = ''): Promise<JsonSyntaxError> {
    // Its line: the line ends before it, counted
    let line = 1;
    let lineStart = 0;
    for (let pos = 0; pos < position; pos += CHUNK) {
      const buf = await this.read(pos, Math.min(CHUNK, position - pos));
      for (let i = buf.indexOf(0x0a); i >= 0; i = buf.indexOf(0x0a, i + 1)) { line++; lineStart = pos + i + 1; }
    }
    const column = (await this.read(lineStart, position - lineStart)).toString('utf8').length + 1;
    return new JsonSyntaxError(`"${basename(this.filePath)}" can't be read as JSON: ${what} at line ${line}, column ${column}${after}.`);
  }

  /**
   * Scan the items of a container from `offset` (after its opening bracket,
   * or where item `index` starts), calling `onChild` for each one complete;
   * it returns true to stop. Without stopping, the container's size and
   * checkpoints are returned.
   */
  private async scan(ref: Ref, offset: number, index: number, onChild?: (ch: Child) => boolean | void): Promise<Scanned> {
    const top = ref.kind as ContainerKind;
    const limit = ref.kind === 'lines' ? this.size : ref.end;
    const checkpoints: number[] = [];
    if (index === 0) { checkpoints.push(offset); }

    // Item level: what comes next
    const KEY = 0, COLON_NEXT = 1, VALUE = 2, SCALAR = 3, AFTER = 4;
    // Inside an item (one level down): what comes next
    const IN_KEY = 0, IN_VALUE = 1, IN_REST = 2;
    let phase = top === 'object' ? KEY : VALUE;
    let inner = IN_REST;
    let depth = 0;
    const stack: number[] = [];
    let inString = false;
    let escaped = false;
    /** The string read: 1 an item's key, 2 an item's value, 3 a key one level down, 0 another. */
    let role = 0;
    let capture: number[] = [];
    let started = false;
    let child: Child = { index, kind: 'null', itemStart: 0, start: 0, end: 0, count: 0, keys: [] };
    const begin = (position: number) => {
      started = true;
      child = { index, kind: 'null', itemStart: position, start: position, end: position, count: 0, keys: [] };
      if (index % CHECKPOINT === 0 && index > 0) { checkpoints[index / CHECKPOINT] = position; }
    };
    let stopped = false;
    const finish = (end: number) => {
      child.end = end;
      phase = AFTER;
      if (onChild?.(child) === true) { stopped = true; }
    };

    // Read a little first (an item or two are often all that is wanted), more as it goes on
    let size = FIRST_READ;
    for (let pos = offset; pos < limit && !stopped;) {
      const buf = await this.read(pos, Math.min(size, limit - pos));
      size = Math.min(CHUNK, size * 4);
      if (buf.length === 0) { break; }
      const n = buf.length;
      let i = 0;
      for (; i < n && !stopped; i++) {
        if (inString && !escaped && role !== 1 && role !== 3) {
          // Nothing kept of this string: straight to its end
          const quote = closingQuote(buf, i);
          if (quote.at < 0) { escaped = quote.escaped; i = n - 1; continue; }
          i = quote.at;
        }
        const b = buf[i];
        if (inString) {
          if (escaped) { escaped = false; } else if (b === BACKSLASH) { escaped = true; } else if (b === QUOTE) {
            inString = false;
            if (role === 1) {
              child.key = decodeString(Buffer.from(capture), capture.length >= KEY_LIMIT);
              child.keyEnd = pos + i + 1;
              phase = COLON_NEXT;
            } else if (role === 2) {
              finish(pos + i + 1);
            } else if (role === 3) {
              child.keys.push(decodeString(Buffer.from(capture), capture.length >= KEY_LIMIT));
            }
            continue;
          }
          if ((role === 1 || role === 3) && capture.length < KEY_LIMIT) { capture.push(b); }
          continue;
        }

        if (depth === 0) {
          if (phase === SCALAR) {
            if (isSpace(b) || b === COMMA || b === OBJ_END || b === ARR_END) { finish(pos + i); if (stopped) { break; } } else { continue; }
          }
          if (isSpace(b)) { continue; }
          if (phase === AFTER) {
            if (b === COMMA && top !== 'lines') { index++; phase = top === 'object' ? KEY : VALUE; continue; }
            if ((b === OBJ_END || b === ARR_END) && top !== 'lines') {
              if (b !== (top === 'object' ? OBJ_END : ARR_END)) { throw await this.syntaxError(pos + i, `unexpected "${String.fromCharCode(b)}"`); }
              return { count: started ? index + 1 : 0, checkpoints, end: pos + i + 1 };
            }
            if (top !== 'lines') { throw await this.syntaxError(pos + i, `expected "," or "${top === 'object' ? '}' : ']'}"`); }
            index++;
            phase = VALUE;
          }
          if (phase === KEY) {
            if (b === QUOTE) { begin(pos + i); inString = true; role = 1; capture = []; continue; }
            if (b === OBJ_END && !started) { return { count: 0, checkpoints, end: pos + i + 1 }; }
            throw await this.syntaxError(pos + i, 'expected a key');
          }
          if (phase === COLON_NEXT) {
            if (b === COLON) { phase = VALUE; continue; }
            throw await this.syntaxError(pos + i, 'expected ":"');
          }
          // phase === VALUE
          if (b === ARR_END && top === 'array' && !started) { return { count: 0, checkpoints, end: pos + i + 1 }; }
          if (top !== 'object') { begin(pos + i); }
          child.start = pos + i;
          if (b === OBJ || b === ARR) {
            child.kind = b === OBJ ? 'object' : 'array';
            stack.push(b);
            depth = 1;
            inner = b === OBJ ? IN_KEY : IN_VALUE;
            phase = AFTER;
          } else if (b === QUOTE) {
            child.kind = 'string';
            inString = true;
            role = 2;
            phase = AFTER;
          } else {
            const kind = scalarKind(b);
            if (!kind) { throw await this.syntaxError(pos + i, `unexpected "${String.fromCharCode(b)}"`); }
            child.kind = kind;
            phase = SCALAR;
          }
          continue;
        }

        // Inside an item
        if (b === OBJ || b === ARR) {
          if (depth === 1 && inner === IN_VALUE) {
            if (child.kind === 'array') { if (child.count++ === 0) { child.itemKind = b === OBJ ? 'object' : 'array'; } }
            inner = IN_REST;
          }
          stack.push(b);
          depth++;
          continue;
        }
        if (b === OBJ_END || b === ARR_END) {
          const open = stack.pop();
          if (open !== (b === OBJ_END ? OBJ : ARR)) { throw await this.syntaxError(pos + i, `unexpected "${String.fromCharCode(b)}"`); }
          depth--;
          if (depth === 0) { finish(pos + i + 1); } else if (depth === 1) { inner = IN_REST; }
          continue;
        }
        if (b === QUOTE) {
          inString = true;
          role = 0;
          if (depth === 1) {
            if (inner === IN_KEY && child.kind === 'object') {
              child.count++;
              if (child.keys.length < FIRST_KEYS) { role = 3; capture = []; }
            } else if (inner === IN_VALUE && child.kind === 'array') {
              if (child.count++ === 0) { child.itemKind = 'string'; }
            }
            inner = IN_REST;
          }
          continue;
        }
        if (depth === 1 && !isSpace(b)) {
          if (b === COMMA) { inner = child.kind === 'object' ? IN_KEY : IN_VALUE; } else if (b === COLON) { inner = IN_VALUE; } else if (inner === IN_VALUE) {
            if (child.kind === 'array' && child.count++ === 0) { child.itemKind = scalarKind(b); }
            inner = IN_REST;
          }
        }
      }
      pos += i;
    }
    if (stopped) { return { count: index + 1, checkpoints, end: -1 }; }
    if (phase === SCALAR) { finish(limit); }
    if (inString || depth > 0) {
      const what = child.kind === 'string' ? 'the string' : child.kind === 'object' ? 'the object' : 'the list';
      throw await this.syntaxError(child.start, what, ' is not closed');
    }
    if (top !== 'lines' && limit === this.size) {
      throw await this.syntaxError(ref.start, `the ${top === 'object' ? 'object' : 'list'}`, ' is not closed');
    }
    if (top !== 'lines') { throw await this.syntaxError(limit, 'unexpected end of a value'); }
    return { count: started ? index + 1 : 0, checkpoints, end: limit };
  }
}

/** The bytes of a list or object read for its preview. */
const PREVIEW_BYTES = 400;

/**
 * How a list or object starts, from the start of its text (`text`, maybe
 * cut): `{id: 1, name: "Ann", address: {…}, …}`, `[1, 2, 3, …]`. Long
 * strings shortened; what the text doesn't hold whole: "…".
 */
export function previewOf(text: string): string {
  let i = 0;
  const n = text.length;
  const space = () => { while (i < n && (text[i] === ' ' || text[i] === '\n' || text[i] === '\r' || text[i] === '\t')) { i++; } };
  /** A string from its quote; undefined: cut. */
  const string = (): string | undefined => {
    let j = i + 1;
    for (let escaped = false; j < n; j++) {
      if (escaped) { escaped = false; } else if (text[j] === '\\') { escaped = true; } else if (text[j] === '"') { break; }
    }
    if (j >= n) { return undefined; }
    const raw = text.slice(i, j + 1);
    i = j + 1;
    try { return JSON.parse(raw); } catch { return raw.slice(1, -1); }
  };
  /** Past a list or object from its bracket; false: cut. */
  const skip = (): boolean => {
    let depth = 0;
    for (let inString = false, escaped = false; i < n; i++) {
      const c = text[i];
      if (inString) {
        if (escaped) { escaped = false; } else if (c === '\\') { escaped = true; } else if (c === '"') { inString = false; }
      } else if (c === '"') { inString = true; } else if (c === '{' || c === '[') { depth++; } else if ((c === '}' || c === ']') && --depth === 0) { i++; return true; }
    }
    return false;
  };
  const value = (): string | undefined => {
    space();
    const c = text[i];
    if (c === undefined) { return undefined; }
    if (c === '"') {
      const s = string();
      return s === undefined ? undefined : JSON.stringify(s.length > 24 ? `${s.slice(0, 24)}…` : s);
    }
    if (c === '{' || c === '[') {
      const start = i;
      if (!skip()) { return undefined; }
      const empty = text.slice(start + 1, i - 1).trim() === '';
      return c === '{' ? (empty ? '{}' : '{…}') : (empty ? '[]' : '[…]');
    }
    const literal = /^[^,\]}\s]+/.exec(text.slice(i, i + 64))?.[0];
    if (!literal || i + literal.length >= n) { return undefined; }
    i += literal.length;
    return literal;
  };
  space();
  const object = text[i] === '{';
  i++;
  const parts: string[] = [];
  let more = false;
  for (;;) {
    space();
    if (text[i] === (object ? '}' : ']')) { break; }
    if (parts.length > 0) {
      if (text[i] !== ',') { more = true; break; }
      i++;
      space();
    }
    if (parts.length >= (object ? 3 : 5)) { more = true; break; }
    let key = '';
    if (object) {
      if (text[i] !== '"') { more = true; break; }
      const k = string();
      if (k === undefined) { more = true; break; }
      space();
      if (text[i] !== ':') { more = true; break; }
      i++;
      key = `${/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ? k : JSON.stringify(k)}: `;
    }
    const v = value();
    if (v === undefined) { more = true; break; }
    parts.push(key + v);
  }
  const inside = parts.join(', ') + (more ? (parts.length > 0 ? ', …' : '…') : '');
  return object ? `{${inside}}` : `[${inside}]`;
}

/** `json` checked to be JSON, without spaces around; on one line for a file of values (NDJSON). */
function checkedJson(json: string, oneLine: boolean): string {
  const text = json.trim();
  try {
    JSON.parse(text);
  } catch (error) {
    throw new Error(`Not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  return oneLine ? compactJson(text) : text;
}

/** JSON text without its spaces and line breaks (those in strings kept; numbers as written). */
export function compactJson(text: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (const ch of text) {
    if (inString) {
      out += ch;
      if (escaped) { escaped = false; } else if (ch === '\\') { escaped = true; } else if (ch === '"') { inString = false; }
    } else if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch !== ' ' && ch !== '\n' && ch !== '\r' && ch !== '\t') {
      out += ch;
    }
  }
  return out;
}

function isContainer(kind: JsonKind | 'lines'): kind is 'object' | 'array' | 'lines' {
  return kind === 'object' || kind === 'array' || kind === 'lines';
}

/** `$.orders[12].customer["first name"]` */
/**
 * A message about the file's paths ("$.users[0] is not…") with the file's
 * name in place of "$", as the tree and the grid show paths.
 */
export function namedPaths(message: string, fileName: string): string {
  return message.replace(/(^|[\s(])\$(?=[.[\s:]|$)/g, (_, before: string) => before + fileName);
}

export function pathText(path: JsonPath): string {
  return '$' + path.map(p => (p === '*' ? '[*]' : typeof p === 'number' ? `[${p}]` : /^[A-Za-z_][A-Za-z0-9_]*$/.test(p) ? `.${p}` : `[${JSON.stringify(p)}]`)).join('');
}

// ─── Search helpers: Knuth–Morris–Pratt over bytes, A–Z folded ─────────────

function fold(b: number): number {
  return b >= 0x41 && b <= 0x5a ? b + 0x20 : b;
}

function foldBytes(bytes: Buffer): Buffer {
  for (let i = 0; i < bytes.length; i++) { bytes[i] = fold(bytes[i]); }
  return bytes;
}

function failureTable(needle: Buffer): Int32Array {
  const fail = new Int32Array(needle.length);
  for (let i = 1, k = 0; i < needle.length; i++) {
    while (k > 0 && needle[i] !== needle[k]) { k = fail[k - 1]; }
    if (needle[i] === needle[k]) { k++; }
    fail[i] = k;
  }
  return fail;
}

function advance(needle: Buffer, fail: Int32Array, state: number, byte: number): number {
  const b = fold(byte);
  while (state > 0 && needle[state] !== b) { state = fail[state - 1]; }
  return needle[state] === b ? state + 1 : state;
}
