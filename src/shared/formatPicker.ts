/**
 * Format picker — shows a QuickPick to choose export format (CSV or Parquet).
 * Used by Save As and Export in all panels.
 */

import * as vscode from 'vscode';
import { homedir } from 'os';
import { join } from 'path';

export type ExportFormat = 'csv' | 'parquet' | 'json';

interface FormatPickerOptions {
  defaultName: string;
  defaultExtension?: string;
  /** The compression of the Parquet file saved from, offered first (otherwise ZSTD). */
  compression?: string;
  /** Saving from a JSON file: offer the file itself first (its extension, as .ndjson), the table after. */
  jsonExtension?: string;
}

/** Where to save, in which format, and for a Parquet file its compression. */
export interface SaveTarget {
  uri: vscode.Uri;
  format: ExportFormat;
  compression?: string;
}

/**
 * The Parquet codecs DuckDB writes. Measured on the user's files (a 1M-row
 * CSV / a nested Parquet file): ZSTD 59 / 20 MB, Snappy 99 / 119, GZIP 61 /
 * 70 (10 s), LZ4 102 / 90, Brotli 50 / 15 (1–2 minutes), none 156 / 437.
 */
const COMPRESSIONS: (vscode.QuickPickItem & { codec: string })[] = [
  { codec: 'ZSTD', label: 'ZSTD', description: 'Small files, quick to write' },
  { codec: 'SNAPPY', label: 'Snappy', description: 'Larger files; read by every tool, even old ones' },
  { codec: 'GZIP', label: 'GZIP', description: 'Read by every tool; slower to write' },
  { codec: 'LZ4_RAW', label: 'LZ4', description: 'Larger files, quick to write' },
  { codec: 'BROTLI', label: 'Brotli', description: 'Smallest files; very slow to write (minutes for large tables)' },
  { codec: 'UNCOMPRESSED', label: 'None', description: 'Largest files' },
];

/** The compression to write a Parquet file with: the file's own (or ZSTD) first. Undefined: cancelled. */
async function pickCompression(current?: string): Promise<string | undefined> {
  const own = COMPRESSIONS.find(c => c.codec === current?.toUpperCase() || (current?.toUpperCase() === 'LZ4' && c.codec === 'LZ4_RAW'));
  const items = own
    ? [{ ...own, description: `As the file — ${own.description}` }, ...COMPRESSIONS.filter(c => c !== own)]
    : COMPRESSIONS;
  const picked = await vscode.window.showQuickPick(items, { placeHolder: 'Choose the Parquet compression', title: 'Parquet Compression' });
  return picked?.codec;
}

const FORMAT_ITEMS: vscode.QuickPickItem[] = [
  { label: '$(file) CSV', description: 'Comma-separated values (.csv)', detail: 'csv' },
  { label: '$(database) Parquet', description: 'Columnar format, compressed (.parquet)', detail: 'parquet' },
];

/**
 * Show a format picker (for Parquet, then its compression), then a save
 * dialog. Returns where to save, or undefined if cancelled.
 */
export async function pickFormatAndSave(options: FormatPickerOptions): Promise<SaveTarget | undefined> {
  const items = options.jsonExtension
    ? [
      { label: '$(json) JSON', description: `The whole file, with its changes (.${options.jsonExtension})`, detail: 'json' },
      ...FORMAT_ITEMS.map(item => ({ ...item, description: `The table shown — ${item.description}` })),
    ]
    : FORMAT_ITEMS;
  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: 'Choose export format',
    title: 'Export Format',
  });
  if (!picked) { return undefined; }

  const format = picked.detail as ExportFormat;
  const compression = format === 'parquet' ? await pickCompression(options.compression) : undefined;
  if (format === 'parquet' && !compression) { return undefined; }
  const ext = format === 'json' ? options.jsonExtension! : format === 'parquet' ? 'parquet' : (options.defaultExtension || 'csv');
  const baseName = options.defaultName.replace(/\.[^.]+$/, '') + '.' + ext;

  // Ensure we have an absolute path for the default URI
  const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || homedir();
  const defaultPath = baseName.includes('/') || baseName.includes('\\')
    ? baseName
    : join(workspaceFolder, baseName);

  const filters: { [name: string]: string[] } = format === 'json'
    ? { 'JSON Files': ['json', 'ndjson', 'jsonl'], 'All Files': ['*'] }
    : format === 'parquet'
      ? { 'Parquet Files': ['parquet'], 'All Files': ['*'] }
      : { 'CSV Files': ['csv', 'tsv'], 'All Files': ['*'] };

  const uri = await vscode.window.showSaveDialog({
    defaultUri: vscode.Uri.file(defaultPath),
    filters,
    title: `Save as ${format.toUpperCase()}`,
  });
  return uri ? { uri, format, compression } : undefined;
}
