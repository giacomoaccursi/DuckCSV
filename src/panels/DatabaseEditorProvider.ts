/**
 * DuckCSV is the editor of DuckDB database files: opened from the Explorer, a
 * database shows its tables in a workspace (read-only: switch, query and
 * join them, export), in the editor's tab.
 */

import * as vscode from 'vscode';
import { CsvWorkspacePanel } from './CsvWorkspacePanel';
import { Services } from '../services/Services';

/** See package.json, customEditors. */
export const DATABASE_EDITOR = 'duckcsv.database';
export const EXCEL_EDITOR = 'duckcsv.excel';

export class DatabaseEditorProvider implements vscode.CustomReadonlyEditorProvider {
  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly services: Services
  ) {}

  openCustomDocument(uri: vscode.Uri): vscode.CustomDocument {
    return { uri, dispose: () => { /* the panel closes the database with its tab */ } };
  }

  resolveCustomEditor(document: vscode.CustomDocument, panel: vscode.WebviewPanel): void {
    CsvWorkspacePanel.showInEditor(panel, this.extensionUri, this.services, document.uri);
  }
}

export function registerDatabaseEditor(context: vscode.ExtensionContext, services: Services): void {
  for (const viewType of [DATABASE_EDITOR, EXCEL_EDITOR]) {
    context.subscriptions.push(vscode.window.registerCustomEditorProvider(
      viewType,
      new DatabaseEditorProvider(context.extensionUri, services),
      { webviewOptions: { retainContextWhenHidden: true }, supportsMultipleEditorsPerDocument: false }
    ));
  }
}
