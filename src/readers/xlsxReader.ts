/**
 * Excel workbooks (.xlsx, .xlsm): each sheet a table. DuckDB's own extension
 * takes the columns of the first row only (a title over the table hides all
 * the others), fails on a text in a column of numbers, and gives dates as
 * numbers when everything is read as text.
 */

import { readFileSync } from 'fs';
import { Kind, ListedTable, TableWriter, typeOf, uniqueNames, WrittenTable } from './tableFile';
import { attribute, readXml, STOP } from './xml';
import { ZipArchive } from './zip';

interface Cell { column: number; kind: number; text: string }

/** What a number is shown as: 0 a number, otherwise a date, a time of day, or both. */
type NumberFormat = 0 | typeof Kind.DATE | typeof Kind.TIME | typeof Kind.TIMESTAMP;

interface Workbook {
  zip: ZipArchive;
  sheets: { name: string; file: string }[];
  formats: NumberFormat[];
  /** Dates counted from 1904 (old Macs) */
  from1904: boolean;
  strings: string[];
}

function openWorkbook(path: string): Workbook {
  const bytes = readFileSync(path);
  // An OLE file: an encrypted workbook, or an .xls renamed
  if (bytes.length >= 8 && bytes.readUInt32BE(0) === 0xd0cf11e0) {
    throw new Error('it is password-protected, or in the old .xls format (save it as .xlsx in Excel)');
  }
  const zip = new ZipArchive(bytes);
  const rootTarget = [...relations(zip, '_rels/.rels').values()].find(r => r.type.endsWith('/officeDocument'))?.target ?? 'xl/workbook.xml';
  const root = resolve('', rootTarget);
  const workbook = zip.read(root);
  if (!workbook) { throw new Error('it is not an Excel workbook'); }
  const folder = root.slice(0, root.lastIndexOf('/') + 1);
  const related = relations(zip, `${folder}_rels/${root.slice(folder.length)}.rels`);

  const sheets: Workbook['sheets'] = [];
  let from1904 = false;
  readXml(workbook, {
    open(name, attributes) {
      if (name === 'workbookPr') { from1904 = /^(1|true)$/i.test(attribute(attributes, 'date1904') ?? ''); }
      if (name !== 'sheet') { return; }
      const target = related.get(attribute(attributes, 'id') ?? '');
      // Not the chart sheets
      if (target?.type.endsWith('/worksheet')) { sheets.push({ name: attribute(attributes, 'name') ?? '', file: resolve(folder, target.target) }); }
    },
  });
  const part = (type: string) => {
    const target = [...related.values()].find(r => r.type.endsWith(type))?.target;
    return target === undefined ? undefined : zip.read(resolve(folder, target));
  };
  return { zip, sheets, from1904, formats: readFormats(part('/styles')), strings: readStrings(part('/sharedStrings')) };
}

function relations(zip: ZipArchive, file: string): Map<string, { type: string; target: string }> {
  const found = new Map<string, { type: string; target: string }>();
  const bytes = zip.read(file);
  if (bytes) {
    readXml(bytes, {
      open(name, attributes) {
        if (name !== 'Relationship') { return; }
        found.set(attribute(attributes, 'Id') ?? '', { type: attribute(attributes, 'Type') ?? '', target: attribute(attributes, 'Target') ?? '' });
      },
    });
  }
  return found;
}

function resolve(folder: string, target: string): string {
  const parts: string[] = [];
  for (const part of (target.startsWith('/') ? target : folder + target).split('/')) {
    if (part === '..') { parts.pop(); } else if (part && part !== '.') { parts.push(part); }
  }
  return parts.join('/');
}

/** Text without its phonetic hints (Japanese); "_x000D_" is how Excel writes characters XML can't hold. */
function readStrings(bytes: Buffer | undefined): string[] {
  const strings: string[] = [];
  if (!bytes) { return strings; }
  let text = '';
  let inText = false;
  let phonetic = false;
  readXml(bytes, {
    open(name) {
      if (name === 'si') { text = ''; } else if (name === 't') { inText = !phonetic; } else if (name === 'rPh') { phonetic = true; }
    },
    close(name) {
      if (name === 'si') { strings.push(unescapeExcel(text)); } else if (name === 't') { inText = false; } else if (name === 'rPh') { phonetic = false; }
    },
    text(t) { if (inText) { text += t; } },
  });
  return strings;
}

