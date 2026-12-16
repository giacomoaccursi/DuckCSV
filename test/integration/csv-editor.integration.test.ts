/**
 * Integration tests: DuckCSV as an editor of CSV and TSV files — offered by
 * VS Code ("Reopen Editor With…"), opened by "Open Preview", and, once, an
 * offer to open CSV files in it from then on.
 *
 * Real editor provider (fake webview) + real DuckDB.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { configuration } from '../__mocks__/vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { Services } from '../../src/services/Services';
import { CSV_EDITOR, ParquetEditorProvider } from '../../src/panels/ParquetEditorProvider';
import { registerPreviewCommands } from '../../src/commands/previewCommand';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
const extUri = vscode.Uri.file('/fake-extension');
const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => {} }) } as any;

describe('DuckCSV as the editor of CSV files', () => {
  let engine: DuckDbEngine;
  let services: Services;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let path: string;

  beforeEach(() => {
    engine = createRealEngine();
    services = { engine, queryHistory: new QueryHistoryService(fakeMemento()) };
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-csv-editor-'));
    path = join(tmp, 'data.csv');
    writeFileSync(path, 'id,name\n1,Ann\n');
    configuration.clear();
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    configuration.clear();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  it('VS Code offers it for CSV and TSV files, without making it their default', () => {
    const { contributes } = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf8'));
    const editor = contributes.customEditors.find((e: any) => e.viewType === CSV_EDITOR);
    expect(editor).toMatchObject({ priority: 'option', selector: [{ filenamePattern: '*.csv' }, { filenamePattern: '*.tsv' }] });
  });

  it('its tab is the grid: edited and saved', async () => {
    const provider = new ParquetEditorProvider(extUri, services);
    const panel = new FakeWebviewPanel(CSV_EDITOR, 'data.csv');
    provider.resolveCustomEditor(await provider.openCustomDocument(vscode.Uri.file(path) as any), panel as any);
    await panel.send({ type: 'ready' });
    expect(panel.last('dataPage').data.rows).toEqual([['1', 'Ann']]);
    await panel.send({ type: 'editCell', rowid: 0, columnIndex: 1, value: 'Ada' });
    await panel.send({ type: 'save' });
    expect(readFileSync(path, 'utf8')).toBe('id,name\n1,Ada\n');
    panel.dispose();
  });

  it('"Open Preview" opens it; the first time, an offer to open CSV files in it from then on', async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    vi.spyOn(vscode.commands as any, 'registerCommand').mockImplementation((...args: unknown[]) => {
      handlers.set(args[0] as string, args[1] as (...a: unknown[]) => unknown);
      return { dispose: () => {} };
    });
    const executed = vi.spyOn(vscode.commands as any, 'executeCommand').mockResolvedValue(undefined);
    const offer = vi.spyOn(vscode.window as any, 'showInformationMessage').mockResolvedValue('Always Open in DuckCSV');
    const globalState = fakeMemento();
    registerPreviewCommands({ subscriptions: [], extensionUri: extUri, globalState } as any, services);
    const uri = vscode.Uri.file(path);
    await handlers.get('duckcsv.preview')!(uri);
    expect(executed).toHaveBeenCalledWith('vscode.openWith', uri, CSV_EDITOR, vscode.ViewColumn.Active);
    expect(offer).toHaveBeenCalledTimes(1);
    expect(configuration.get('workbench.editorAssociations')).toEqual({ '*.csv': CSV_EDITOR, '*.tsv': CSV_EDITOR });
    // Asked once only
    await handlers.get('duckcsv.preview')!(vscode.Uri.file(join(tmp, 'other.tsv')));
    expect(offer).toHaveBeenCalledTimes(1);
    expect(created).toHaveLength(0);
  });

  it('not asked when CSV files already open in an editor of the user\'s choice', async () => {
    configuration.set('workbench.editorAssociations', { '*.csv': 'default' });
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    vi.spyOn(vscode.commands as any, 'registerCommand').mockImplementation((...args: unknown[]) => {
      handlers.set(args[0] as string, args[1] as (...a: unknown[]) => unknown);
      return { dispose: () => {} };
    });
    vi.spyOn(vscode.commands as any, 'executeCommand').mockResolvedValue(undefined);
    const offer = vi.spyOn(vscode.window as any, 'showInformationMessage');
    registerPreviewCommands({ subscriptions: [], extensionUri: extUri, globalState: fakeMemento() } as any, services);
    await handlers.get('duckcsv.preview')!(vscode.Uri.file(path));
    expect(offer).not.toHaveBeenCalled();
  });
});
