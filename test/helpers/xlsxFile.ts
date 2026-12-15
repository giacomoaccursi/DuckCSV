/** Make an .xlsx by hand, as small as Excel still opens it (no dependency: a zip of a few XML files). */

import { writeFileSync } from 'fs';
import { crc32, deflateRawSync } from 'zlib';

/** A cell as its XML, or a plain value. Dates: { n, s } with the style's number format. */
export type TestCell = string | number | boolean | null | { n: number; format: string } | { xml: string };

const escapeXml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const letters = (c: number): string => (c < 26 ? String.fromCharCode(65 + c) : letters(Math.floor(c / 26) - 1) + letters(c % 26));

export function zip(files: Record<string, string | Buffer>): Buffer {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content as string);
    const packed = deflateRawSync(data);
    const file = Buffer.from(name);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(8, 4);
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(file.length, 22);
    const local = Buffer.concat([Buffer.from('504b0304', 'hex'), common, file, packed]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    directory.push(Buffer.concat([Buffer.from('504b01021400', 'hex'), common, tail, file]));
    parts.push(local);
    offset += local.length;
  }
  const entries = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(directory.length, 8);
  end.writeUInt16LE(directory.length, 10);
  end.writeUInt32LE(entries.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, entries, end]);
}

/**
 * Sheets by name: rows from the first, an empty array for an empty one.
 * Texts go in the shared strings, as Excel writes them.
 */
export function makeXlsx(path: string, sheets: Record<string, TestCell[][]>, options: { date1904?: boolean } = {}): void {
  const strings: string[] = [];
  const formats: string[] = [];
  const styleOf = (format: string) => { if (!formats.includes(format)) { formats.push(format); } return formats.indexOf(format) + 1; };
  const cellXml = (cell: TestCell, at: string): string => {
    if (cell === null) { return ''; }
    if (typeof cell === 'string') { strings.push(cell); return `<c r="${at}" t="s"><v>${strings.length - 1}</v></c>`; }
    if (typeof cell === 'number') { return `<c r="${at}"><v>${cell}</v></c>`; }
    if (typeof cell === 'boolean') { return `<c r="${at}" t="b"><v>${cell ? 1 : 0}</v></c>`; }
    if ('xml' in cell) { return cell.xml.replace('<c', `<c r="${at}"`); }
    return `<c r="${at}" s="${styleOf(cell.format)}"><v>${cell.n}</v></c>`;
  };
  const names = Object.keys(sheets);
  const files: Record<string, string> = {};
  names.forEach((name, i) => {
    const rows = sheets[name].map((cells, r) => (cells.length === 0 ? '' : `<row r="${r + 1}">${cells.map((c, k) => cellXml(c, `${letters(k)}${r + 1}`)).join('')}</row>`));
    files[`xl/worksheets/sheet${i + 1}.xml`] = `<?xml version="1.0" encoding="UTF-8"?>\n<worksheet xmlns="m"><sheetData>${rows.join('')}</sheetData></worksheet>`;
  });
  const relation = (id: string, type: string, target: string) => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`;
  const relations = (list: string) => `<?xml version="1.0"?><Relationships xmlns="r">${list}</Relationships>`;
  writeFileSync(path, zip({
    '_rels/.rels': relations(relation('rId1', 'officeDocument', 'xl/workbook.xml')),
    'xl/workbook.xml': `<?xml version="1.0"?><workbook xmlns="m" xmlns:r="r"><workbookPr${options.date1904 ? ' date1904="1"' : ''}/><sheets>` +
      names.map((n, i) => `<sheet name="${escapeXml(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') + '</sheets></workbook>',
    'xl/_rels/workbook.xml.rels': relations(names.map((_, i) => relation(`rId${i + 1}`, 'worksheet', `worksheets/sheet${i + 1}.xml`)).join('') +
      relation('rIdS', 'sharedStrings', '/xl/sharedStrings.xml') + relation('rIdT', 'styles', 'styles.xml')),
    ...files,
    'xl/styles.xml': `<styleSheet xmlns="m"><numFmts>${formats.map((f, i) => `<numFmt numFmtId="${164 + i}" formatCode="${escapeXml(f)}"/>`).join('')}</numFmts>` +
      `<cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs><xf numFmtId="0"/>${formats.map((_, i) => `<xf numFmtId="${164 + i}"/>`).join('')}</cellXfs></styleSheet>`,
    'xl/sharedStrings.xml': `<sst xmlns="m">${strings.map(s => `<si><t xml:space="preserve">${escapeXml(s)}</t></si>`).join('')}</sst>`,
  }));
}
