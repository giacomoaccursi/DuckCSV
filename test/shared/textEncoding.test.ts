import { describe, it, expect } from 'vitest';
import { writeFileSync, readFileSync } from 'fs';
import { join } from 'path';
import { makeTempDir } from '../helpers/tempDirs';
import {
  decodeCp1252, encodeCp1252, notInCp1252, decoderFor, encoderFor, detectEncoding, utf8Copy, writeEncoded, UnencodableError,
} from '../../src/shared/textEncoding';

describe('Windows-1252', () => {
  it('reads every byte, and writes every one back the same', () => {
    const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    expect(encodeCp1252(decodeCp1252(bytes))).toEqual(bytes);
    expect(decodeCp1252(Buffer.from([0x80, 0xe0, 0xe8, 0x92, 0x85]))).toBe('€àè’…');
  });

  it("names the characters it can't hold", () => {
    expect(notInCp1252('città → 😀 ok →')).toEqual(['→', '😀']);
    expect(() => encodeCp1252('a → b')).toThrow(UnencodableError);
    expect(() => encodeCp1252('a → b')).toThrow('characters Windows-1252 can\'t hold: "→"');
  });
});

describe('UTF-16', () => {
  it('decodes pieces cut in the middle of a character, its byte order mark left out', () => {
    for (const encoding of ['utf-16le', 'utf-16be'] as const) {
      const bytes = encoderFor(encoding)('Forlì € 😀\r\n', true);
      const decode = decoderFor(encoding);
      let text = '';
      for (let i = 0; i < bytes.length; i += 3) { text += decode(bytes.subarray(i, i + 3), false); }
      text += decode(Buffer.alloc(0), true);
      expect(text).toBe('Forlì € 😀\r\n');
    }
  });
});

describe('files', () => {
  it('detects the encoding', async () => {
    const dir = makeTempDir('enc-');
    const file = (name: string, bytes: Buffer) => { const p = join(dir, name); writeFileSync(p, bytes); return p; };
    expect(await detectEncoding(file('u8.csv', Buffer.from('città;1\n')))).toBe('utf-8');
    expect(await detectEncoding(file('ascii.csv', Buffer.from('a,b\n')))).toBe('utf-8');
    expect(await detectEncoding(file('cp.csv', Buffer.from('citt\xe0;1\n', 'latin1')))).toBe('windows-1252');
    expect(await detectEncoding(file('le.csv', encoderFor('utf-16le')('a,b\n', true)))).toBe('utf-16le');
    expect(await detectEncoding(file('be.csv', encoderFor('utf-16be')('a,b\n', true)))).toBe('utf-16be');
    // Valid UTF-8 throughout but for a byte past the first megabyte
    expect(await detectEncoding(file('late.csv', Buffer.concat([Buffer.from('x'.repeat(3 << 20)), Buffer.from([0xe0, 0x0a])])))).toBe('windows-1252');
  });

  it('a UTF-8 copy, and back in the encoding', async () => {
    const dir = makeTempDir('enc-');
    const source = join(dir, 'f.csv');
    writeFileSync(source, encodeCp1252('nome;città\nNicolò;Forlì €\n'));
    const copy = await utf8Copy(source, 'windows-1252');
    expect(readFileSync(copy.path, 'utf8')).toBe('nome;città\nNicolò;Forlì €\n');
    const chunks: Buffer[] = [];
    await writeEncoded(copy.path, 'windows-1252', async b => { chunks.push(b); });
    expect(Buffer.concat(chunks)).toEqual(readFileSync(source));
  });
});
