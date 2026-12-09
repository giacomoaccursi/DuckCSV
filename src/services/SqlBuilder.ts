/**
 * SqlBuilder — utility class for SQL construction.
 * Extracted from TableManager to separate SQL building from business logic.
 */

import { SortState, ColumnFilters } from '../types';

const INTEGER_TEXT = '0123456789-';
/**
 * Every (lower-case) character CAST(<type> AS VARCHAR) can produce, for the
 * types whose text format is fixed, e.g. "-9223372036854775808",
 * "1.5e+300" / "-inf" / "nan", "infinity" / "0044-03-15 (BC)", "true".
 * Types not listed (text, TIMESTAMPTZ, INTERVAL, lists, ...) are always searched.
 */
const TEXT_CHARS: Record<string, string> = {
  TINYINT: INTEGER_TEXT, SMALLINT: INTEGER_TEXT, INTEGER: INTEGER_TEXT, BIGINT: INTEGER_TEXT, HUGEINT: INTEGER_TEXT,
  UTINYINT: INTEGER_TEXT, USMALLINT: INTEGER_TEXT, UINTEGER: INTEGER_TEXT, UBIGINT: INTEGER_TEXT, UHUGEINT: INTEGER_TEXT,
  FLOAT: '0123456789-+.einfa', DOUBLE: '0123456789-+.einfa',
  DATE: '0123456789- ()bcinfty',
  TIMESTAMP: '0123456789-:. ()bcinfty',
  TIME: '0123456789:.',
  BOOLEAN: 'truefals',
};

function textCharsOf(type: string): string | undefined {
  return /^DECIMAL\(\d+,\d+\)$/.test(type) ? '0123456789-.' : TEXT_CHARS[type];
}

/**
 * The text of column `index` as shown, for a query (`prefix`: the table's
 * alias and a dot, or ''). By default CAST(column AS VARCHAR).
 */
export type TextOf = (index: number, prefix: string) => string;

/** Single ids SqlBuilder.idsIn writes as an IN list; more are a list unnested. */
export const IN_LIST_MAX = 1000;
/** Ranges of ids SqlBuilder.idsIn writes at most (the longest): the others' ids join the list. */
export const RANGES_MAX = 64;

export class SqlBuilder {
  /** Quote a SQL identifier (double-quote escaping). */
  static quote(name: string): string {
    return `"${name.replace(/"/g, '""')}"`;
  }

  /**
   * Build a select list that returns every column as text formatted by DuckDB.
   * Use this wherever cell values are read for display or export: it avoids
   * lossy JS conversions (BIGINT > 2^53, DECIMAL scale, DATE/TIMESTAMP).
   */
  static selectAsText(headers: string[], qualifier?: string, limit?: number, textOf?: TextOf): string {
    const prefix = qualifier ? `${qualifier}.` : '';
    // With a limit (pages for the grid): at most limit + 1 characters, the extra one meaning "there is more"
    const text = (h: string, i: number) => (textOf ? textOf(i, prefix) : `CAST(${prefix}${SqlBuilder.quote(h)} AS VARCHAR)`);
    return headers
      .map((h, i) => `${limit ? `left(${text(h, i)}, ${limit + 1})` : text(h, i)} AS ${SqlBuilder.quote(h)}`)
      .join(', ');
  }

  /**
   * Case-insensitive "contains" on the displayed text of a column. No
   * wildcards (% _ \ are plain characters); about 3x faster than ILIKE with
   * the same results (lower() folds non-ASCII letters too).
   */
  static containsText(column: string, term: string): string {
    return SqlBuilder.textContains(`CAST(${column} AS VARCHAR)`, term);
  }

  /** containsText on an expression that is already text. */
  static textContains(text: string, term: string): string {
    return `contains(lower(${text}), lower('${term.replace(/'/g, "''")}'))`;
  }

  /**
   * Whether the text of a column of this type can contain `term` (see
   * containsText). False only when the term has an ASCII character the type's
   * text never has: lower() maps ASCII to ASCII, so it can't match. Other
   * characters prove nothing (lower() may map them to ASCII, e.g. K → k).
   */
  static canContain(type: string | undefined, term: string): boolean {
    const chars = type === undefined ? undefined : textCharsOf(type);
    if (!chars) { return true; }
    for (const ch of term) {
      if (ch.charCodeAt(0) < 0x80 && !chars.includes(ch.toLowerCase())) { return false; }
    }
    return true;
  }

