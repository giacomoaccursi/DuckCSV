/**
 * Integration tests: a file's extension is read the same way when it is
 * opened and when it is saved, whatever its case ("DATA.PARQUET" is a
 * Parquet file both times).
 *
 * Real CsvPreviewPanel (fake webview) + real DuckDB worker + real files.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';
import { sqlPath } from '../helpers/sqlPath';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const extUri = vscode.Uri.file('/fake-extension');
const PARQUET_MAGIC = 'PAR1';

describe('Extension case', () => {
  let engine: DuckDbEngine;
  let services: any;
  let created: FakeWebviewPanel[];
  let tmp: string;

  beforeEach(() => {
    engine = createRealEngine();
    services = { engine, queryHistory: new QueryHistoryService(fakeMemento()) };
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-ext-'));
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  async function open(path: string): Promise<FakeWebviewPanel> {
    CsvPreviewPanel.createOrShow(extUri, services, vscode.Uri.file(path) as any, 1 as any);
    const p = created[created.length - 1];
    await p.send({ type: 'ready' });
    expect(p.last('error')).toBeUndefined();
    return p;
  }

  it('saving a .PARQUET file writes Parquet, not CSV', async () => {
    const path = join(tmp, 'DATA.PARQUET');
    await engine.query(`COPY (SELECT * FROM (VALUES (1, 'Alice'), (2, 'Bob')) t(id, name)) TO '${sqlPath(path)}' (FORMAT PARQUET)`);
    const p = await open(path);
    const page = (await p.fetchPage(0, 10))!;
    await p.send({ type: 'editCell', rowid: page.rowids[0], columnIndex: 1, value: 'Zara' });
    await p.send({ type: 'save' });
    expect(p.last('saveFailed')).toBeUndefined();

    const bytes = readFileSync(path);
    expect(bytes.subarray(0, 4).toString('latin1')).toBe(PARQUET_MAGIC);
    const rows = await engine.query(`SELECT id, name FROM read_parquet('${sqlPath(path)}') ORDER BY id`);
    expect(rows.rows.map(r => r.map(String))).toEqual([['1', 'Zara'], ['2', 'Bob']]);
  });
});
