/**
 * DuckCSV Extension — Entry Point
 *
 * Bootstraps services and registers commands.
 * DuckDB is initialized lazily on first CSV open.
 */

import * as vscode from 'vscode';
import { DuckDbEngine } from './services/DuckDbEngine';
import { QueryHistoryService } from './services/QueryHistoryService';
import { Services } from './services/Services';
import { registerPreviewCommands } from './commands/previewCommand';

export function activate(context: vscode.ExtensionContext): void {
  const engine = new DuckDbEngine();
  const queryHistory = new QueryHistoryService(context.globalState);

  const services: Services = { engine, queryHistory };

  context.subscriptions.push(engine);

  registerPreviewCommands(context, services);
}

export function deactivate(): void {
  // Subscriptions are disposed automatically by VS Code
}
