/**
 * Integration tests: CSV files not in UTF-8 — Windows-1252, as Excel and
 * older Windows programs write them in Western Europe, and UTF-16 — open
 * with their text right (they opened empty) and are saved in their own
 * encoding: only the bytes of what changed differ.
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
import { encodeCp1252, encoderFor } from '../../src/shared/textEncoding';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
const extUri = vscode.Uri.file('/fake-extension');
const TEXT = 'nome;città;nota\r\nNicolò;Forlì;costa 5 €\r\nAndré;Cantù;“citato” – sì\r\n';

describe('CSV files not in UTF-8', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-encoding-'));
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  async function open(name: string, bytes: Buffer): Promise<{ panel: FakeWebviewPanel; path: string }> {
    const path = join(tmp, name);
    writeFileSync(path, bytes);
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
    const panel = created[created.length - 1];
    await panel.send({ type: 'ready' });
    expect(panel.last('error')).toBeUndefined();
    return { panel, path };
  }

  it('Windows-1252: its text right; saved in Windows-1252, only the cell edited differs', async () => {
    const { panel, path } = await open('excel.csv', encodeCp1252(TEXT));
    const data = panel.last('dataPage').data;
    expect(data.headers).toEqual(['nome', 'città', 'nota']);
    expect(data.rows).toEqual([['Nicolò', 'Forlì', 'costa 5 €'], ['André', 'Cantù', '“citato” – sì']]);
    await panel.send({ type: 'fileInfo' });
    expect(panel.last('fileInfo').data.sections[0].rows).toContainEqual(['Encoding', 'Windows-1252 (ANSI)']);

    await panel.send({ type: 'editCell', rowid: 0, columnIndex: 1, value: 'Bolzano/Bozen à' });
    await panel.send({ type: 'save' });
    expect(panel.last('saved')).toBeDefined();
    expect(readFileSync(path)).toEqual(encodeCp1252(TEXT.replace('Forlì', 'Bolzano/Bozen à')));
  });

  it('UTF-16 with its byte order mark: read, and saved as it was', async () => {
    const bytes = encoderFor('utf-16le')(TEXT, true);
    const { panel, path } = await open('wide.csv', bytes);
    expect(panel.last('dataPage').data.rows[0]).toEqual(['Nicolò', 'Forlì', 'costa 5 €']);
    await panel.send({ type: 'editCell', rowid: 1, columnIndex: 0, value: 'Andrea' });
    await panel.send({ type: 'save' });
    expect(readFileSync(path)).toEqual(encoderFor('utf-16le')(TEXT.replace('André', 'Andrea'), true));
  });

  it("a character Windows-1252 can't hold: saved as UTF-8 (with its byte order mark) if the user wants", async () => {
    const { panel, path } = await open('excel.csv', encodeCp1252(TEXT));
    await panel.send({ type: 'editCell', rowid: 0, columnIndex: 2, value: 'freccia → 😀' });
    const ask = vi.spyOn(vscode.window as any, 'showWarningMessage').mockResolvedValueOnce(undefined);
    await panel.send({ type: 'save' });
    expect(ask.mock.calls[0][0]).toMatch(/written in Windows-1252, which can't hold "→", "😀"\. Save it as UTF-8 instead\?/);
    expect(panel.last('saveFailed')).toBeDefined();
    expect(readFileSync(path)).toEqual(encodeCp1252(TEXT));

    ask.mockResolvedValueOnce('Save as UTF-8');
    await panel.send({ type: 'save' });
    expect(readFileSync(path, 'utf8')).toBe('\ufeff' + TEXT.replace('costa 5 €', 'freccia → 😀'));
    // From now on a UTF-8 file
    await panel.send({ type: 'editCell', rowid: 1, columnIndex: 0, value: 'Ugo' });
    await panel.send({ type: 'save' });
    expect(readFileSync(path, 'utf8')).toBe('\ufeff' + TEXT.replace('costa 5 €', 'freccia → 😀').replace('André', 'Ugo'));
  });

  it('a UTF-8 file stays as it was', async () => {
    const { panel, path } = await open('plain.csv', Buffer.from(TEXT, 'utf8'));
    await panel.send({ type: 'fileInfo' });
    expect(panel.last('fileInfo').data.sections[0].rows).toContainEqual(['Encoding', 'UTF-8']);
    await panel.send({ type: 'editCell', rowid: 0, columnIndex: 0, value: 'Nico' });
    await panel.send({ type: 'save' });
    expect(readFileSync(path, 'utf8')).toBe(TEXT.replace('Nicolò', 'Nico'));
  });
});
