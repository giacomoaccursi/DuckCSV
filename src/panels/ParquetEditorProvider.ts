/**
 * DuckCSV is the editor of Parquet files: opened from the Explorer (or
 * restored with the window), a Parquet file shows its grid. VS Code showed
 * its "binary file" placeholder, and the preview had to be opened from a
 * button. The grid is the preview's (editing, Save, queries), in the
 * editor's tab; "Reopen Editor With…" still offers the others.
 */

import * as vscode from 'vscode';
import { CsvPreviewPanel, PARQUET_EDITOR } from './CsvPreviewPanel';
import { Services } from '../services/Services';

export { PARQUET_EDITOR };

export class ParquetEditorProvider implements vscode.CustomReadonlyEditorProvider {
  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly services: Services
  ) {}

  /** The file only: its panel loads (and owns) the table. */
  openCustomDocument(uri: vscode.Uri): vscode.CustomDocument {
    return { uri, dispose: () => { /* the panel drops its table when it closes */ } };
  }

  resolveCustomEditor(document: vscode.CustomDocument, panel: vscode.WebviewPanel): void {
    CsvPreviewPanel.showInEditor(panel, this.extensionUri, this.services, document.uri);
  }
}

/** Register DuckCSV as the editor of *.parquet files (see package.json, customEditors). */
export function registerParquetEditor(context: vscode.ExtensionContext, services: Services): void {
  context.subscriptions.push(vscode.window.registerCustomEditorProvider(
    PARQUET_EDITOR,
    new ParquetEditorProvider(context.extensionUri, services),
    {
      // Hidden, the tab keeps its grid (scroll position, selection, query), like the preview
      webviewOptions: { retainContextWhenHidden: true },
      // One grid per file: two would each hold the table, and Save one the other's changes away
      supportsMultipleEditorsPerDocument: false,
    }
  ));
}
