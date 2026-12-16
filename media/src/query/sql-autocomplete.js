/**
 * SQL Autocomplete Engine — context-aware completions for the query bar.
 *
 * Analyzes the SQL text before the cursor to determine context, then returns
 * suggestions (tables, columns, keywords, functions) that match what is typed:
 * names starting with it first, then names with a part starting with it
 * (first_name for "name"), then names containing it.
 */

import { structFields } from './nested-queries.js';

// ─── SQL Knowledge ───────────────────────────────────────────────────────────

const KEYWORDS_TOP = ['SELECT', 'FROM', 'WITH', 'PIVOT', 'UNPIVOT', 'DESCRIBE', 'SUMMARIZE'];

const KEYWORDS_CLAUSES = [
  'FROM', 'WHERE', 'ORDER BY', 'GROUP BY', 'GROUP BY ALL', 'ORDER BY ALL', 'HAVING', 'QUALIFY', 'LIMIT', 'OFFSET',
  'JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'INNER JOIN', 'FULL JOIN', 'CROSS JOIN', 'ASOF JOIN', 'ON', 'USING',
  'AND', 'OR', 'NOT', 'IN', 'BETWEEN', 'LIKE', 'ILIKE', 'SIMILAR TO', 'GLOB',
  'IS NULL', 'IS NOT NULL', 'IS DISTINCT FROM', 'IS NOT DISTINCT FROM', 'AS', 'DISTINCT', 'DISTINCT ON', 'ALL',
  'ASC', 'DESC', 'NULLS FIRST', 'NULLS LAST', 'UNION', 'UNION ALL', 'UNION BY NAME', 'EXCEPT', 'INTERSECT',
  'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'EXCLUDE', 'REPLACE', 'RENAME', 'OVER', 'PARTITION BY', 'WINDOW',
  'NULL', 'TRUE', 'FALSE', 'INTERVAL', 'FILTER',
];

/** Functions most used on tabular data (DuckDB names). */
const FUNCTIONS = [
  // aggregates
  'count', 'count_star', 'sum', 'avg', 'min', 'max', 'median', 'mode', 'quantile_cont', 'quantile_disc',
  'stddev', 'variance', 'string_agg', 'list', 'array_agg', 'first', 'last', 'any_value', 'arg_max', 'arg_min',
  'bool_and', 'bool_or', 'count_if', 'approx_count_distinct', 'histogram',
  // text
  'lower', 'upper', 'length', 'trim', 'ltrim', 'rtrim', 'substring', 'left', 'right', 'replace', 'concat',
  'concat_ws', 'contains', 'starts_with', 'ends_with', 'position', 'split_part', 'string_split', 'lpad', 'rpad',
  'reverse', 'repeat', 'regexp_matches', 'regexp_replace', 'regexp_extract', 'strip_accents', 'levenshtein',
  'jaro_winkler_similarity', 'format', 'printf',
  // numbers
  'round', 'abs', 'floor', 'ceil', 'trunc', 'sqrt', 'power', 'ln', 'log10', 'greatest', 'least', 'random',
  // dates
  'now', 'current_date', 'current_timestamp', 'today', 'date_part', 'date_trunc', 'date_diff', 'date_add',
  'datediff', 'extract', 'strftime', 'strptime', 'try_strptime', 'make_date', 'epoch', 'to_timestamp',
  'year', 'month', 'day', 'hour', 'minute', 'week', 'dayofweek', 'quarter', 'last_day', 'age',
  // conversion and logic
  'cast', 'try_cast', 'coalesce', 'nullif', 'ifnull', 'if', 'typeof',
  // window
  'row_number', 'rank', 'dense_rank', 'percent_rank', 'ntile', 'lag', 'lead', 'first_value', 'last_value',
  // lists and structs
  'unnest', 'list_contains', 'list_distinct', 'len', 'struct_extract',
];

// ─── Context Detection ───────────────────────────────────────────────────────

/**
 * @typedef {'tables'|'columns_qualified'|'select'|'star'|'expression'|'keywords_top'|'all'|'none'} CompletionContext
 */

/**
 * Determine what kind of completions to show based on text before cursor.
 * @param {string} textBefore - SQL text before the current word
 * @returns {CompletionContext}
 */
