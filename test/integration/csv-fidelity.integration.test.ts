/**
 * Integration tests: a CSV keeps its text. Cells are shown, searched,
 * filtered, copied and saved as the file writes them, while their types still
 * drive sorting, statistics and queries.
 *
 * DuckDB reads "1.50" as the number 1.5 and writes it back as "1.5": saving
 * after editing a single cell rewrote every other cell of such columns — and
 * some values were not even kept: a 20-digit id became 1.2345678901234567e+19
 * (on screen too), 0x1F became 31. The text of the cells whose DuckDB form
 * differs is now kept (for those cells only), and written back.
 *
 * Real CsvPreviewPanel (fake webview) + real DuckDB worker.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';

const extUri = vscode.Uri.file('/fake-extension');

/** Columns DuckDB types, written as people write them */
const COLUMNS: [string, string[]][] = [
  ['price', ['1.50', '10.00', '3.14159', '2']],
  ['sci', ['1e5', '2.5E-3', '7', '0.5']],
  ['bigid', ['12345678901234567890', '98765432109876543210', '1', '42']],
  ['hex', ['0x1F', '0xff', '0x10', '0x0']],
  ['flag', ['yes', 'no', 'yes', 'no']],
  ['bool', ['TRUE', 'False', 'true', 'FALSE']],
  ['day', ['31/12/2024', '01/02/2024', '15/06/2023', '28/02/2023']],
  ['at', ['2024-01-02 10:00', '2024-12-31T23:59:59', '2023-06-15 08:30', '2023-01-01 00:00:00']],
  ['nan', ['NaN', 'inf', '-inf', '1.0']],
];
const HEADER = ['id', ...COLUMNS.map(c => c[0])];
const ROWS = COLUMNS[0][1].map((_, r) => [String(r), ...COLUMNS.map(c => c[1][r])]);
const FILE = [HEADER, ...ROWS].map(r => r.join(',')).join('\n') + '\n';

