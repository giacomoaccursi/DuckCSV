/**
 * scanCsvFidelity: what DuckDB's reading of a CSV forgets and saving writes
 * back — blank lines (by the row they come before), fields quoted unlike
 * their column — found in the file by row id, across any chunk boundary.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { scanCsvFidelity, FidelityDialect } from '../../src/services/csvFidelity';

let tmp: string;
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'duckcsv-fidelity-scan-')); });
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

let files = 0;
async function scan(text: string | Buffer, options: Partial<FidelityDialect> & { records: number }) {
  const path = join(tmp, `f${++files}.csv`);
  writeFileSync(path, text);
  const found = await scanCsvFidelity(path, {
    delimiter: ',', quote: '"', escape: '"', header: true, skip: 0, styles: [undefined, undefined], ...options,
  });
  return found && {
    blanks: Object.fromEntries(found.blanks), trailing: found.trailing,
    quoted: Object.fromEntries(found.quotedCells), plain: Object.fromEntries(found.plainCells),
  };
}

describe('blank lines', () => {
  it('before a row, by its id: in the middle, right after the header, at the end', async () => {
    expect(await scan('id,name\n\n1,Ann\n\n\n2,Bob\n3,Cy\n\n', { records: 3 }))
      .toEqual({ blanks: { 0: 1, 1: 2 }, trailing: 1, quoted: {}, plain: {} });
  });

  it('with CRLF, CR alone, and mixed line breaks', async () => {
    expect((await scan('id,name\r\n\r\n1,Ann\r\n2,Bob\r\n', { records: 2 }))!.blanks).toEqual({ 0: 1 });
    expect((await scan('id,name\r1,Ann\r\r2,Bob\r', { records: 2 }))!.blanks).toEqual({ 1: 1 });
    expect((await scan('id,name\n1,Ann\n\r\n2,Bob\n', { records: 2 }))!.blanks).toEqual({ 1: 1 });
  });

  it('none: a file whose lines are all records, or with a blank line inside a quoted value', async () => {
    expect(await scan('id,name\n1,Ann\n2,Bob\n', { records: 2 })).toBeUndefined();
    expect(await scan('id,t\n1,"a\n\nb"\n2,x\n', { records: 2 })).toBeUndefined();
  });

  it('a file with no header, a byte order mark, lines before the table', async () => {
    expect((await scan('1,Ann\n\n2,Bob\n', { records: 2, header: false }))!.blanks).toEqual({ 1: 1 });
    expect((await scan('\n1,Ann\n2,Bob\n', { records: 2, header: false }))!.blanks).toEqual({ 0: 1 });
    expect((await scan(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('id,name\n1,Ann\n\n2,Bob\n')]), { records: 2 }))!.blanks)
      .toEqual({ 1: 1 });
    // A line before the table is not a record, a blank one among them neither
    expect((await scan('Report;;\n\nid,name\n1,Ann\n\n2,Bob\n', { records: 2, skip: 2 }))!.blanks).toEqual({ 1: 1 });
  });

  it('a file that is not what the table holds (other records than it has): nothing', async () => {
    expect(await scan('id,name\n\n1,Ann\n2,Bob\n', { records: 5 })).toBeUndefined();
  });

  it('no quote character: blank lines only', async () => {
    expect((await scan('id;name\n1;Ann\n\n2;"Bob\n', { records: 2, delimiter: ';', quote: '', escape: '' }))!.blanks).toEqual({ 1: 1 });
  });
});

describe('fields quoted unlike their column', () => {
  it('a quoted value among unquoted ones, by column and row id; one that needs its quotes is not one', async () => {
    const found = await scan('id,name\n1,Ann\n2,"Bob"\n3,"Cy, Jr"\n4,"say ""hi"""\n5,"multi\nline"\n', { records: 5 });
    expect(found).toEqual({ blanks: {}, trailing: 0, quoted: { 1: [1] }, plain: {} });
  });

  it('an empty "" field, in a column of unquoted values', async () => {
    expect((await scan('id,note\n1,\n2,""\n3,x\n', { records: 3 }))!.quoted).toEqual({ 1: [1] });
  });

  it('a column the file quotes (its style): its unquoted values and empty fields are the exceptions', async () => {
    const found = await scan('id,name,note\n"1","Ann",""\n"2",Bob,\n"3","Cy","x"\n', {
      records: 3, styles: ['values', 'values', 'all'],
    });
    expect(found).toEqual({ blanks: {}, trailing: 0, quoted: {}, plain: { 1: [1], 2: [1] } });
  });

  it('a quote inside an unquoted field is no quoting', async () => {
    expect(await scan('id,size\n1,5" pipe\n2,x\n', { records: 2 })).toBeUndefined();
  });

  it('escaped with a backslash: \\" does not end the value', async () => {
    const found = await scan('id,txt\n1,"a \\"q\\", b"\n2,"plain"\n3,x\n', { records: 3, escape: '\\' });
    expect(found).toEqual({ blanks: {}, trailing: 0, quoted: { 1: [1] }, plain: {} });
  });

  it('the header and the lines before it are not rows', async () => {
    expect(await scan('"id","name"\n1,Ann\n', { records: 1 })).toBeUndefined();
  });
});

describe('files in another encoding', () => {
  const utf16 = (text: string, little = true) => {
    const le = Buffer.from(text, 'utf16le');
    if (little) { return Buffer.concat([Buffer.from([0xff, 0xfe]), le]); }
    const be = Buffer.from(le);
    be.swap16();
    return Buffer.concat([Buffer.from([0xfe, 0xff]), be]);
  };
  const text = 'id,name\n1,"Nicolò"\n\n2,x\n3,y\n';

  it('UTF-16, little and big endian, with a byte order mark: the same as UTF-8', async () => {
    const expected = { blanks: { 1: 1 }, trailing: 0, quoted: { 1: [0] }, plain: {} };
    expect(await scan(utf16(text), { records: 3, encoding: 'utf-16le' })).toEqual(expected);
    expect(await scan(utf16(text, false), { records: 3, encoding: 'utf-16be' })).toEqual(expected);
  });

  it('UTF-16 without a byte order mark; a character that is no ASCII is not a quote or a line break', async () => {
    const bare = Buffer.from('id,name\n1,"\u2028\u0122\u0a22"\n2,x\n', 'utf16le');
    expect(await scan(bare, { records: 2, encoding: 'utf-16le' })).toEqual({ blanks: {}, trailing: 0, quoted: { 1: [0] }, plain: {} });
  });

  it('Windows-1252: bytes above 0x7F are text', async () => {
    const bytes = Buffer.from('id,name\n1,"Nicol\xf2"\n\n2,\x80\n', 'latin1');
    expect(await scan(bytes, { records: 2, encoding: 'windows-1252' })).toEqual({ blanks: { 1: 1 }, trailing: 0, quoted: { 1: [0] }, plain: {} });
  });
});

describe('a file larger than a chunk', () => {
  it('rows far into it, a line break or a quote at a boundary', async () => {
    const rows = 250_000;
    const lines = ['id,name'];
    for (let i = 0; i < rows; i++) {
      lines.push(i === 200_001 ? `${i},"quoted"` : i === 123_456 ? '' : `${i},name number ${i}`);
      if (i === 123_456) { lines.push(`${i},name number ${i}`); }
    }
    const found = await scan(lines.join('\n') + '\n', { records: rows });
    expect(found!.quoted).toEqual({ 1: [200_001] });
    expect(found!.blanks).toEqual({ 123_456: 1 });
  }, 60_000);

  it('many blank lines and quoted values through a file', async () => {
    const text = 'id,name\n' + Array.from({ length: 3000 }, (_, i) => (i % 500 === 7 ? `\n${i},"q ${i}"` : `${i},n`)).join('\n') + '\n';
    const whole = await scan(text, { records: 3000 });
    expect(Object.keys(whole!.blanks)).toHaveLength(6);
    expect(Object.keys(whole!.quoted)).toEqual(['1']);
    expect(whole!.quoted[1]).toHaveLength(6);
  });
});
