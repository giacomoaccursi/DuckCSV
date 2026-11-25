/**
 * User-facing messages about rows of a file that could not be read (they are
 * not loaded, so saving over the file would remove them).
 */

import { TableMeta } from '../services/TableManager';

const rows = (n: number) => `${n} row${n === 1 ? '' : 's'}`;
const MAX_ERROR_LENGTH = 80;

function examples(meta: TableMeta): string {
  const samples = meta.rejectedSamples ?? [];
  if (samples.length === 0) { return ''; }
  const parts = samples.map(s => {
    const error = s.error.length > MAX_ERROR_LENGTH ? `${s.error.slice(0, MAX_ERROR_LENGTH - 1)}…` : s.error;
    return `line ${s.line}: ${error}`;
  });
  const more = (meta.rejectedRows ?? 0) > samples.length ? '; …' : '';
  return ` (${parts.join('; ')}${more})`;
}

/** Shown when a file with unreadable rows is opened; undefined when there are none. */
export function rejectedRowsWarning(fileName: string, meta: TableMeta): string | undefined {
  const n = meta.rejectedRows ?? 0;
  if (n === 0) { return undefined; }
  return `DuckCSV: ${rows(n)} of ${fileName} could not be read and ${n === 1 ? 'is' : 'are'} not shown${examples(meta)}. ` +
    `Saving over the file would remove ${n === 1 ? 'it' : 'them'}.`;
}

/** Confirmation asked before saving over the source file. */
export function rejectedRowsSavePrompt(fileName: string, meta: TableMeta): string {
  const n = meta.rejectedRows ?? 0;
  return `Saving will remove ${rows(n)} of ${fileName} that could not be read${examples(meta)}. Save anyway?`;
}