function unescapeExcel(text: string): string {
  return text.includes('_x') ? text.replace(/_x([0-9a-f]{4})_/gi, (_, code) => String.fromCharCode(parseInt(code, 16))) : text;
}

/** What each cell style shows a number as. */
function readFormats(bytes: Buffer | undefined): NumberFormat[] {
  const custom = new Map<number, NumberFormat>();
  const formats: NumberFormat[] = [];
  if (!bytes) { return formats; }
  let inCells = false;
  readXml(bytes, {
    open(name, attributes) {
      if (name === 'numFmt') { custom.set(Number(attribute(attributes, 'numFmtId')), formatOf(attribute(attributes, 'formatCode') ?? '')); }
      if (name === 'cellXfs') { inCells = true; }
      if (name === 'xf' && inCells) {
        const id = Number(attribute(attributes, 'numFmtId') ?? 0);
        formats.push(custom.get(id) ?? builtInFormat(id));
      }
    },
    close(name) { if (name === 'cellXfs') { inCells = false; } },
  });
  return formats;
}

function builtInFormat(id: number): NumberFormat {
  if (id === 22) { return Kind.TIMESTAMP; }
  if ((id >= 14 && id <= 17) || (id >= 27 && id <= 31) || id === 36 || (id >= 50 && id <= 54) || id === 57 || id === 58) { return Kind.DATE; }
  if ((id >= 18 && id <= 21) || (id >= 32 && id <= 35) || (id >= 45 && id <= 47) || id === 55 || id === 56) { return Kind.TIME; }
  return 0;
}

/** From a format's code ("dd/mm/yyyy hh:mm"), its literal text, colors and languages aside. */
function formatOf(code: string): NumberFormat {
  const letters = code.split(';')[0]
    .replace(/"[^"]*"|\\.|[_*]./g, '')
    .replace(/\[(h+|m+|s+)\]/gi, 'h')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/general/gi, '')
    .toLowerCase();
  const time = /[hs]/.test(letters);
  // "m" is the minutes next to hours or seconds, the month otherwise
  const date = /[yd]/.test(letters) || (!time && letters.includes('m'));
  return date && time ? Kind.TIMESTAMP : date ? Kind.DATE : time ? Kind.TIME : 0;
}

const DAY = 86_400_000;

function numberCell(value: string, format: NumberFormat, from1904: boolean): [number, string] {
  const n = Number(value);
  if (!Number.isFinite(n)) { return [Kind.TEXT, value]; }
  // Dates of Excel: up to the year 9999
  if (format !== 0 && n >= 0 && n < 2_958_466) {
    if (format === Kind.TIME && n >= 1) { // a duration: "[h]:mm"
      const seconds = Math.round(n * 86400);
      const two = (v: number) => String(v).padStart(2, '0');
      return [Kind.TEXT, `${two(Math.floor(seconds / 3600))}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}`];
    }
    // Excel counts February 29, 1900, which wasn't: one day more before it
    const days = from1904 ? n - 24107 : n < 60 ? n - 25568 : n - 25569;
    const iso = new Date(Math.round(days * DAY)).toISOString();
    const time = iso.slice(11, 23).replace(/\.000$/, '');
    if (format === Kind.TIME) { return [Kind.TIME, time]; }
    if (format === Kind.DATE && Number.isInteger(n)) { return [Kind.DATE, iso.slice(0, 10)]; }
    return [Kind.TIMESTAMP, `${iso.slice(0, 10)} ${time}`];
  }
  return Number.isInteger(n) ? [Kind.INTEGER | (Number.isSafeInteger(n) ? 0 : Kind.REAL), String(n)] : [Kind.REAL, String(n)];
}

/** "AB12" → 27 (from 0). */
function columnOf(reference: string): number {
  let column = 0;
  for (let i = 0; i < reference.length; i++) {
    const letter = reference.charCodeAt(i) & ~32;
    if (letter < 65 || letter > 90) { break; }
    column = column * 26 + letter - 64;
  }
  return column - 1;
}