function detectContext(textBefore) {
  // Strings and comments don't count ("WHERE name = 'a, b' AND …")
  const code = textBefore
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/--[^\n]*$/gm, '')
    .replace(/\/\*[\s\S]*?\*\//g, ' ');
  const trimmed = code.trimEnd();

  // After AS → user is defining an alias, don't suggest
  if (/\bAS$/i.test(trimmed)) { return 'none'; }

  // Empty or start of statement
  if (!trimmed || /;$/.test(trimmed)) { return 'keywords_top'; }

  // After FROM, JOIN variants → tables
  if (/\b(FROM|JOIN|INTO|UPDATE|TABLE|DESCRIBE|SUMMARIZE|PIVOT|UNPIVOT)$/i.test(trimmed)) { return 'tables'; }

  // After ON → qualified columns (table.col)
  if (/\bON$/i.test(trimmed)) { return 'columns_qualified'; }

  // Right after SELECT (or DISTINCT), or after a comma of the select list
  if (/\b(SELECT|DISTINCT)$/i.test(trimmed)) { return 'select'; }
  if (/,$/.test(trimmed) && clauseOf(trimmed) === 'SELECT') { return 'select'; }
  // "SELECT *" (or "t.*"): what can follow a star
  if (/(^|[\s,.])\*$/.test(trimmed) && clauseOf(trimmed) === 'SELECT') { return 'star'; }

  // Where a value is expected: conditions, operators, inside parentheses,
  // ORDER/GROUP/PARTITION BY, CASE branches, lists after a comma
  if (/\b(WHERE|AND|OR|NOT|HAVING|QUALIFY|SET|BY|WHEN|THEN|ELSE|CASE|IN|BETWEEN|LIKE|ILIKE|USING)$/i.test(trimmed)) { return 'expression'; }
  if (/(\(|,|[=<>!+\-*/%|]+)$/.test(trimmed)) { return 'expression'; }

  return 'all';
}

/** The last clause keyword (SELECT, FROM, WHERE…) at the top level of `code`. */
function clauseOf(code) {
  // Drop parenthesized parts so "SELECT f(a, b" doesn't look like a new clause
  let flat = code;
  let prev;
  do { prev = flat; flat = flat.replace(/\([^()]*\)/g, ' '); } while (flat !== prev);
  const matches = flat.toUpperCase().match(/\b(SELECT|FROM|WHERE|GROUP BY|ORDER BY|HAVING|QUALIFY|LIMIT|SET|VALUES|ON)\b/g);
  return matches ? matches[matches.length - 1] : '';
}

// ─── Completion Engine ───────────────────────────────────────────────────────

/**
 * @typedef {object} CompletionSchema
 * @property {string[]} tables - available table names
 * @property {Object<string, string[]>} tableColumns - map of tableName → column names
 * @property {string[]} allColumns - all column names (unqualified, quoted if needed)
 */

/**
 * Get completions for the current cursor position.
 * @param {string} fullText - entire query text
 * @param {number} cursorPos - cursor position in the text
 * @param {CompletionSchema} schema - available tables and columns
 * @returns {{ word: string, items: string[], kinds: Object<string, string> }}
 */
export function getCompletions(fullText, cursorPos, schema) {
  const textBeforeCursor = fullText.slice(0, cursorPos);

  // The current word (dots for qualified names, a leading quote for "quoted names")
  const wordMatch = textBeforeCursor.match(/"?[\w.À-￿]+$/);
  if (!wordMatch) { return { word: '', items: [], kinds: {} }; }

  const word = wordMatch[0];
  const lower = word.replace(/^"/, '').toLowerCase();
  const textBeforeWord = textBeforeCursor.slice(0, textBeforeCursor.length - word.length);

  // Inside a string: no suggestions
  if (((textBeforeWord.match(/'/g) || []).length) % 2 === 1) { return { word, items: [], kinds: {} }; }

  // Handle dot-qualified names (table.column)
  if (word.includes('.')) {
    return getDotCompletions(word, lower, schema);
  }

  const columns = schema.allColumns.map(c => [c, 'column']);
  const tables = schema.tables.map(t => [t, 'table']);
  const functions = FUNCTIONS.map(f => [f, 'function']);
  const keywords = (list) => list.map(k => [k, 'keyword']);

  /** Candidate groups in priority order (earlier groups first on equal match). */
  let groups;
  switch (detectContext(textBeforeWord)) {
    case 'none':
      return { word, items: [], kinds: {} };
    case 'tables':
      groups = [tables];
      break;
    case 'columns_qualified':
      groups = [getQualifiedColumns(schema).map(c => [c, 'column']), columns];
      break;
    case 'select':
      groups = [columns, [['*', 'keyword']], functions, keywords(['DISTINCT', 'CASE', 'EXCLUDE', 'REPLACE'])];
      break;
    case 'star':
      groups = [keywords(['EXCLUDE', 'REPLACE', 'RENAME', 'FROM'])];
      break;
    case 'expression':
      groups = [columns, functions, keywords(['NULL', 'NOT', 'TRUE', 'FALSE', 'CASE', 'INTERVAL', 'IS NULL', 'IS NOT NULL'])];
      break;
    case 'keywords_top':
      groups = [keywords(KEYWORDS_TOP)];
      break;
    case 'all':
    default:
      groups = [keywords(KEYWORDS_CLAUSES), columns, functions, tables];
      break;
  }
  return rank(word, lower, groups);
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** How well `item` matches what is typed: 0 = starts with it, 1 = a part starts with it, 2 = contains it. */
function matchScore(item, lower) {
  const name = item.replace(/^"|"$/g, '').toLowerCase();
  if (name === lower) { return -1; } // already complete
  if (name.startsWith(lower)) { return 0; }
  // A part of the name: after _ . space or a quote, or a camelCase hump
  const parts = item.replace(/^"|"$/g, '').split(/[_.\s"]+|(?<=[a-z0-9])(?=[A-Z])/).map(p => p.toLowerCase());
  if (parts.some((p, i) => i > 0 && p.startsWith(lower))) { return 1; }
  if (lower.length >= 2 && name.includes(lower)) { return 2; }
  return -1;
}

const MAX_ITEMS = 20;

function rank(word, lower, groups) {
  const found = [];
  const seen = new Set();
  groups.forEach((group, groupIndex) => {
    for (const [item, kind] of group) {
      if (seen.has(item)) { continue; }
      const score = matchScore(item, lower);
      if (score < 0) { continue; }
      seen.add(item);
      found.push({ item, kind, score, groupIndex });
    }
  });
  found.sort((a, b) => a.score - b.score || a.groupIndex - b.groupIndex || a.item.length - b.item.length);
  const top = found.slice(0, MAX_ITEMS);
  // Keywords and functions follow the case typed (sel → SELECT, SEL → SELECT, cou → count)
  const kinds = {};
  const items = top.map(({ item, kind }) => {
    const shown = kind === 'function' && word === word.toUpperCase() && /[A-Z]/.test(word) ? item.toUpperCase() : item;
    kinds[shown] = kind;
    return shown;
  });
  return { word, items, kinds };
}

function getDotCompletions(word, lower, schema) {
  const parts = word.split('.');
  const prefix = parts[0].toLowerCase();

  // A struct column (or a struct field of one): its fields
  const fields = structPathFields(parts.slice(0, -1), schema);
  if (fields) {
    const typed = parts[parts.length - 1].toLowerCase();
    const base = parts.slice(0, -1).join('.');
    const scored = fields
      .map(f => ({ f, score: typed ? matchScore(f.name, typed) : 0 }))
      .filter(x => x.score >= 0)
      .sort((a, b) => a.score - b.score);
    const items = scored.map(({ f }) => `${base}.${needsQuotes(f.name) ? `"${f.name.replace(/"/g, '""')}"` : f.name}`)
      .filter(item => item.toLowerCase() !== lower)
      .slice(0, MAX_ITEMS);
    const kinds = {};
    items.forEach(item => { kinds[item] = 'field'; });
    return { word, items, kinds };
  }

  // Find matching table
  const matchedTable = schema.tables.find(t => t.toLowerCase() === prefix)
    || schema.tables.find(t => t.toLowerCase().startsWith(prefix));

  if (!matchedTable || !schema.tableColumns[matchedTable]) {
    return { word, items: [], kinds: {} };
  }

  const userPrefix = parts[0]; // preserve user's casing
  const typedColumn = (parts[1] || '').toLowerCase();
  const scored = schema.tableColumns[matchedTable]
    .map(col => ({ col, score: typedColumn ? matchScore(col, typedColumn) : 0 }))
    .filter(x => x.score >= 0)
    .sort((a, b) => a.score - b.score);
  const items = [...new Set(scored.map(({ col }) => (/[^a-zA-Z0-9_]/.test(col) ? `${userPrefix}."${col}"` : `${userPrefix}.${col}`)))]
    .filter(item => item.toLowerCase() !== lower)
    .slice(0, MAX_ITEMS);
  const kinds = {};
  items.forEach(item => { kinds[item] = 'column'; });
  return { word, items, kinds };
}

/**
 * Fields of the struct reached by `path` (["customer"], ["customer", "address"]),
 * or null when it isn't a struct column of the schema.
 */
function structPathFields(path, schema) {
  if (path.length === 0 || !schema.columnTypes) { return null; }
  const unquote = (p) => p.replace(/^"|"$/g, '').toLowerCase();
  const column = Object.keys(schema.columnTypes).find(c => c.toLowerCase() === unquote(path[0]));
  if (!column) { return null; }
  let fields = structFields(schema.columnTypes[column]);
  for (const part of path.slice(1)) {
    const field = fields.find(f => f.name.toLowerCase() === unquote(part));
    if (!field) { return null; }
    fields = structFields(field.type);
  }
  return fields.length > 0 ? fields : null;
}

function getQualifiedColumns(schema) {
  const result = [];
  for (const [table, columns] of Object.entries(schema.tableColumns)) {
    for (const col of columns) {
      const qualified = `${table}.${col}`;
      result.push(/[^a-zA-Z0-9_]/.test(col) ? `${table}."${col}"` : qualified);
    }
  }
  return result;
}

/** Words that can't be used as a column name without quotes. */
const RESERVED = new Set([
  'all', 'and', 'any', 'as', 'asc', 'between', 'by', 'case', 'cast', 'check', 'collate', 'column', 'create',
  'default', 'desc', 'distinct', 'do', 'else', 'end', 'except', 'false', 'for', 'from', 'grant', 'group',
  'having', 'in', 'intersect', 'into', 'is', 'join', 'limit', 'not', 'null', 'offset', 'on', 'or', 'order',
  'primary', 'qualify', 'references', 'select', 'table', 'then', 'to', 'true', 'union', 'unique', 'user',
  'using', 'when', 'where', 'window', 'with',
]);

function needsQuotes(name) {
  return /[^\p{L}\p{N}_]/u.test(name) || /^\p{N}/u.test(name) || RESERVED.has(name.toLowerCase());
}

/**
 * Build a CompletionSchema from the current state.
 * @param {object} state - app state with originalHeaders, tableNames
 * @returns {CompletionSchema}
 */
export function buildSchema(state) {
  const tables = [...(state.tableNames || [])];
  const tableColumns = {};
  const allColumns = [];

  // In workspace mode: originalHeaders contains tableName, tableName.col, col
  if (tables.length > 0) {
    for (const table of tables) {
      tableColumns[table] = [];
    }
    for (const h of (state.originalHeaders || [])) {
      if (!h) { continue; }
      if (tables.includes(h)) { continue; } // skip table names themselves
      const dotIdx = h.indexOf('.');
      if (dotIdx > 0) {
        const tablePart = h.slice(0, dotIdx);
        const colPart = h.slice(dotIdx + 1);
        if (tableColumns[tablePart]) {
          tableColumns[tablePart].push(colPart);
        }
      } else {
        allColumns.push(h);
      }
    }
  } else {
    // Single table mode: originalHeaders is the table name, then its column names
    const headers = state.originalHeaders || [];
    for (const h of (headers[0] === state.tableName ? headers.slice(1) : headers)) {
      if (h) { allColumns.push(h); }
    }
    if (state.tableName) {
      tables.push(state.tableName);
      tableColumns[state.tableName] = [...allColumns];
    }
    // A CSV's columns of JSON, as tables of their own
    for (const table of state.extraTables || []) {
      tables.push(table);
      tableColumns[table] = [];
    }
  }

  // Quote only the names that need it: unquoted names ignore case in DuckDB
  // and may contain any letter (customerCode, città work as they are), but
  // spaces, symbols, a leading digit or a reserved word (order, group…) need quotes
  const quotedColumns = allColumns.map(c => (needsQuotes(c) ? `"${c.replace(/"/g, '""')}"` : c));

  return { tables, tableColumns, allColumns: [...new Set(quotedColumns)], columnTypes: state.originalColumnTypes || {} };
}
