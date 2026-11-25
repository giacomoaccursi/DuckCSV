/**
 * User-facing messages about parts of a file DuckCSV could not read exactly:
 *  - rows that could not be read (not loaded: saving over the file removes them)
 *  - quoting that could not be read reliably (fields starting with a quote are
 *    shown literally: saving over the file rewrites them)
 */

import { TableMeta } from '../services/TableManager';

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const MAX_ERROR_LENGTH = 80;

function rowExamples(meta: TableMeta): string {
  const samples = meta.rejectedSamples ?? [];
  if (samples.length === 0) { return ''; }
  const parts = samples.map(s => {
    const error = s.error.length > MAX_ERROR_LENGTH ? `${s.error.slice(0, MAX_ERROR_LENGTH - 1)}…` : s.error;
    return `line ${s.line}: ${error}`;
  });
  const more = (meta.rejectedRows ?? 0) > samples.length ? '; …' : '';
  return ` (${parts.join('; ')}${more})`;
}

const quoteLine = (meta: TableMeta) => (meta.quoteIssueLine ? ` (probably an unterminated quote at line ${meta.quoteIssueLine})` : '');

/** Shown when a file with read problems is opened; undefined when there are none. */
export function rejectedRowsWarning(fileName: string, meta: TableMeta): string | undefined {
  const parts: string[] = [];
  const rows = meta.rejectedRows ?? 0;
  if (rows > 0) {
    parts.push(
      `${plural(rows, 'row')} of ${fileName} could not be read and ${rows === 1 ? 'is' : 'are'} not shown${rowExamples(meta)}. ` +
      `Saving over the file would remove ${rows === 1 ? 'it' : 'them'}.`
    );
  }
  const quoted = meta.quoteSuspectCells ?? 0;
  if (quoted > 0) {
    parts.push(
      `The quotes in ${fileName} could not be read reliably${quoteLine(meta)}: ` +
      `${plural(quoted, 'field')} ${quoted === 1 ? 'is' : 'are'} shown with ${quoted === 1 ? 'its' : 'their'} quote characters. ` +
      `Saving over the file would rewrite ${quoted === 1 ? 'it' : 'them'}.`
    );
  }
  return parts.length ? `DuckCSV: ${parts.join(' ')}` : undefined;
}

/** Confirmation asked before saving over the source file; undefined when not needed. */
export function rejectedRowsSavePrompt(fileName: string, meta: TableMeta): string | undefined {
  const parts: string[] = [];
  const rows = meta.rejectedRows ?? 0;
  if (rows > 0) { parts.push(`Saving will remove ${plural(rows, 'row')} of ${fileName} that could not be read${rowExamples(meta)}.`); }
  const quoted = meta.quoteSuspectCells ?? 0;
  if (quoted > 0) { parts.push(`Saving will rewrite ${plural(quoted, 'field')} of ${fileName} whose quotes could not be read reliably${quoteLine(meta)}.`); }
  return parts.length ? `${parts.join(' ')} Save anyway?` : undefined;
}