function columnLetters(column: number): string {
  return column < 26 ? String.fromCharCode(65 + column) : columnLetters(Math.floor(column / 26) - 1) + columnLetters(column % 26);
}

/** The rows of a sheet holding anything: their number (from 1) and cells, in order. */
function readRows(workbook: Workbook, bytes: Buffer, visit: (row: number, cells: Cell[]) => void): void {
  let row = 0;
  let cells: Cell[] = [];
  let column = -1;
  let type = 'n';
  let style = 0;
  let value = '';
  let collecting = false;
  let phonetic = false;
  readXml(bytes, {
    open(name, attributes) {
      switch (name) {
        case 'row': {
          row = Number(attribute(attributes, 'r') ?? row + 1);
          cells = [];
          column = -1;
          break;
        }
        case 'c': {
          // By hand: a cell's three attributes, millions of times
          let reference = '';
          type = 'n';
          style = 0;
          for (let at = 0; ;) {
            const equals = attributes.indexOf('=', at);
            if (equals < 0) { break; }
            let quote = equals + 1;
            while (quote < attributes.length && attributes[quote] !== '"' && attributes[quote] !== "'") { quote++; }
            const end = attributes.indexOf(attributes[quote], quote + 1);
            if (end < 0) { break; }
            const text = attributes.slice(quote + 1, end);
            switch (attributes.slice(at, equals).trim()) {
              case 'r': reference = text; break;
              case 't': type = text; break;
              case 's': style = Number(text); break;
            }
            at = end + 1;
          }
          column = reference ? columnOf(reference) : column + 1;
          value = '';
          break;
        }
        case 'v': collecting = true; break;
        case 't': collecting = !phonetic; break;
        case 'rPh': phonetic = true; break;
      }
    },
    close(name) {
      switch (name) {
        case 'v': case 't': collecting = false; break;
        case 'rPh': phonetic = false; break;
        case 'c': {
          const cell = cellOf(workbook, type, style, value);
          if (cell) { cells.push({ column, kind: cell[0], text: cell[1] }); }
          break;
        }
        case 'row': if (cells.length > 0) { visit(row, cells); } break;
        case 'sheetData': throw STOP;
      }
    },
    text(t) { if (collecting) { value += t; } },
  });
}

function cellOf(workbook: Workbook, type: string, style: number, value: string): [number, string] | undefined {
  switch (type) {
    case 's': { const text = workbook.strings[Number(value)]; return value !== '' && text ? [Kind.TEXT, text] : undefined; }
    case 'str': case 'inlineStr': return value === '' ? undefined : [Kind.TEXT, unescapeExcel(value)];
    case 'b': return value === '' ? undefined : [Kind.BOOLEAN, value === '1' || value === 'true' ? 'true' : 'false'];
    case 'e': return value === '' ? undefined : [Kind.TEXT, value]; // #N/A
    case 'd': { // ISO 8601, as some programs write
      const date = /^(\d{4}-\d\d-\d\d)(?:T(\d\d:\d\d:\d\d(?:\.\d+)?)Z?)?$/.exec(value);
      return !date ? (value === '' ? undefined : [Kind.TEXT, value]) : date[2] ? [Kind.TIMESTAMP, `${date[1]} ${date[2]}`] : [Kind.DATE, date[1]];
    }
    default: return value === '' ? undefined : numberCell(value, workbook.formats[style] ?? 0, workbook.from1904);
  }
}

/** Rows looked at to find where the table starts. */
const FIRST_ROWS = 100;

interface Layout {
  /** Number of the row holding the columns' names (undefined: none does) */
  header?: number;
  /** Number of the first row of the table */
  first: number;
  /** Rows above it, left out */
  skipped: number;
  names: Map<number, string>;
}

/**
 * Where the table of a sheet starts: its first rows, unless they are a title
 * or notes over a header — rows with few cells, before one of texts that is
 * as wide as the table.
 */
