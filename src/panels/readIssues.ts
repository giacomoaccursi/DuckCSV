/**
 * Tell the user about parts of a file that could not be read exactly (rows
 * skipped, unreliable quotes) and offer to open the file at the first
 * problem, so it can be fixed by hand (the preview then reloads it).
 */

import * as vscode from 'vscode';
import { basename } from 'path';
import { TableMeta } from '../services/TableManager';
import { rejectedRowsWarning } from '../shared/rejectedRows';

const SHOW_LINE = 'Show Line';

/** First line of the file to look at: the quoting problem, else the first unreadable row. */
export function firstProblemLine(meta: TableMeta): number | undefined {
  return meta.quoteIssueLine ?? meta.rejectedSamples?.[0]?.line;
}

/** Non-blocking warning (returns at once); "Show Line" opens the file at the problem. */
export function showReadIssues(uri: vscode.Uri, meta: TableMeta): void {
  const warning = rejectedRowsWarning(basename(uri.fsPath), meta);
  if (!warning) { return; }
  const line = firstProblemLine(meta);
  const actions = line ? [SHOW_LINE] : [];
  void Promise.resolve(vscode.window.showWarningMessage(warning, ...actions))
    .then(choice => (choice === SHOW_LINE && line ? openAtLine(uri, line) : undefined))
    .catch(() => { /* the editor could not be opened: nothing else to do */ });
}

async function openAtLine(uri: vscode.Uri, line: number): Promise<void> {
  const document = await vscode.workspace.openTextDocument(uri);
  const position = new vscode.Range(line - 1, 0, line - 1, 0);
  await vscode.window.showTextDocument(document, { selection: position, preview: false });
}
