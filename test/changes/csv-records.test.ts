/**
 * A CSV file's records from its lines (a value on several lines goes on
 * with its record), and their fields as written: quotes doubled, or after
 * an escape character that is not the quote (\").
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { indexLines } from '../../src/changes/lineIndex';
import { parseRecords, recordOfLines } from '../../src/changes/csvRecords';

let tmp: string;
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'duckcsv-records-')); });
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

async function recordsOf(text: string, quote = '"', skip = 0, escape = ''): Promise<number[]> {
  const path = join(tmp, 'f.csv');
  writeFileSync(path, text);
  return [...await recordOfLines(path, await indexLines(path), quote, skip, escape)];
}

describe('recordOfLines', () => {
  it('a value on several lines: its lines one record; quotes doubled inside it', async () => {
    expect(await recordsOf('id,t\n1,"a\nb ""c""\nd"\n2,x\n')).toEqual([0, 1, 1, 1, 2]);
  });

  it('lines before the table: none', async () => {
    expect(await recordsOf('title "\nid,t\n1,"a\nb"\n', '"', 1)).toEqual([-1, 0, 1, 1]);
  });

  it('a quote after the escape character (\\"): not where the value ends', async () => {
    expect(await recordsOf('id,t\n1,"a \\"q\nb\\" c"\n2,x\n', '"', 0, '\\')).toEqual([0, 1, 1, 2]);
    expect(await recordsOf('id,t\n1,"a \\\\"\n2,x\n', '"', 0, '\\')).toEqual([0, 1, 2]);
    // Without it, the quote after it ends the value
    expect(await recordsOf('id,t\n1,"a \\"q\nb\\" c"\n2,x\n')).toEqual([0, 1, 2, 3]);
  });
});

describe('parseRecords', () => {
  it('fields as written: quotes off, doubled quotes one, line breaks inside, CRLF; blank lines no records', () => {
    expect(parseRecords('1,"a, ""b""",\r\n\n2,"x\ny",z', ',', '"')).toEqual([['1', 'a, "b"', ''], ['2', 'x\ny', 'z']]);
  });

  it('another delimiter and quote, or none', () => {
    expect(parseRecords("1;'a;b'\n", ';', "'")).toEqual([['1', 'a;b']]);
    expect(parseRecords('1\t"a"\n', '\t', '')).toEqual([['1', '"a"']]);
  });

  it('an escape character that is not the quote: the character after it as it is', () => {
    expect(parseRecords('1,"a \\"q\\""\n2,"b \\\\ c"\n', ',', '"', '\\')).toEqual([['1', 'a "q"'], ['2', 'b \\ c']]);
    // The quote doubled is no escape then, nor the escape character outside quotes
    expect(parseRecords('1,a\\b\n', ',', '"', '\\')).toEqual([['1', 'a\\b']]);
  });
});
