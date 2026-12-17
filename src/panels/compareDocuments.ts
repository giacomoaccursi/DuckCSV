/**
 * A file's changes not saved yet, in VS Code's own diff editor: the file on
 * disk next to what Save would write. Both are read-only documents of their
 * own scheme, their texts held while they are open.
 */

import * as vscode from 'vscode';
import { readFile } from 'fs/promises';
import { basename } from 'path';
import { TextEncoding, decoderFor } from '../shared/textEncoding';

export const COMPARE_SCHEME = 'duckcsv-compare';

/**
 * Files up to this size are compared as text in VS Code's diff editor (its
 * own limit is 50 MB, and 5 s to find the changes).
 */
export const TEXT_COMPARE_LIMIT = 30 * 1024 * 1024;

/** The texts of the documents compared, by URI. */
const texts = new Map<string, string>();
/** Each file's number in its documents' URIs: compared again, its diff tab is the same. */
const numbers = new Map<string, number>();
const changed = new vscode.EventEmitter<vscode.Uri>();

class CompareDocuments implements vscode.TextDocumentContentProvider {
  readonly onDidChange = changed.event;

  provideTextDocumentContent(uri: vscode.Uri): string {
    return texts.get(uri.toString()) ?? '';
  }
}

/** Serve the compared texts (at activation). */
export function registerCompareDocuments(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(COMPARE_SCHEME, new CompareDocuments()),
    // Closed: its text let go
    vscode.workspace.onDidCloseTextDocument(document => {
      if (document.uri.scheme === COMPARE_SCHEME) { texts.delete(document.uri.toString()); }
    }),
  );
}

/** A text file's text, as its encoding reads it (a byte order mark left out: no change of the diff is about it). */
export async function readText(path: string, encoding: TextEncoding | undefined): Promise<string> {
  const bytes = await readFile(path);
  const text = !encoding || encoding === 'utf-8' ? bytes.toString('utf8') : decoderFor(encoding)(bytes, true);
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Open VS Code's diff of `saved` (the file at `filePath` as it is on disk)
 * and `now` (what Save would write to it). The documents end in the file's
 * name, so they are read as what it is (CSV, JSON…); the same file compared
 * again shows its new texts in the same tab.
 */
export async function compareTexts(filePath: string, saved: string, now: string): Promise<{ left: vscode.Uri; right: vscode.Uri }> {
  const fileName = basename(filePath);
  let number = numbers.get(filePath);
  if (number === undefined) {
    number = numbers.size + 1;
    numbers.set(filePath, number);
  }
  const left = vscode.Uri.from({ scheme: COMPARE_SCHEME, path: `/${number}/on disk/${fileName}` });
  const right = vscode.Uri.from({ scheme: COMPARE_SCHEME, path: `/${number}/not saved/${fileName}` });
  for (const [uri, text] of [[left, saved], [right, now]] as const) {
    const key = uri.toString();
    const shown = texts.has(key);
    texts.set(key, text);
    if (shown) { changed.fire(uri); }
  }
  await vscode.commands.executeCommand('vscode.diff', left, right, `${fileName}: on disk ↔ not saved`, { preview: false });
  return { left, right };
}

/** For tests: the text of a compared document. */
export function comparedText(uri: vscode.Uri): string | undefined {
  return texts.get(uri.toString());
}
