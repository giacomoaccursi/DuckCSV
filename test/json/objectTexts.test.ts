/**
 * The text of an object's values that are objects or lists, exactly as the
 * file has them, for each object of a JSON file (a list, one per line, one
 * only), read in one pass over its bytes.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { NotObjects, eachObjectTexts } from '../../src/json/objectTexts';

let tmp: string;
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'duckcsv-objecttexts-')); });
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

async function texts(content: string | Buffer, keys: string[]): Promise<Record<string, string>[]> {
  const path = join(tmp, 'f.json');
  writeFileSync(path, content);
  const out: Record<string, string>[] = [];
  await eachObjectTexts(path, new Set(keys), found => { out.push(found); });
  return out;
}

describe('The texts of the objects of a JSON file', () => {
  it('a list: each object, its values as written (spaces, numbers, escapes); keys it hasn\'t got, and scalars, none', async () => {
    const file = '[\n  {"id": 1, "o": {"a": 1.50,  "s": "x}\\"{"}, "l": [ 1, 2 ]},\n  {"id": 2, "o": null},\n  {"id": 3}\n]\n';
    expect(await texts(file, ['o', 'l'])).toEqual([{ o: '{"a": 1.50,  "s": "x}\\"{"}', l: '[ 1, 2 ]' }, {}, {}]);
  });

  it('one object per line; one object only; after a byte order mark', async () => {
    expect(await texts('{"o": {"a": 1}}\n{"o": [2]}\n', ['o'])).toEqual([{ o: '{"a": 1}' }, { o: '[2]' }]);
    expect(await texts('{\n "o": {\n  "a": 1\n }\n}', ['o'])).toEqual([{ o: '{\n  "a": 1\n }' }]);
    expect(await texts('﻿[{"o": {"é": "ü"}}]', ['o'])).toEqual([{ o: '{"é": "ü"}' }]);
  });

  it('a key with escapes in it', async () => {
    expect(await texts('[{"a\\"b": {"x": 1}}]', ['a"b'])).toEqual([{ 'a"b': '{"x": 1}' }]);
  });

  it('objects across the pieces the file is read in (4 MB)', async () => {
    const big = 'x'.repeat(3 << 20);
    const items = Array.from({ length: 4 }, (_, i) => `{"n": ${i}, "o": {"pad": "${big}", "i": ${i}}}`);
    const found = await texts(`[${items.join(',\n')}]`, ['o']);
    expect(found.map(f => JSON.parse(f.o).i)).toEqual([0, 1, 2, 3]);
    expect(found[1].o).toBe(`{"pad": "${big}", "i": 1}`);
  });

  it('a list of something else than objects: said so', async () => {
    await expect(texts('[{"o": {}}, 5]', ['o'])).rejects.toBeInstanceOf(NotObjects);
  });
});
