/**
 * Two text files compared by their lines (lineIndex, lineDiff, lineTexts):
 * the changes found turn the first file into the second, as few as an
 * exact diff finds on small files; any encoding; very long lines shown
 * around what changed in them.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { indexLines } from '../../src/changes/lineIndex';
import { diffLines, LineChange } from '../../src/changes/lineDiff';
import { LineTexts, LineText } from '../../src/changes/lineTexts';
import { encodeCp1252, encoderFor } from '../../src/shared/textEncoding';

let tmp: string;
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'duckcsv-linediff-')); });
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

let files = 0;
function file(content: string | Buffer): string {
  const path = join(tmp, `f${++files}.txt`);
  writeFileSync(path, content);
  return path;
}

async function diff(before: string | Buffer, after: string | Buffer, encoding?: 'utf-8' | 'windows-1252' | 'utf-16le' | 'utf-16be') {
  const paths = { a: file(before), b: file(after) };
  const indexes = { a: await indexLines(paths.a, encoding), b: await indexLines(paths.b, encoding) };
  const changes = diffLines(indexes.a, indexes.b);
  return { paths, indexes, changes, texts: new LineTexts(paths, indexes, changes) };
}

/** The second file's lines, from the first's and the changes (the lines between them the same). */
function apply(a: string[], b: string[], changes: LineChange[]): string[] {
  const out: string[] = [];
  let i = 0;
  let j = 0;
  for (const [a0, a1, b0, b1] of changes) {
    expect(a0 - i).toBe(b0 - j);
    while (i < a0) { expect(a[i]).toBe(b[j]); out.push(a[i]); i++; j++; }
    for (let k = b0; k < b1; k++) { out.push(b[k]); }
    i = a1;
    j = b1;
  }
  while (i < a.length) { out.push(a[i]); i++; j++; }
  expect(j).toBe(b.length);
  return out;
}

