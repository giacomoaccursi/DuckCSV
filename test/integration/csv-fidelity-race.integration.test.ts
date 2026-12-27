/**
 * Integration tests: the scan of a CSV file for what DuckDB's reading forgets
 * (see csvFidelity) ends in the background, maybe after the table was changed.
 * What it found is of the columns the file had when it loaded, not of those
 * the table has when it ends. Slowed here, to have it end after the change.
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

vi.mock('../../src/services/csvFidelity', async importOriginal => {
  const original = await importOriginal<typeof import('../../src/services/csvFidelity')>();
  return {
    ...original,
    scanCsvFidelity: async (...args: Parameters<typeof original.scanCsvFidelity>) => {
      await new Promise(resolve => setTimeout(resolve, 400));
      return original.scanCsvFidelity(...args);
    },
  };
});

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
const extUri = vscode.Uri.file('/fake-extension');

describe('The scan of a CSV file ends after the table changed', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-fidrace-'));
    vi.spyOn(vscode.window as any, 'showWarningMessage').mockImplementation(async () => undefined);
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  it('a column deleted at once: the quoting found stays with its own column', async () => {
    const path = join(tmp, 'cols.csv');
    writeFileSync(path, 'id,name,city\n1,Ann,Rome\n2,"Bob",Bari\n');
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
    const panel = created[created.length - 1];
    await panel.send({ type: 'ready' });
    // Before the scan has ended
    await panel.send({ type: 'columnAction', action: 'delete', columnIndex: 0 });
    await panel.send({ type: 'save' });
    expect(panel.last('error')).toBeUndefined();
    expect(readFileSync(path, 'utf8')).toBe('name,city\nAnn,Rome\n"Bob",Bari\n');
  });
});
