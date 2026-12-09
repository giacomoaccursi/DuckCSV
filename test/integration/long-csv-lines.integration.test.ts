/**
 * Integration tests: CSV files with lines longer than DuckDB reads by default
 * (2,000,000 bytes). The user's Parquet file saved as CSV has rows of 2.5 MB
 * (its nested values as text): it could not be opened ("Maximum line size of
 * 2000000 bytes exceeded"). Such files are read with a limit as long as their
 * lines, found from DuckDB's own error.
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

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const extUri = vscode.Uri.file('/fake-extension');
const LONG = 2_500_000;

describe('CSV files with very long lines', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-long-lines-'));
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  async function open(path: string): Promise<FakeWebviewPanel> {
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
    const p = created[created.length - 1];
    await p.send({ type: 'ready' });
    return p;
  }

  async function wholeValue(p: FakeWebviewPanel, rowid: number, columnIndex: number): Promise<string> {
    await p.send({ type: 'cellValue', rowid, columnIndex });
    return p.last('cellValue').data.text;
  }

  it('a line of 2.5 MB among the first ones: the file opens, the value whole', async () => {
    const path = join(tmp, 'payloads.csv');
    const payload = `"[{'amt': 1.5, 'note': ""x""}, ${'y'.repeat(LONG)}]"`;
    writeFileSync(path, `id,code,payload\n1,A,${payload}\n2,B,short\n`);
    const p = await open(path);
    expect(p.last('error')).toBeUndefined();
    const page = p.last('dataPage').data;
    expect(page.headers).toEqual(['id', 'code', 'payload']);
    expect(page.totalRows).toBe(2);
    expect(page.rows.map((r: string[]) => r[1])).toEqual(['A', 'B']);
    const value = await wholeValue(p, page.rowids[0], 2);
    expect(value.length).toBe(LONG + `[{'amt': 1.5, 'note': "x"}, ]`.length);
  });

  it('a long line far down the file (past the rows DuckDB guesses the format from): the file opens', async () => {
    const path = join(tmp, 'late.csv');
    const rows = Array.from({ length: 25_000 }, (_, i) => `${i},row ${i}`);
    rows.push(`25000,${'z'.repeat(LONG)}`);
    writeFileSync(path, `id,text\n${rows.join('\n')}\n`);
    const p = await open(path);
    expect(p.last('error')).toBeUndefined();
    expect(p.last('dataPage').data.totalRows).toBe(25_001);
    await p.send({ type: 'sort', columnIndex: 0, direction: 'desc' });
    const last = p.last('dataPage').data;
    expect(last.rows[0][0]).toBe('25000');
    expect((await wholeValue(p, last.rowids[0], 1)).length).toBe(LONG);
  });

  it('saved again: the file as it was, long line included', async () => {
    const path = join(tmp, 'payloads.csv');
    const original = `id,code,payload\n1,A,${'q'.repeat(LONG)}\n2,B,short\n`;
    writeFileSync(path, original);
    const p = await open(path);
    await p.send({ type: 'editCell', rowid: p.last('dataPage').data.rowids[1], columnIndex: 1, value: 'C' });
    vi.spyOn(vscode.window as any, 'showWarningMessage').mockResolvedValue('Overwrite');
    await p.send({ type: 'save' });
    expect(p.last('saved')).toBeDefined();
    expect(readFileSync(path, 'utf8')).toBe(original.replace('2,B,', '2,C,'));
  });
});
