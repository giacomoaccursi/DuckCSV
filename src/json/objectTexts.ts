/**
 * The text of some values of each object of a JSON file, exactly as
 * written, in one pass over its bytes: for each object of its root list (or
 * of the file, one per line or one only), the values of the keys asked for
 * that are objects or lists. Nothing else is parsed: only depth and
 * strings are followed. The loops over bytes are synchronous, their state
 * in local variables (in an async function they live on the heap: ten
 * times slower).
 */

import { open } from 'fs/promises';

const CHUNK = 4 << 20;
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COMMA = 0x2c;
const COLON = 0x3a;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;
const OPEN_LIST = 0x5b;
const CLOSE_LIST = 0x5d;

/** A file whose rows are not all objects: no texts kept (see TableManager.keepJsonValues). */
export class NotObjects extends Error {}

/** Where a scan of the file is, from one piece of it to the next. */
interface ScanState {
  depth: number;
  inString: boolean;
  escaped: boolean;
  /** Where the objects are: 1 in a root list, 0 for a file of objects (-1: not seen yet). */
  itemDepth: number;
  inItem: boolean;
  /** The bytes of the object going on from the pieces before. */
  carried: Buffer[];
}

/**
 * Call `visit` for each object, in order, with the texts of its values of
 * `keys` that are objects or lists (by key). Throws NotObjects if an item of
 * the list is not an object.
 */
export async function eachObjectTexts(
  filePath: string, keys: Set<string>, visit: (texts: Record<string, string>) => void | Promise<void>
): Promise<number> {
  const file = await open(filePath, 'r');
  try {
    const size = (await file.stat()).size;
    const buffer = Buffer.allocUnsafe(Math.min(CHUNK, Math.max(1, size)));
    const state: ScanState = { depth: 0, inString: false, escaped: false, itemDepth: -1, inItem: false, carried: [] };
    let position = 0;
    let count = 0;
    while (position < size) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - position), position);
      if (bytesRead === 0) { break; }
      // A UTF-8 byte order mark is not JSON
      const from = position === 0 && bytesRead >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf ? 3 : 0;
      const items = scan(buffer, from, bytesRead, state);
      for (const item of items) {
        await visit(memberTexts(item, keys));
        count++;
      }
      position += bytesRead;
    }
    return count;
  } finally {
    await file.close();
  }
}

/** The objects that end in bytes [from, to) of `buffer`, to visit before it is read into again. */
function scan(buffer: Buffer, from: number, to: number, state: ScanState): Buffer[] {
  const items: Buffer[] = [];
  let { depth, inString, escaped, itemDepth, inItem } = state;
  let itemStart = 0;
  for (let i = from; i < to; i++) {
    const b = buffer[i];
    if (inString) {
      if (escaped) { escaped = false; } else if (b === BACKSLASH) { escaped = true; } else if (b === QUOTE) { inString = false; }
      continue;
    }
    if (b <= 0x20 || b === COMMA || b === COLON) { continue; }
    if (itemDepth < 0) { itemDepth = b === OPEN_LIST ? 1 : 0; }
    if (depth === itemDepth && !inItem && b !== CLOSE_LIST) {
      if (b !== OPEN_OBJECT) { throw new NotObjects(); }
      inItem = true;
      itemStart = i;
    }
    if (b === QUOTE) { inString = true; continue; }
    if (b === OPEN_OBJECT || b === OPEN_LIST) { depth++; continue; }
    if (b === CLOSE_OBJECT || b === CLOSE_LIST) {
      depth--;
      if (inItem && depth === itemDepth) {
        // (visited before the buffer is read into again: not copied)
        const piece = buffer.subarray(itemStart, i + 1);
        items.push(state.carried.length > 0 ? Buffer.concat([...state.carried, piece]) : piece);
        state.carried = [];
        inItem = false;
      }
    }
  }
  // An object going on past these bytes: kept for the next piece
  if (inItem) { state.carried.push(Buffer.from(buffer.subarray(itemStart, to))); }
  Object.assign(state, { depth, inString, escaped, itemDepth, inItem });
  return items;
}

/** The texts of an object's values of `keys` that are objects or lists. */
function memberTexts(item: Buffer, keys: Set<string>): Record<string, string> {
  const out: Record<string, string> = {};
  const end = item.length - 1;
  let i = 1;
  while (i < end) {
    while (i < end && (item[i] <= 0x20 || item[i] === COMMA)) { i++; }
    if (i >= end || item[i] !== QUOTE) { break; }
    // Its key
    const keyStart = i;
    let escapes = false;
    i++;
    while (i < end && item[i] !== QUOTE) {
      if (item[i] === BACKSLASH) { escapes = true; i += 2; } else { i++; }
    }
    i++;
    const key = escapes ? JSON.parse(item.subarray(keyStart, i).toString('utf8')) as string : item.toString('utf8', keyStart + 1, i - 1);
    while (i < end && (item[i] <= 0x20 || item[i] === COLON)) { i++; }
    // Its value: an object or a list to its closing bracket, a string, anything else to the next comma
    const start = i;
    const b = item[i];
    if (b === OPEN_OBJECT || b === OPEN_LIST) {
      let depth = 0;
      let inString = false;
      for (; i < end; i++) {
        const c = item[i];
        if (inString) {
          if (c === BACKSLASH) { i++; } else if (c === QUOTE) { inString = false; }
          continue;
        }
        if (c === QUOTE) { inString = true; } else if (c === OPEN_OBJECT || c === OPEN_LIST) { depth++; } else if (c === CLOSE_OBJECT || c === CLOSE_LIST) {
          depth--;
          if (depth === 0) { i++; break; }
        }
      }
      if (keys.has(key)) { out[key] = item.toString('utf8', start, i); }
    } else if (b === QUOTE) {
      i++;
      while (i < end && item[i] !== QUOTE) { i += item[i] === BACKSLASH ? 2 : 1; }
      i++;
    } else {
      while (i < end && item[i] !== COMMA && item[i] > 0x20) { i++; }
    }
  }
  return out;
}
