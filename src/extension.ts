/**
 * DuckCSV Extension — Entry Point
 *
 * Bootstraps services and registers commands.
 * DuckDB is initialized lazily on first CSV open.
 */

import * as vscode from 'vscode';
import { join } from 'path';
import { DuckDbEngine } from './services/DuckDbEngine';
import { QueryHistoryService } from './services/QueryHistoryService';
import { Services } from './services/Services';
import { registerPreviewCommands } from './commands/previewCommand';
import { registerParquetEditor } from './panels/ParquetEditorProvider';
import { registerDatabaseEditor } from './panels/DatabaseEditorProvider';
import { setLogSink } from './shared/log';
import { registerCompareDocuments } from './panels/compareDocuments';

export function activate(context: vscode.ExtensionContext): void {
  // Timings (View → Output → DuckCSV), see shared/log
  const output = vscode.window.createOutputChannel('DuckCSV');
  context.subscriptions.push(output, { dispose: () => setLogSink(undefined) });
  setLogSink(line => output.appendLine(line));
  // Native DuckDB where this platform's VSIX has it, DuckDB-WASM otherwise (or
  // when chosen). WASM's bundled extensions are served from the extension's
  // private storage: no downloads at runtime, nothing written to ~/.duckdb.
  const setting = vscode.workspace.getConfiguration('duckcsv').get<string>('engine', 'auto');
  const engine = new DuckDbEngine({
    kind: setting === 'wasm' ? 'wasm' : 'auto',
    cacheDir: join(context.globalStorageUri.fsPath, 'duckdb'),
  });
  const queryHistory = new QueryHistoryService(context.globalState);

  const services: Services = { engine, queryHistory };

  context.subscriptions.push(engine);

  // A file's changes not saved, compared with it (the Changes button)
  registerCompareDocuments(context);
  registerPreviewCommands(context, services);
  registerParquetEditor(context, services);
  registerDatabaseEditor(context, services);
}

export function deactivate(): void {
  // Subscriptions are disposed automatically by VS Code
}