  /**
   * Build a WHERE clause from column filters and a search term. `types` are
   * the columns' current types (needed whenever there is a filter or a
   * search): filter values are converted to them, and the search skips
   * columns that can't contain the term (converting every value to text is
   * most of the search's cost). `qualifier`: the table's alias in the query.
   */
  static buildWhere(
    filters: ColumnFilters, searchTerm: string, headers: string[], types?: (string | undefined)[], qualifier?: string, textOf?: TextOf
  ): string {
    const clauses: string[] = [];
    const prefix = qualifier ? `${qualifier}.` : '';
    const column = (h: string) => `${prefix}${SqlBuilder.quote(h)}`;
    // The text shown (a CSV's own text where it is kept, see TableManager.keepOriginalText)
    const text = (h: string) => (textOf ? textOf(headers.indexOf(h), prefix) : `CAST(${column(h)} AS VARCHAR)`);

    for (const [colIdx, values] of Object.entries(filters)) {
      if (values.length === 0) { continue; }
      const index = parseInt(colIdx, 10);
      const colName = column(headers[index]);
      const type = types?.[index];
      const literals = values.map(v => `'${v.replace(/'/g, "''")}'`);
      // Values are the text shown (getUniqueValues). A value that no longer
      // fits the column's type ('x' after it went back to numbers) must match
      // nothing, not fail every query: TRY_CAST makes it NULL. Text columns and
      // unknown types compare as text.
      clauses.push(type && type !== 'VARCHAR'
        ? `${colName} IN (${literals.map(l => `TRY_CAST(${l} AS ${type})`).join(', ')})`
        : `${text(headers[index])} IN (${literals.join(', ')})`);
    }

    if (searchTerm) {
      const searchClauses = SqlBuilder.searchedColumns(headers, types, searchTerm)
        .map(h => SqlBuilder.textContains(text(h), searchTerm));
      clauses.push(searchClauses.length > 0 ? `(${searchClauses.join(' OR ')})` : 'false');
    }

    return clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  }

  /**
   * The search of buildWhere (no filters), as a CASE that stops at the first
   * column containing the term, also where DuckDB computes a whole
   * expression (a CASE branch) rather than filtering: there an OR converts
   * every column of every row to text.
   */
  static searchMatch(searchTerm: string, headers: string[], types?: (string | undefined)[], qualifier?: string, textOf?: TextOf): string {
    const prefix = qualifier ? `${qualifier}.` : '';
    const text = (h: string) => (textOf ? textOf(headers.indexOf(h), prefix) : `CAST(${prefix}${SqlBuilder.quote(h)} AS VARCHAR)`);
    const columns = SqlBuilder.searchedColumns(headers, types, searchTerm);
    if (columns.length === 0) { return 'false'; }
    return `CASE ${columns.map(h => `WHEN ${SqlBuilder.textContains(text(h), searchTerm)} THEN true`).join(' ')} ELSE false END`;
  }

  /**
   * SQL condition: `column` is one of `ids` (integers). Runs of consecutive
   * ids — a selection is mostly blocks — are ranges: an IN list of 500,000
   * ids took seconds for DuckDB to read (deleting a selection took 10 s).
   */
  static idsIn(column: string, ids: number[]): string {
    const sorted = [...new Set(ids.filter(Number.isFinite))].sort((a, b) => a - b);
    if (sorted.length === 0) { return 'false'; }
    let ranges: [number, number][] = [];
    let singles: number[] = [];
    for (let i = 0; i < sorted.length;) {
      let j = i;
      while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) { j++; }
      if (j - i >= 2) {
        ranges.push([sorted[i], sorted[j]]);
      } else {
        singles.push(...sorted.slice(i, j + 1));
      }
      i = j + 1;
    }
    // Ids spread over the table (rows selected under a sort) make many short
    // runs: thousands of ranges OR'ed took DuckDB 30 s a query for 300,000
    // ids. The longest stay ranges; the others' ids join the single ones
    if (ranges.length > RANGES_MAX) {
      const kept = new Set([...ranges].sort((a, b) => (b[1] - b[0]) - (a[1] - a[0])).slice(0, RANGES_MAX));
      for (const range of ranges) {
        if (!kept.has(range)) { for (let id = range[0]; id <= range[1]; id++) { singles.push(id); } }
      }
      ranges = ranges.filter(range => kept.has(range));
      singles = singles.sort((a, b) => a - b);
    }
    // Many single ids: read as a list, not an IN list — DuckDB took 20 s for
    // an IN list of 40,000 ids (0.2 s as a list)
    const list = singles.length > IN_LIST_MAX
      ? `${column} IN (SELECT unnest([${singles.join(', ')}]::BIGINT[]))`
      : `${column} IN (${singles.join(', ')})`;
    const parts = ranges.map(([from, to]) => `${column} BETWEEN ${from} AND ${to}`);
    if (singles.length > 0) { parts.push(list); }
    return parts.length === 1 ? parts[0] : `(${parts.join(' OR ')})`;
  }

  /** The columns a search for `term` looks in (those whose text can contain it). */
  static searchedColumns(headers: string[], types: (string | undefined)[] | undefined, term: string): string[] {
    return headers.filter((_, i) => SqlBuilder.canContain(types?.[i], term));
  }

  /** Build an ORDER BY clause from sort state. */
  static buildOrderBy(sort: SortState, headers: string[]): string {
    if (sort.direction === 'none' || sort.columnIndex < 0 || sort.columnIndex >= headers.length) {
      return '';
    }
    const dir = sort.direction === 'asc' ? 'ASC' : 'DESC';
    return `ORDER BY ${SqlBuilder.quote(headers[sort.columnIndex])} ${dir} NULLS LAST`;
  }
}
