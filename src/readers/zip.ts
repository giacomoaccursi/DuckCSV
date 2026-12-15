/** The files of a zip archive (what an .xlsx is), read from memory. */

import { constants, inflateRawSync } from 'zlib';

interface Entry { method: number; size: number; offset: number }

export class ZipArchive {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly bytes: Buffer) {
    // The end record is last, after it only a comment (64 KB at most)
    let end = bytes.length - 22;
    const limit = Math.max(0, end - 65535);
    while (end >= limit && bytes.readUInt32LE(end) !== 0x06054b50) { end--; }
    if (end < limit || end < 0) { throw new Error('not a valid .xlsx file'); }
    const count = bytes.readUInt16LE(end + 10);
    let at = bytes.readUInt32LE(end + 16);
    for (let i = 0; i < count; i++) {
      if (bytes.readUInt32LE(at) !== 0x02014b50) { throw new Error('damaged file'); }
      if (bytes.readUInt16LE(at + 8) & 1) { throw new Error('the file is password-protected'); }
      const nameLength = bytes.readUInt16LE(at + 28);
      const name = bytes.toString('utf8', at + 46, at + 46 + nameLength);
      this.entries.set(normalized(name), {
        method: bytes.readUInt16LE(at + 10), size: bytes.readUInt32LE(at + 20), offset: bytes.readUInt32LE(at + 42),
      });
      at += 46 + nameLength + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
    }
  }

  /** A file's content, undefined if there is none. `start`: only about the first 64 KB packed. */
  read(name: string, start = false): Buffer | undefined {
    const entry = this.entries.get(normalized(name));
    if (!entry) { return undefined; }
    const { offset } = entry;
    if (this.bytes.readUInt32LE(offset) !== 0x04034b50) { throw new Error('damaged file'); }
    const from = offset + 30 + this.bytes.readUInt16LE(offset + 26) + this.bytes.readUInt16LE(offset + 28);
    const packed = this.bytes.subarray(from, from + (start ? Math.min(entry.size, 65536) : entry.size));
    if (entry.method === 0) { return packed; }
    if (entry.method !== 8) { throw new Error('packed in a way that is not supported'); }
    // SYNC_FLUSH: what there is of a part is given, instead of an error
    return inflateRawSync(packed, start ? { finishFlush: constants.Z_SYNC_FLUSH } : {});
  }
}

/** Names compared whatever their case; some programs write "\" or a leading "/". */
function normalized(name: string): string {
  return name.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
}