describe('A CSV keeps its text', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let path: string;
  let clipboard: string[];

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-fidelity-'));
    path = join(tmp, 'data.csv');
    writeFileSync(path, FILE);
    clipboard = [];
    vi.spyOn(vscode.window as any, 'showWarningMessage').mockImplementation(async () => undefined);
    vi.spyOn(vscode.env.clipboard as any, 'writeText').mockImplementation(async (t: string) => { clipboard.push(t); });
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  async function open(file = path): Promise<FakeWebviewPanel> {
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(file) as any, 1 as any);
    const p = created[created.length - 1];
    await p.send({ type: 'ready' });
    expect(p.last('error')).toBeUndefined();
    return p;
  }
  const col = (name: string) => HEADER.indexOf(name);
  const grid = async (p: FakeWebviewPanel) => (await p.fetchPage(0, 100))!;
  const saved = () => readFileSync(path, 'utf8');

  it('the grid shows every cell as the file writes it (a 20-digit id whole, 0x1F, 1.50, yes, 31/12/2024)', async () => {
    const p = await open();
    expect((await grid(p)).rows).toEqual(ROWS);
    // …while the columns keep their types
    const types = p.last('dataPage').data.columnTypes;
    expect(types[col('price')]).toBe('DOUBLE');
    expect(types[col('day')]).toBe('DATE');
    expect(types[col('flag')]).toBe('BOOLEAN');
  });

  it('editing one cell and saving writes every other cell exactly as it was', async () => {
    const p = await open();
    const g = await grid(p);
    await p.send({ type: 'editCell', rowid: g.rowids[0], columnIndex: 0, value: '100' });
    await p.send({ type: 'save' });
    expect(saved()).toBe(FILE.replace('\n0,', '\n100,'));
  });

  it('a value typed in such a column is kept as typed; undo puts the file\'s text back', async () => {
    const p = await open();
    const g = await grid(p);
    await p.send({ type: 'editCell', rowid: g.rowids[1], columnIndex: col('price'), value: '2.50' });
    expect((await grid(p)).rows[1][col('price')]).toBe('2.50');
    await p.send({ type: 'editCell', rowid: g.rowids[2], columnIndex: col('day'), value: '2025-03-01' });
    await p.send({ type: 'save' });
    expect(saved()).toBe(FILE.replace('10.00', '2.50').replace('15/06/2023', '2025-03-01'));
    await p.send({ type: 'undo' });
    await p.send({ type: 'undo' });
    expect(p.last('error')).toBeUndefined();
    // the column stays a date column; every cell shows its text again
    expect(p.last('dataPage')?.data?.columnTypes?.[col('day')] ?? 'DATE').toBe('DATE');
    expect((await grid(p)).rows).toEqual(ROWS);
    await p.send({ type: 'save' });
    expect(saved()).toBe(FILE);
  });

  it('text typed into a number column makes it text — keeping every other cell\'s text; undo makes it a number again', async () => {
    const p = await open();
    const g = await grid(p);
    await p.send({ type: 'editCell', rowid: g.rowids[0], columnIndex: col('price'), value: 'n/a' });
    expect((await grid(p)).rows.map(r => r[col('price')])).toEqual(['n/a', '10.00', '3.14159', '2']);
    await p.send({ type: 'save' });
    expect(saved()).toBe(FILE.replace('1.50', 'n/a'));
    await p.send({ type: 'undo' });
    const types = (await engine.query(`DESCRIBE "${p.last('dataPage')?.data?.tableName ?? 'data'}"`)).rows;
    expect(types.find(r => r[0] === 'price')?.[1]).toBe('DOUBLE');
    expect((await grid(p)).rows).toEqual(ROWS);
    await p.send({ type: 'save' });
    expect(saved()).toBe(FILE);
  });

  it('sorting still follows the values (numbers, dates), showing the file\'s text', async () => {
    const p = await open();
    await p.send({ type: 'sort', columnIndex: col('price'), direction: 'asc' });
    expect((await grid(p)).rows.map(r => r[col('price')])).toEqual(['1.50', '2', '3.14159', '10.00']);
    await p.send({ type: 'sort', columnIndex: col('day'), direction: 'asc' });
    expect((await grid(p)).rows.map(r => r[col('day')])).toEqual(['28/02/2023', '15/06/2023', '01/02/2024', '31/12/2024']);
  });

  it('searching and filtering use the text shown', async () => {
    const p = await open();
    await p.send({ type: 'search', term: '1.50' });
    expect((await grid(p)).rows.map(r => r[0])).toEqual(['0']);
    await p.send({ type: 'search', term: 'yes' });
    expect((await grid(p)).rows.map(r => r[0])).toEqual(['0', '2']);
    await p.send({ type: 'search', term: '31/12' });
    expect((await grid(p)).rows.map(r => r[0])).toEqual(['0']);
    await p.send({ type: 'search', term: '' });
    p.clearMessages();
    await p.send({ type: 'getColumnValues', columnIndex: col('price') });
    expect([...p.last('columnValues').data.values].sort()).toEqual(['1.50', '10.00', '2', '3.14159']);
    await p.send({ type: 'setFilters', filters: { [col('price')]: ['10.00'] } });
    expect((await grid(p)).rows.map(r => r[0])).toEqual(['1']);
    await p.send({ type: 'setFilters', filters: { [col('day')]: ['31/12/2024', '15/06/2023'] } });
    expect((await grid(p)).rows.map(r => r[0])).toEqual(['0', '2']);
  });

  it('copying and the whole value of a cell are the text shown', async () => {
    const p = await open();
    const g = await grid(p);
    await p.send({ type: 'copyCells', rowids: g.rowids.slice(0, 2), columns: [col('bigid'), col('hex')], header: false, delimiter: ',' });
    expect(clipboard.at(-1)).toBe('12345678901234567890,0x1F\n98765432109876543210,0xff');
    p.clearMessages();
    await p.send({ type: 'cellValue', rowid: g.rowids[0], columnIndex: col('bigid') });
    expect(p.last('cellValue').data.text).toBe('12345678901234567890');
  });

  it('deleted rows come back with their text; saving writes the file as it was', async () => {
    const p = await open();
    const g = await grid(p);
    await p.send({ type: 'deleteRows', rowids: g.rowids.slice(1, 3) });
    await p.send({ type: 'save' });
    expect(saved()).toBe([HEADER, ROWS[0], ROWS[3]].map(r => r.join(',')).join('\n') + '\n');
    await p.send({ type: 'undo' });
    expect((await grid(p)).rows).toEqual(ROWS);
    await p.send({ type: 'save' });
    expect(saved()).toBe(FILE);
  });

  it('statistics and queries use the values', async () => {
    const p = await open();
    p.clearMessages();
    await p.send({ type: 'selectionStats', columns: [col('price')], startRow: 0, endRow: 3 });
    expect(p.last('selectionStatsResult').data).toMatchObject({ sum: 16.64159, min: 1.5, max: 10 });
    await p.send({ type: 'executeQuery', sql: `SELECT * FROM "${p.last('dataPage')?.data?.tableName ?? 'data'}" WHERE price > 2`, mode: 'inline' });
    expect(p.last('queryError')).toBeUndefined();
    const result = p.last('dataPage').data;
    expect(result.headers).toEqual(HEADER); // nothing of ours shows
    expect(result.filteredRows).toBe(2);
  });

  it('a file whose cells DuckDB writes back as they are keeps nothing extra', async () => {
    const plain = join(tmp, 'plain.csv');
    writeFileSync(plain, 'id,amount,day\n1,5,2024-01-02\n2,-3,2024-12-31\n');
    const p = await open(plain);
    const columns = (await engine.query(`SELECT column_name FROM information_schema.columns WHERE table_name = '${p.last('dataPage').data.tableName}'`)).rows.map(r => r[0]);
    expect(columns.filter(c => c.startsWith('__duckcsv_text'))).toEqual([]);
  });

  describe('a value that does not fit the type DuckDB guessed for its column', () => {
    // DuckDB guesses a column's type from a sample; a row whose value did not
    // fit it could not be read at all (skipped, and lost on save): such a
    // column is read as text instead, every row kept
    let warnings: string[];
    beforeEach(() => {
      warnings = [];
      vi.mocked(vscode.window.showWarningMessage as any).mockImplementation(async (m: string) => { warnings.push(m); return undefined; });
    });

    it('a date written another way: every row read, the column as text, saved as it was', async () => {
      const mixed = join(tmp, 'mixed.csv');
      const text = 'id,day\n' + Array.from({ length: 40 }, (_, i) => `${i},${String(1 + (i % 28)).padStart(2, '0')}/03/2024`).join('\n') + '\n40,2024-03-31\n';
      writeFileSync(mixed, text);
      const p = await open(mixed);
      expect(warnings.filter(m => /could not be read/i.test(m))).toEqual([]);
      expect(p.last('dataPage').data.totalRows).toBe(41);
      expect((await p.fetchPage(40, 1))!.rows[0]).toEqual(['40', '2024-03-31']);
      await p.send({ type: 'editCell', rowid: 0, columnIndex: 0, value: '0' });
      await p.send({ type: 'save' });
      expect(readFileSync(mixed, 'utf8')).toBe(text);
    });

    it('text far down a column of numbers (past the rows DuckDB looks at)', async () => {
      const late = join(tmp, 'late.csv');
      const text = 'id,amount\n' + Array.from({ length: 25_000 }, (_, i) => `${i},${i % 100}`).join('\n') + '\n25000,n/a\n';
      writeFileSync(late, text);
      const p = await open(late);
      expect(warnings.filter(m => /could not be read/i.test(m))).toEqual([]);
      expect(p.last('dataPage').data.totalRows).toBe(25_001);
      expect((await p.fetchPage(25_000, 1))!.rows[0]).toEqual(['25000', 'n/a']);
      await p.send({ type: 'editCell', rowid: 0, columnIndex: 0, value: '0' });
      await p.send({ type: 'save' });
      expect(readFileSync(late, 'utf8')).toBe(text);
    });

    // DuckDB renames some columns (a repeated name, an empty one, no header
    // line at all): the column must still be found by the name it reads
    for (const [name, header, expectedHeaders] of [
      ['a name used twice', 'n,n', ['n', 'n_1']],
      ['an empty name', 'id,', ['id', 'column1']],
      ['no header line', null, ['column0', 'column1']],
    ] as const) {
      it(`text far down such a column, with ${name}`, async () => {
        const late = join(tmp, 'renamed.csv');
        const body = Array.from({ length: 25_000 }, (_, i) => `${i + 1000},${i % 100}`).join('\n') + '\n26000,n/a\n';
        const text = (header === null ? '' : header + '\n') + body;
        writeFileSync(late, text);
        const p = await open(late);
        expect(warnings.filter(m => /could not be read/i.test(m))).toEqual([]);
        expect(p.last('dataPage').data.headers).toEqual(expectedHeaders);
        expect(p.last('dataPage').data.totalRows).toBe(25_001);
        expect((await p.fetchPage(25_000, 1))!.rows[0]).toEqual(['26000', 'n/a']);
        await p.send({ type: 'editCell', rowid: 0, columnIndex: 0, value: '1000' });
        await p.send({ type: 'save' });
        expect(readFileSync(late, 'utf8')).toBe(text);
      });
    }

    it('a row with too many fields is still reported (that is not a type)', async () => {
      const bad = join(tmp, 'bad.csv');
      writeFileSync(bad, 'id,name\n1,a\n2,b,extra\n3,c\n');
      await open(bad);
      expect(warnings.some(m => /could not be read/i.test(m))).toBe(true);
    });
  });
});
