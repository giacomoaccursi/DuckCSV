/**
 * The files DuckCSV opens as one table, by extension (databases: see
 * services/databaseSource).
 */

import { extname } from 'path';

export type FileFormat = 'csv' | 'parquet' | 'json';

/** An array of objects, or an object per line. */
const JSON_EXTENSIONS = ['json', 'ndjson', 'jsonl'];

export const TABLE_EXTENSIONS = ['csv', 'tsv', 'parquet', ...JSON_EXTENSIONS];

/** How a file is read: anything not known is read as CSV. */
export function fileFormat(path: string): FileFormat {
  const extension = extname(path).slice(1).toLowerCase();
  if (extension === 'parquet') { return 'parquet'; }
  return JSON_EXTENSIONS.includes(extension) ? 'json' : 'csv';
}

/** Files shown but never written: a copy is saved in another format. */
export function isReadOnlyFormat(path: string): boolean {
  return fileFormat(path) === 'json';
}