function layoutOf(rows: { row: number; cells: Cell[] }[]): Layout {
  const width = Math.max(...rows.map(r => r.cells.length));
  const wide = rows.findIndex(r => r.cells.length >= Math.max(1, width * 0.6));
  for (const index of wide > 0 ? [wide, 0] : [0]) {
    const { row, cells } = rows[index];
    if (isHeader(cells) && rows.length > index + 1) {
      return { header: row, first: row + 1, skipped: index, names: new Map(cells.map(c => [c.column, c.text.trim()])) };
    }
  }
  return { first: rows[0].row, skipped: 0, names: new Map() };
}

/** Names of columns: texts, or years among them ("Product", 2023, 2024). */
function isHeader(cells: Cell[]): boolean {
  const year = (c: Cell) => c.kind === Kind.INTEGER && Number(c.text) >= 1900 && Number(c.text) <= 2100;
  return cells.some(c => c.kind === Kind.TEXT) && cells.every(c => c.kind === Kind.TEXT || year(c));
}

function firstRows(workbook: Workbook, bytes: Buffer): { row: number; cells: Cell[] }[] {
  const rows: { row: number; cells: Cell[] }[] = [];
  readRows(workbook, bytes, (row, cells) => {
    rows.push({ row, cells });
    if (rows.length === FIRST_ROWS) { throw STOP; }
  });
  return rows;
}

function namesOf(layout: Layout, from: number, to: number): string[] {
  return uniqueNames(Array.from({ length: to - from + 1 }, (_, i) => layout.names.get(from + i) || columnLetters(from + i)));
}

/** The sheets, those without any value left out. */
export function listSheets(path: string): ListedTable[] {
  const workbook = openWorkbook(path);
  return workbook.sheets.flatMap(({ name, file }) => {
    // Its start is enough for the columns; all of it to say it is empty
    let rows = firstRows(workbook, workbook.zip.read(file, true) ?? Buffer.alloc(0));
    if (rows.length === 0) { rows = firstRows(workbook, workbook.zip.read(file) ?? Buffer.alloc(0)); }
    if (rows.length === 0) { return []; }
    const layout = layoutOf(rows);
    const columns = rows.slice(layout.skipped).flatMap(r => r.cells.map(c => c.column));
    return [{ name, columns: namesOf(layout, Math.min(...columns), Math.max(...columns)) }];
  });
}

export function readSheet(path: string, sheet: string, out: string): WrittenTable {
  const workbook = openWorkbook(path);
  const file = workbook.sheets.find(s => s.name === sheet)?.file;
  const bytes = file === undefined ? undefined : workbook.zip.read(file);
  if (!bytes) { throw new Error(`no sheet "${sheet}"`); }
  const start = firstRows(workbook, bytes);
  if (start.length === 0) { throw new Error(`the sheet "${sheet}" is empty`); }
  const layout = layoutOf(start);

  // The columns of the first rows; all over again if one further down goes beyond them
  const columns = start.filter(r => r.row >= (layout.header ?? layout.first)).flatMap(r => r.cells.map(c => c.column));
  let from = Math.min(...columns);
  let to = Math.max(...columns);
  let writer: TableWriter;
  for (;;) {
    const beyond = { from, to };
    writer = new TableWriter(out, to - from + 1);
    try {
      let next = layout.first;
      readRows(workbook, bytes, (row, cells) => {
        if (row < layout.first) { return; }
        for (const { column } of cells) {
          if (column < beyond.from) { beyond.from = column; }
          if (column > beyond.to) { beyond.to = column; }
        }
        if (beyond.from < from || beyond.to > to) { return; } // only looking for how far, from here on
        for (; next < row; next++) { writer.endRow(); } // rows left empty
        let column = from;
        for (const cell of cells) {
          for (; column < cell.column; column++) { writer.add(0, ''); }
          writer.add(cell.kind, cell.text);
          column++;
        }
        writer.endRow();
        next = row + 1;
      });
    } finally {
      writer.close();
    }
    if (beyond.from === from && beyond.to === to) { break; }
    ({ from, to } = beyond);
  }
  return {
    columns: namesOf(layout, from, to).map((name, i) => ({ name, type: typeOf(writer.kinds[i]) ?? 'VARCHAR' })),
    rows: writer.rows, longestLine: writer.longestLine, skippedRows: layout.skipped,
  };
}
