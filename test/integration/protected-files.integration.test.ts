/**
 * Integration tests: files the user can read but not write.
 *
 * DuckDB-WASM opens every file it reads for reading AND writing: a read-only
 * CSV could not be opened at all (EACCES), and on Windows neither could a
 * CSV that Excel has open (Excel lets other programs read it, not write it).
 * Such files are read through a private copy; saving over them still says
 * why it can't, and Save As works.
 *
 * Real CsvPreviewPanel (fake webview) + real DuckDB worker.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';

const extUri = vscode.Uri.file('/fake-extension');
// Permissions don't apply to root (and chmod is not how Windows marks files read-only)
const skip = (typeof process.getuid === 'function' && process.getuid() === 0) || process.platform === 'win32';

describe.skipIf(skip)('Files that can be read but not written', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let errors: string[];

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-protected-'));
    errors = [];
    vi.spyOn(vscode.window as any, 'showWarningMessage').mockImplementation(async () => undefined);
    vi.spyOn(vscode.window as any, 'showErrorMessage').mockImplementation(async (m: string) => { errors.push(m); return undefined; });
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    for (const f of readdirSync(tmp)) { try { chmodSync(join(tmp, f), 0o644); } catch { /* ignore */ } }
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  async function open(name: string, content: string, mode: number): Promise<{ p: FakeWebviewPanel; path: string }> {
    const path = join(tmp, name);
    writeFileSync(path, content);
    chmodSync(path, mode);
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
    const p = created[created.length - 1];
    await p.send({ type: 'ready' });
    return { p, path };
  }

  it('a read-only CSV opens and shows its rows', async () => {
    const { p } = await open('readonly.csv', 'id,name\n1,Ann\n2,Bob\n', 0o444);
    expect(p.last('error')?.message).toBeUndefined();
    expect((await p.fetchPage(0, 10))!.rows).toEqual([['1', 'Ann'], ['2', 'Bob']]);
    // ...and sorting, searching and queries work as usual
    await p.send({ type: 'sort', columnIndex: 1, direction: 'desc' });
    expect((await p.fetchPage(0, 10))!.rows[0]).toEqual(['2', 'Bob']);
    await p.send({ type: 'executeQuery', sql: `SELECT name FROM ${p.last('dataPage').data.tableName} WHERE id = 1`, mode: 'inline' });
    expect(p.last('queryError')).toBeUndefined();
  });

  it('a read-only CSV with an unusual name (read through an alias) opens too', async () => {
    const { p } = await open('report (1) [final].csv', 'id\n7\n', 0o444);
    expect(p.last('error')?.message).toBeUndefined();
    expect((await p.fetchPage(0, 10))!.rows).toEqual([['7']]);
  });

  it('editing a read-only CSV: Save explains why it cannot, Save As writes a copy', async () => {
    const { p, path } = await open('readonly.csv', 'id,name\n1,Ann\n', 0o444);
    const page = (await p.fetchPage(0, 10))!;
    await p.send({ type: 'editCell', rowid: page.rowids[0], columnIndex: 1, value: 'Zoe' });
    await p.send({ type: 'save' });
    expect(errors.join('\n')).toMatch(/read-only/i);
    expect(readFileSync(path, 'utf8')).toBe('id,name\n1,Ann\n');

    const copy = join(tmp, 'copy.csv');
    vi.spyOn(vscode.window as any, 'showQuickPick').mockImplementation(async (items: any) => (items.some((i: any) => i.codec) ? items[0] : { label: 'csv', detail: 'csv' }));
    vi.spyOn(vscode.window as any, 'showSaveDialog').mockResolvedValue(vscode.Uri.file(copy));
    await p.send({ type: 'saveAs' });
    expect(readFileSync(copy, 'utf8')).toBe('id,name\n1,Zoe\n');
  });

  it('a CSV that cannot be read at all says so (not "reserved column")', async () => {
    const { p } = await open('secret.csv', 'id\n1\n', 0o000);
    const message = p.last('error')?.message ?? '';
    expect(message).toMatch(/permission|EACCES|cannot be read|not allowed/i);
    expect(message).not.toMatch(/reserved/i);
  });

  it('no private copies are left behind', async () => {
    // Other test files make copies of their own files at the same time: look
    // only for copies of this one, recognized by its unique content
    const token = `copy-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const ours = () => readdirSync(tmpdir()).filter(f => f.startsWith('duckcsv-src-')).filter(dir => {
      try { return readFileSync(join(tmpdir(), dir, 'source.csv'), 'utf8').includes(token); } catch { return false; }
    });
    const { p } = await open('readonly.csv', `id\n${token}\n`, 0o444);
    expect((await p.fetchPage(0, 10))!.rows).toEqual([[token]]);
    p.dispose();
    await flush(engine);
    expect(ours()).toEqual([]);
  });
});
