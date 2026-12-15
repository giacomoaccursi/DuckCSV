/**
 * Integration tests: Excel workbooks. Every sheet is a table; its table is
 * found under a title, its dates are dates, and no cell is lost.
 *
 * Real CsvWorkspacePanel (fake webview) + real DuckDB + real reader worker.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { makeXlsx, TestCell, zip } from '../helpers/xlsxFile';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { DatabaseEditorProvider, EXCEL_EDITOR } from '../../src/panels/DatabaseEditorProvider';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const extUri = vscode.Uri.file('/fake-extension');
const date = (n: number): TestCell => ({ n, format: 'dd/mm/yyyy' });

describe('Excel workbooks', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let path: string;
  let notices: string[];

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-xlsx-'));
    path = join(tmp, 'Sales [2024].xlsx');
    notices = [];
    vi.spyOn(vscode.window as any, 'showInformationMessage').mockImplementation(async (m: any) => { notices.push(m); return undefined; });
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  async function open(file = path): Promise<FakeWebviewPanel> {
    const panel = new FakeWebviewPanel(EXCEL_EDITOR, 'xlsx');
    created.push(panel);
    const provider = new DatabaseEditorProvider(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any);
    provider.resolveCustomEditor(provider.openCustomDocument(vscode.Uri.file(file) as any), panel as any);
    await panel.send({ type: 'ready' });
    return panel;
  }
  const page = (p: FakeWebviewPanel) => p.last('dataPage').data;
  async function sheet(rows: TestCell[][], options = {}): Promise<any> {
    makeXlsx(path, { Sheet1: rows }, options);
    const p = await open();
    expect(p.last('error')).toBeUndefined();
    return page(p);
  }

  it('every sheet a table, named for queries; empty ones left out; the first one shown', async () => {
    makeXlsx(path, {
      'Cover': [[], [null, null]],
      'Sales 2024': [['id', 'name'], [1, 'Ann'], [2, 'Bòb & <co>']],
      "Città d'arte": [['id', 'city'], [1, 'Forlì']],
      '23 Q1': [['id'], [1], [2]],
    });
    const p = await open();
    expect(p.last('error')).toBeUndefined();
    expect(p.last('tableList').tables.map((t: any) => [t.name, t.headers, t.rows])).toEqual([
      ['sales_2024', ['id', 'name'], undefined], ['città_d_arte', ['id', 'city'], 'unknown'], ['_23_q1', ['id'], 'unknown'],
    ]);
    expect(page(p)).toMatchObject({ tableName: 'sales_2024', headers: ['id', 'name'], columnTypes: ['BIGINT', 'VARCHAR'], totalRows: 2 });
    expect(page(p).rows).toEqual([['1', 'Ann'], ['2', 'Bòb & <co>']]);
    await p.send({ type: 'executeQuery', sql: 'SELECT name, city FROM sales_2024 JOIN città_d_arte USING (id)', mode: 'inline' });
    expect(page(p).rows).toEqual([['Ann', 'Forlì']]);
    expect(notices).toEqual([]);
  });

  it('numbers, dates, times and booleans as what they are', async () => {
    const data = await sheet([
      ['int', 'dec', 'date', 'when', 'time', 'ok', 'long', 'price'],
      [1, 1.5, date(45292), { n: 45292.4375, format: 'yyyy-mm-dd hh:mm' }, { n: 0.4375, format: 'h:mm AM/PM' }, true, { n: 1.5, format: '[h]:mm:ss' }, { n: 12.5, format: '[Red]#,##0.00 "dollars"' }],
      [2, 2, date(59), { n: 45293, format: 'yyyy-mm-dd hh:mm' }, { n: 0, format: 'h:mm' }, false, { n: 2, format: '[h]:mm:ss' }, { n: 3, format: '0.00E+00' }],
    ]);
    expect(data.columnTypes).toEqual(['BIGINT', 'DOUBLE', 'DATE', 'TIMESTAMP', 'TIME', 'BOOLEAN', 'VARCHAR', 'DOUBLE']);
    expect(data.rows).toEqual([
      ['1', '1.5', '2024-01-01', '2024-01-01 10:30:00', '10:30:00', 'true', '36:00:00', '12.5'],
      ['2', '2.0', '1900-02-28', '2024-01-02 00:00:00', '00:00:00', 'false', '48:00:00', '3.0'],
    ]);
  });

  it('dates counted from 1904', async () => {
    expect((await sheet([['d'], [date(43830)]], { date1904: true })).rows).toEqual([['2024-01-01']]);
  });

  it('a title and notes over the table: left out, saying so', async () => {
    const data = await sheet([['Sales report'], [], ['Client:', 'Rossi'], ['id', 'name', 'city', 'total'], [1, 'Ann', 'Rome', 5], [2, 'Bob', 'Bari', 6]]);
    expect(data.headers).toEqual(['id', 'name', 'city', 'total']);
    expect(data.totalRows).toBe(2);
    expect(notices).toEqual([expect.stringMatching(/sheet1: 2 rows above the table are not shown/)]);
  });

  it('a table that does not start in A1, with empty rows and cells inside', async () => {
    const data = await sheet([[], [null, null, 'x', 'y'], [null, null, 1, null], [], [null, null, null, 'b'], [null, null, 3, 'c', 'extra']]);
    expect(data.headers).toEqual(['x', 'y', 'E']);
    expect(data.rows).toEqual([['1', '', ''], ['', '', ''], ['', 'b', ''], ['3', 'c', 'extra']]);
  });

  it('no header: the letters of Excel, and every row kept', async () => {
    const data = await sheet([[1, 'a'], [2, 'b']]);
    expect(data.headers).toEqual(['A', 'B']);
    expect(data.rows).toEqual([['1', 'a'], ['2', 'b']]);
  });

  it('headers repeated, missing, or years', async () => {
    expect((await sheet([['x', 'X', null, 2023], [1, 2, 3, 4]])).headers).toEqual(['x', 'X_1', 'C', '2023']);
  });

  it('a text, an error or a date among numbers, however far down: text, none lost', async () => {
    const rows: TestCell[][] = Array.from({ length: 3000 }, (_, i) => [i, i, i]);
    const data = await sheet([['a', 'b', 'c'], ...rows, ['n/a', { xml: '<c t="e"><v>#DIV/0!</v></c>' }, date(45292)]]);
    expect(data.columnTypes).toEqual(['VARCHAR', 'VARCHAR', 'VARCHAR']);
    expect((await engine.query('SELECT a, b, c FROM sheet1 ORDER BY rowid DESC LIMIT 2')).rows).toEqual([['n/a', '#DIV/0!', '2024-01-01'], ['2999', '2999', '2999']]);
  });

  it('formulas: their last result; texts in every form Excel writes', async () => {
    const data = await sheet([
      ['v', 't'],
      [{ xml: '<c><f>A1*2</f><v>6</v></c>' }, { xml: '<c t="str"><f>"a"&amp;"b"</f><v>ab</v></c>' }],
      [{ xml: '<c><f>B1</f></c>' }, { xml: '<c t="inlineStr"><is><r><t>rich </t></r><r><t xml:space="preserve">text</t></r><rPh><t>no</t></rPh></is></c>' }],
      [7, 'two_x000D_\nlines, "quoted"'],
    ]);
    expect(data.columnTypes).toEqual(['BIGINT', 'VARCHAR']);
    expect(data.rows).toEqual([['6', 'ab'], ['', 'rich text'], ['7', 'two\r\nlines, "quoted"']]);
  });

  it('a large sheet: all its rows, in order', async () => {
    const data = await sheet([['id', 'name'], ...Array.from({ length: 60_000 }, (_, i) => [i, `name ${i}`])]);
    expect(data.totalRows).toBe(60_000);
    expect((await engine.query('SELECT count(*) FILTER (id = __duckcsv_row_id AND name = \'name \' || id) FROM sheet1')).rows).toEqual([['60000']]);
  });

  it('saved again in Excel: read again; the file itself is never written', async () => {
    makeXlsx(path, { A: [['x'], [1]] });
    const p = await open();
    makeXlsx(path, { A: [['x', 'y'], [1, 2], [3, 4]] });
    const bytes = readFileSync(path);
    utimesSync(path, new Date(), new Date(Date.now() + 5000));
    await p.setVisible(true);
    expect(page(p)).toMatchObject({ headers: ['x', 'y'], totalRows: 2 });
    expect(readFileSync(path).equals(bytes)).toBe(true);
  });

  it('what is not a workbook says why', async () => {
    const failure = async (content: Buffer | string) => { writeFileSync(path, content); return (await open()).last('error').message; };
    expect(await failure('hello')).toBe('"Sales [2024].xlsx" is not an Excel workbook.');
    expect(await failure(Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(600)]))).toMatch(/password-protected/);
    expect(await failure(zip({ 'a.txt': 'x' }))).toMatch(/not an Excel workbook/);
    makeXlsx(path, { A: [] });
    expect((await open()).last('error').message).toBe('"Sales [2024].xlsx" is empty.');
    makeXlsx(path, { A: [['x'], [1]] });
    expect(await failure(readFileSync(path).subarray(0, 300))).toMatch(/not a valid \.xlsx/);
  });

  it('the manifest opens *.xlsx and *.xlsm in DuckCSV', () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf8'));
    expect(pkg.contributes.customEditors.find((e: any) => e.viewType === EXCEL_EDITOR).selector).toEqual([{ filenamePattern: '*.xlsx' }, { filenamePattern: '*.xlsm' }]);
  });
});
