/**
 * isJson: whether a text read in pieces is JSON, its grammar followed byte
 * by byte (a piece may end anywhere: in a string, an escape, a number).
 */

import { describe, it, expect } from 'vitest';
import { isJson } from '../../src/json/jsonCheck';

/** The text in pieces of `size` bytes. */
function pieces(text: string | Buffer, size: number): Buffer[] {
  const bytes = typeof text === 'string' ? Buffer.from(text, 'utf8') : text;
  const out: Buffer[] = [];
  for (let i = 0; i < bytes.length; i += size) { out.push(bytes.subarray(i, i + size)); }
  return out;
}

/** Whether `text` is JSON, read whole and in pieces of every size up to 7 bytes: all alike. */
async function check(text: string | Buffer, several = false): Promise<boolean> {
  const results = new Set<boolean>();
  for (const size of [1 << 20, 1, 2, 3, 5, 7]) { results.add(await isJson(pieces(text, size), several)); }
  expect(results.size).toBe(1);
  return [...results][0];
}

describe('isJson', () => {
  it('JSON: values of every kind, nested, with spaces and escapes', async () => {
    for (const text of [
      '{}', '[]', '0', '-0.5e+10', '12345678901234567890', '1.50', 'true', 'false', 'null', '"x"',
      '{\n  "a": [1, 2.5, -3E2, "b\\"c\\\\", {"d": null}],\n  "é ✓": {"": []}\n}\n',
      '  [ { } , [ ] , "\\u00e9\\n" ]  ',
    ]) {
      expect(await check(text), text).toBe(true);
    }
  });

  it('not JSON: what is missing, left over or misspelt', async () => {
    for (const text of [
      '', '   ', '{', '[1, 2', '[1, 2,]', '{"a": 1,}', '{"a" 1}', '{a: 1}', '{"a": 1 "b": 2}', '[1 2]',
      '01', '1.', '.5', '-', '+1', 'tru', 'nul', 'True', '"open', '"tab\there"', '[1]]', '{"a": 1}}', '{]', '[}',
      '1 2', '{} {}', "'x'",
    ]) {
      expect(await check(text), text).toBe(false);
    }
  });

  it('a UTF-8 byte order mark first: still JSON', async () => {
    expect(await check(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"a": 1}')]))).toBe(true);
  });

  it('several values (one per line): each must be JSON', async () => {
    expect(await check('{"a": 1}\n{"a": 2}\n\n[3]\n', true)).toBe(true);
    expect(await check('{"a": 1}\n{"a": \n', true)).toBe(false);
    expect(await check('', true)).toBe(false);
    // Not several: only one
    expect(await check('{"a": 1}\n{"a": 2}\n')).toBe(false);
  });
});
