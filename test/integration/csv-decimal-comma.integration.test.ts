/**
 * Integration tests: numbers written with a decimal comma (1.234,56, as
 * Excel writes them in Italy, Germany, France…) are read as numbers — they
 * were text: no sum, no sort by value — and shown and saved as written.
 *
 * Real CsvPreviewPanel (fake webview) + real DuckDB.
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
import { decimalCommaNumber } from '../../src/services/TableManager';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
const extUri = vscode.Uri.file('/fake-extension');
const ITALIAN = 'nome;importo;sconto;pezzi;data\nAnna;1.234,50;1,5;1.200;31/12/2024\nLuca;2,00;0;3;01/01/2025\nSara;-12.345,9;0,25;12;15/03/2025\n';

describe('numbers with a decimal comma', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-decimal-'));
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  async function open(name: string, text: string): Promise<{ panel: FakeWebviewPanel; path: string }> {
    const path = join(tmp, name);
    writeFileSync(path, text);
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
    const panel = created[created.length - 1];
    await panel.send({ type: 'ready' });
    expect(panel.last('error')).toBeUndefined();
    return { panel, path };
  }
  const query = async (panel: FakeWebviewPanel, sql: string) => {
    await panel.send({ type: 'executeQuery', sql, mode: 'inline' });
    return panel.last('dataPage').data.rows;
  };

  it('read as numbers, shown as written', async () => {
    const { panel } = await open('it.csv', ITALIAN);
    const data = panel.last('dataPage').data;
    expect(data.columnTypes).toEqual(['VARCHAR', 'DOUBLE', 'DOUBLE', 'BIGINT', 'DATE']);
    expect(data.rows.map((r: string[]) => r.slice(1, 4))).toEqual([['1.234,50', '1,5', '1.200'], ['2,00', '0', '3'], ['-12.345,9', '0,25', '12']]);
    expect(await query(panel, 'SELECT sum(importo), sum(pezzi) FROM it')).toEqual([['-11109.4', '1215']]);
    await panel.send({ type: 'fileInfo' });
    expect(panel.last('fileInfo').data.sections[0].rows).toContainEqual(['Numbers', 'decimal comma: 1.234,56']);
  });

  it('a number typed with a comma is that number; the file is saved as written', async () => {
    const { panel, path } = await open('it.csv', ITALIAN);
    await panel.send({ type: 'editCell', rowid: 1, columnIndex: 1, value: '3,75' });
    expect(panel.last('cellEditConfirm').data).toMatchObject({ value: '3,75', columnTypes: ['VARCHAR', 'DOUBLE', 'DOUBLE', 'BIGINT', 'DATE'] });
    await panel.send({ type: 'editCell', rowid: 0, columnIndex: 3, value: '2.500' });
    // Numbers (a query's result shows DuckDB's form)
    expect(await query(panel, 'SELECT importo, pezzi FROM it WHERE nome IN (\'Anna\', \'Luca\') ORDER BY nome')).toEqual([['1234.5', '2500'], ['3.75', '3']]);
    await panel.send({ type: 'clearQuery' });
    await panel.send({ type: 'save' });
    expect(readFileSync(path, 'utf8')).toBe(ITALIAN.replace('2,00', '3,75').replace('1.200', '2.500'));
  });

  it('a file of decimal points stays one, with ; too', async () => {
    const { panel } = await open('en.csv', 'a;b;c\n1.5;2;1.234\n3.25;4;5\n');
    expect(panel.last('dataPage').data.columnTypes).toEqual(['DOUBLE', 'BIGINT', 'DOUBLE']);
    expect(await query(panel, 'SELECT sum(c) FROM en')).toEqual([['6.234']]);
  });

  it('a comma-separated file is not one', async () => {
    const { panel } = await open('c.csv', 'a,b\n"1,5",2\n');
    expect(panel.last('dataPage').data.columnTypes).toEqual(['VARCHAR', 'BIGINT']);
  });

  it('decimalCommaNumber', () => {
    expect(decimalCommaNumber('1.234,5')).toBe('1234.5');
    expect(decimalCommaNumber(' -3,75 ')).toBe('-3.75');
    expect(decimalCommaNumber('12')).toBe('12');
    expect(decimalCommaNumber('1.5')).toBeUndefined();
    expect(decimalCommaNumber('1,2,3')).toBeUndefined();
    expect(decimalCommaNumber('abc')).toBeUndefined();
  });
});
