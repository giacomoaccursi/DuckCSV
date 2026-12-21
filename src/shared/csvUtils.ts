/**
 * Shared CSV utility functions.
 */

/** How a file writes quoted fields: its quote character, and the one escaping a quote inside (the quote itself, doubled, or a backslash). */
export interface CsvQuoting { quote?: string; escape?: string }

/**
 * A CSV field: quoted when it must be, or always (`force`). Inside quotes a
 * quote is doubled, or with an escape character other than the quote (a
 * backslash) it is written after it, and so is the escape character itself
 * — as DuckDB's COPY writes it.
 */
export function quoteCsvField(value: string, delimiter: string, force = false, quoting: CsvQuoting = {}): string {
  const quote = quoting.quote || '"';
  const escape = quoting.escape || quote;
  if (force || value.includes(delimiter) || value.includes(quote) || value.includes('\n') || value.includes('\r')) {
    const body = escape === quote
      ? value.split(quote).join(quote + quote)
      : value.split(escape).join(escape + escape).split(quote).join(escape + quote);
    return quote + body + quote;
  }
  return value;
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** How a column's fields are quoted though they needn't be: its values ('values'), its empty fields too ('all'). */
export type QuotedColumn = 'values' | 'all' | undefined;

/**
 * Which fields of a CSV file are written between quotes though they needn't
 * be, from the start of its text (`text`, whole records only): the header's
 * names (all of them), and each column whose every value is (its empty
 * fields too, or not). Undefined when none are. Writers quote so
 * consistently — every field, or the text columns — so the first records
 * tell for the file.
 */
export function quotedFields(
  text: string, delimiter: string, quote: string, columns: number, header: boolean, skipRows = 0, comment = ''
): { header: boolean; columns: QuotedColumn[] } | undefined {
  if (!quote || columns === 0) { return undefined; }
  let at = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const lineEnd = () => { const n = text.indexOf('\n', at); return n < 0 ? text.length : n + 1; };
  for (let i = 0; i < skipRows; i++) { at = lineEnd(); }
  // Each whole record's fields: [quoted, empty, needed] each
  const records: { quoted: boolean; empty: boolean; needed: boolean }[][] = [];
  while (at < text.length) {
    if (comment && text.startsWith(comment, at)) { at = lineEnd(); continue; }
    const fields: { quoted: boolean; empty: boolean; needed: boolean }[] = [];
    let complete = false;
    for (;;) {
      if (text.startsWith(quote, at)) {
        // A quoted field: to its closing quote (two quotes are one in it)
        let i = at + quote.length;
        let value = '';
        let closed = false;
        while (i < text.length) {
          if (text.startsWith(quote, i)) {
            if (text.startsWith(quote, i + quote.length)) { value += quote; i += 2 * quote.length; continue; }
            closed = true;
            i += quote.length;
            break;
          }
          value += text[i++];
        }
        if (!closed) { break; }
        const needed = value.includes(delimiter) || value.includes(quote) || value.includes('\n') || value.includes('\r');
        fields.push({ quoted: true, empty: value === '', needed });
        at = i;
      } else {
        let i = at;
        while (i < text.length && !text.startsWith(delimiter, i) && text[i] !== '\n' && text[i] !== '\r') { i++; }
        fields.push({ quoted: false, empty: i === at, needed: false });
        at = i;
      }
      if (text.startsWith(delimiter, at)) { at += delimiter.length; continue; }
      if (text[at] === '\r' || text[at] === '\n') {
        at += text.startsWith('\r\n', at) ? 2 : 1;
        complete = true;
      }
      break;
    }
    // The sample's last record may be cut: only whole ones
    if (!complete) { break; }
    if (fields.length === columns) { records.push(fields); }
  }
  if (records.length === 0) { return undefined; }
  const rows = header ? records.slice(1) : records;
  const headerQuoted = header && records[0].every(f => f.quoted);
  const result: QuotedColumn[] = [];
  for (let c = 0; c < columns; c++) {
    const values = rows.map(r => r[c]).filter(f => !f.empty);
    const empties = rows.map(r => r[c]).filter(f => f.empty);
    // Quoted where it needn't be: its every value (one at least without need)
    if (values.length === 0 || !values.every(f => f.quoted) || values.every(f => f.needed)) {
      result.push(rows.length > 0 && empties.length === rows.length && empties.every(f => f.quoted) ? 'all' : undefined);
      continue;
    }
    result.push(empties.length > 0 && empties.every(f => f.quoted) ? 'all' : 'values');
  }
  if (!headerQuoted && result.every(q => q === undefined)) { return undefined; }
  return { header: headerQuoted, columns: result };
}
