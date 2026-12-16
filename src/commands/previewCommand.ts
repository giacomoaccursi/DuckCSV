/**
 * Command handlers for CSV preview and workspace.
 */

import * as vscode from 'vscode';
import { extname, basename } from 'path';
import { CsvPreviewPanel } from '../panels/CsvPreviewPanel';
import { CsvWorkspacePanel } from '../panels/CsvWorkspacePanel';
import { CSV_EDITOR, PARQUET_EDITOR } from '../panels/ParquetEditorProvider';
import { DATABASE_EDITOR, EXCEL_EDITOR } from '../panels/DatabaseEditorProvider';
import { DATABASE_EXTENSIONS, EXCEL_EXTENSIONS } from '../services/databaseSource';
import { TABLE_EXTENSIONS } from '../shared/fileFormat';
import { Services } from '../services/Services';

const DATABASES = new Set(DATABASE_EXTENSIONS.map(e => `.${e}`));
const WORKBOOKS = new Set(EXCEL_EXTENSIONS.map(e => `.${e}`));
const SUPPORTED_EXTENSIONS = new Set([...TABLE_EXTENSIONS.map(e => `.${e}`), ...DATABASES, ...WORKBOOKS]);

/**
 * Register all commands.
 */
export function registerPreviewCommands(
  context: vscode.ExtensionContext,
  services: Services
): void {
  context.subscriptions.push(
    vscode.commands.registerCommand(
      'duckcsv.preview',
      (uri?: vscode.Uri) => openPreview(context, services, uri, vscode.ViewColumn.Active)
    ),
    vscode.commands.registerCommand(
      'duckcsv.workspace',
      (uri?: vscode.Uri) => openWorkspace(context, services, uri)
    )
  );
}

async function openPreview(
  context: vscode.ExtensionContext,
  services: Services,
  uri: vscode.Uri | undefined,
  viewColumn: vscode.ViewColumn
): Promise<void> {
  let resolvedUri = uri ?? vscode.window.activeTextEditor?.document.uri;

  if (!resolvedUri) {
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: false,
      filters: { 'Data Files': [...TABLE_EXTENSIONS, ...EXCEL_EXTENSIONS, ...DATABASE_EXTENSIONS] },
      title: 'Select a file to preview',
    });
    if (!picked || picked.length === 0) { return; }
    resolvedUri = picked[0];
  }

  const ext = extname(resolvedUri.fsPath).toLowerCase();
  if (!SUPPORTED_EXTENSIONS.has(ext)) {
    vscode.window.showWarningMessage(
      `File "${basename(resolvedUri.fsPath)}" is not a supported file (CSV, TSV, Parquet, JSON, Excel, DuckDB or SQLite database).`
    );
    return;
  }

  // A Parquet file in its editor (DuckCSV's): one tab per file, the one VS Code opens it in
  if (ext === '.parquet') {
    await vscode.commands.executeCommand('vscode.openWith', resolvedUri, PARQUET_EDITOR, viewColumn);
    return;
  }
  if (WORKBOOKS.has(ext)) {
    await vscode.commands.executeCommand('vscode.openWith', resolvedUri, EXCEL_EDITOR, viewColumn);
    return;
  }
  if (DATABASES.has(ext)) {
    await vscode.commands.executeCommand('vscode.openWith', resolvedUri, DATABASE_EDITOR, viewColumn);
    return;
  }
  // A CSV file in DuckCSV's editor of CSV files: a tab of its own, kept when the window opens again
  if (ext === '.csv' || ext === '.tsv') {
    await vscode.commands.executeCommand('vscode.openWith', resolvedUri, CSV_EDITOR, viewColumn);
    await offerCsvDefault(context);
    return;
  }
  CsvPreviewPanel.createOrShow(context.extensionUri, services, resolvedUri, viewColumn);
}

const ASKED_CSV_DEFAULT = 'duckcsv.askedCsvDefault';
const OPEN_IN_DUCKCSV = 'Always Open in DuckCSV';

/**
 * The first time a CSV file is opened in DuckCSV: offer to open CSV and TSV
 * files in it from then on (VS Code opens them as text); asked once.
 */
async function offerCsvDefault(context: vscode.ExtensionContext): Promise<void> {
  const state = context.globalState;
  if (!state || state.get<boolean>(ASKED_CSV_DEFAULT)) { return; }
  await state.update(ASKED_CSV_DEFAULT, true);
  const config = vscode.workspace.getConfiguration('workbench');
  const associations = config.get<Record<string, string>>('editorAssociations') ?? {};
  if (associations['*.csv']) { return; }
  const choice = await vscode.window.showInformationMessage(
    'Open CSV and TSV files in DuckCSV from now on? ("Reopen Editor With…" still opens them as text.)',
    OPEN_IN_DUCKCSV, 'Not Now'
  );
  if (choice !== OPEN_IN_DUCKCSV) { return; }
  await config.update('editorAssociations', { ...associations, '*.csv': CSV_EDITOR, '*.tsv': CSV_EDITOR }, vscode.ConfigurationTarget.Global);
}

async function openWorkspace(
  context: vscode.ExtensionContext,
  services: Services,
  uri?: vscode.Uri
): Promise<void> {
  let initialUri: vscode.Uri | undefined;
  if (uri) {
    const ext = extname(uri.fsPath).toLowerCase();
    if (SUPPORTED_EXTENSIONS.has(ext)) {
      initialUri = uri;
    }
  } else {
    const activeUri = vscode.window.activeTextEditor?.document.uri;
    if (activeUri) {
      const ext = extname(activeUri.fsPath).toLowerCase();
      if (SUPPORTED_EXTENSIONS.has(ext)) {
        initialUri = activeUri;
      }
    }
  }

  CsvWorkspacePanel.createOrShow(context.extensionUri, services, initialUri);
}