/** Lines removed and added by an exact diff (longest common subsequence). */
function exactEdits(a: string[], b: string[]): number {
  const lcs = Array.from({ length: a.length + 1 }, () => new Int32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  return a.length + b.length - 2 * lcs[0][0];
}

const edits = (changes: LineChange[]) => changes.reduce((n, [a0, a1, b0, b1]) => n + (a1 - a0) + (b1 - b0), 0);
const lines = (text: string) => text === '' ? [] : text.replace(/\n$/, '').split('\n');

describe('Lines compared', () => {
  it('a cell changed, a row added and one removed in a CSV file', async () => {
    const { changes } = await diff(
      'id,name\n1,Ann\n2,Bob\n3,Cy\n4,Di\n',
      'id,name\n1,Ann\n2,Robert\n3,Cy\n5,Ed\n',
    );
    expect(changes).toEqual([[2, 3, 2, 3], [4, 5, 4, 5]]);
  });

  it('nothing changed; everything; a file empty', async () => {
    expect((await diff('a\nb\n', 'a\nb\n')).changes).toEqual([]);
    expect((await diff('a\nb\n', 'c\nd\n')).changes).toEqual([[0, 2, 0, 2]]);
    expect((await diff('', 'a\n')).changes).toEqual([[0, 0, 0, 1]]);
    expect((await diff('a\n', '')).changes).toEqual([[0, 1, 0, 0]]);
  });

  it('random files: the changes turn one into the other, as few as an exact diff', async () => {
    let seed = 7;
    const random = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    for (let round = 0; round < 150; round++) {
      // Few distinct lines (many repeated) or many (most unique)
      const alphabet = round % 2 === 0 ? 4 : 1000;
      const a = Array.from({ length: random(40) }, () => `line ${random(alphabet)}`);
      const b = [...a];
      for (let e = random(6); e > 0; e--) {
        const at = random(b.length + 1);
        const kind = random(3);
        if (kind === 0) { b.splice(at, 0, `new ${random(alphabet)}`); }
        if (kind === 1 && b.length > 0) { b.splice(Math.min(at, b.length - 1), 1); }
        if (kind === 2 && b.length > 0) { b[Math.min(at, b.length - 1)] = `changed ${random(alphabet)}`; }
      }
      const text = (l: string[]) => l.map(s => s + '\n').join('');
      const { changes } = await diff(text(a), text(b));
      expect(apply(a, b, changes)).toEqual(b);
      // Repeated lines: exact (Myers); unique ones matched first, which may cost a few more
      if (alphabet === 4) { expect(edits(changes)).toBe(exactEdits(a, b)); }
      else { expect(edits(changes)).toBeLessThanOrEqual(exactEdits(a, b) + 4); }
    }
  });

  it('a large file with a few changes: found at once', async () => {
    const a = Array.from({ length: 200_000 }, (_, i) => `${i},name ${i},city ${i % 97}`);
    const b = [...a];
    b[10] = '10,changed,city';
    b.splice(150_000, 1);
    b.splice(199_000, 0, 'added,row,here');
    const started = performance.now();
    const { changes } = await diff(a.join('\n') + '\n', b.join('\n') + '\n');
    expect(changes).toEqual([[10, 11, 10, 11], [150_000, 150_001, 150_000, 150_000], [199_001, 199_001, 199_000, 199_001]]);
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it('every line changed (a column removed): one change, its lines replaced', async () => {
    const a = Array.from({ length: 50_000 }, (_, i) => `${i},x,${i}`);
    const b = a.map(line => line.replace(',x', ''));
    const { changes } = await diff(a.join('\n'), b.join('\n'));
    expect(changes).toEqual([[0, 50_000, 0, 50_000]]);
  });

  it('a byte order mark, \\r\\n line breaks, no line break at the end', async () => {
    const { changes, texts, indexes } = await diff('﻿a,b\r\n1,2\r\n3,4', 'a,b\r\n1,2\r\n3,5');
    expect(indexes.a.count).toBe(3);
    expect(changes).toEqual([[2, 3, 2, 3]]);
    expect(await texts.lines('a', 0, 3)).toEqual(['a,b', '1,2', '3,4']);
    expect(await texts.lines('b', 2, 3)).toEqual(['3,5']);
    await texts.close();
  });

  it.each([
    ['windows-1252', (s: string) => encodeCp1252(s)],
    ['utf-16le', (s: string) => encoderFor('utf-16le')(s, true)],
    ['utf-16be', (s: string) => encoderFor('utf-16be')(s, true)],
  ] as const)('%s: its lines and their text', async (encoding, encode) => {
    const { changes, texts } = await diff(encode('città\nForlì\n€ 5\n'), encode('città\nCantù\n€ 5\n'), encoding);
    expect(changes).toEqual([[1, 2, 1, 2]]);
    expect(await texts.lines('a', 0, 3)).toEqual(['città', 'Forlì', '€ 5']);
    expect(await texts.lines('b', 1, 2)).toEqual(['Cantù']);
    await texts.close();
  });

  it('a very long line changed (minified JSON): around what changed, the rest counted', async () => {
    const items = Array.from({ length: 20_000 }, (_, i) => `{"id":${i},"name":"è${i}"}`);
    const before = `[${items.join(',')}]`;
    const after = before.replace('{"id":12345,"name":"è12345"}', '{"id":12345,"name":"changed"}');
    const { changes, texts } = await diff(before, after);
    expect(changes).toEqual([[0, 1, 0, 1]]);
    const [a] = await texts.lines('a', 0, 1) as (string | number)[][];
    const [b] = await texts.lines('b', 0, 1) as (string | number)[][];
    const shown = (parts: (string | number)[]) => parts.filter(p => typeof p === 'string').join('');
    const hidden = (parts: (string | number)[]) => parts.filter(p => typeof p === 'number').reduce((n, p) => n + (p as number), 0);
    expect(shown(a)).toContain('"name":"è12345"');
    expect(shown(b)).toContain('"name":"changed"');
    // The same bytes left out before it on both sides; all of the line counted
    expect(a[0]).toBe(b[0]);
    expect(Buffer.byteLength(shown(a)) + hidden(a)).toBe(Buffer.byteLength(before));
    expect(Buffer.byteLength(shown(b)) + hidden(b)).toBe(Buffer.byteLength(after));
    expect(shown(a).length).toBeLessThan(1000);
    await texts.close();
  });

  it('changes far apart in one long line (minified JSON): each shown, what is the same between left out', async () => {
    const items = Array.from({ length: 30_000 }, (_, i) => `{"id":${i},"name":"n${i}"}`);
    const before = `[${items.join(',')}]`;
    const after = before.replace('"n7"', '"seven"').replace('{"id":20000,"name":"n20000"},', '').replace('"n29990"', '"last"');
    const { texts } = await diff(before, after);
    const [a] = await texts.lines('a', 0, 1) as (string | number)[][];
    const [b] = await texts.lines('b', 0, 1) as (string | number)[][];
    const pieces = (parts: (string | number)[]) => parts.filter(p => typeof p === 'string') as string[];
    // Three places, each with what is around it; the same structure on both sides
    expect(pieces(a)).toHaveLength(3);
    expect(pieces(b)).toHaveLength(3);
    expect(pieces(a)[0]).toContain('{"id":7,"name":"n7"}');
    expect(pieces(b)[0]).toContain('{"id":7,"name":"seven"}');
    expect(pieces(a)[1]).toContain('{"id":20000,"name":"n20000"}');
    expect(pieces(b)[1]).not.toContain('"id":20000');
    expect(pieces(b)[2]).toContain('{"id":29990,"name":"last"}');
    expect(a.map(p => typeof p)).toEqual(b.map(p => typeof p));
    const total = (parts: (string | number)[]) => parts.reduce<number>((n, p) => n + (typeof p === 'number' ? p : Buffer.byteLength(p)), 0);
    expect(total(a)).toBe(before.length);
    expect(total(b)).toBe(after.length);
    await texts.close();
  });

  it('two changes far apart in one long line: both ends of what changed, the middle left out', async () => {
    const middle = 'x'.repeat(50_000);
    const { texts } = await diff(`start-A${middle}end-A`, `start-B${middle}end-B`);
    const [b] = await texts.lines('b', 0, 1) as (string | number)[][];
    expect(b).toEqual(['start-B' + 'x'.repeat(1999), 50_012 - 2006 - 2000, 'x'.repeat(1995) + 'end-B']);
    await texts.close();
  });

  it('a long line with nothing to compare with: its start', async () => {
    const long = 'y'.repeat(20_000);
    const { texts } = await diff('a\n', `a\n${long}\n`);
    expect(await texts.lines('b', 1, 2)).toEqual([['y'.repeat(2000), 18_000]] as LineText[]);
    await texts.close();
  });
});
