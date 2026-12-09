/**
 * Queries that open up nested columns, run from the cell context menu:
 *  - a STRUCT column becomes one column per field (customer → customer.name,
 *    customer.address…), where the struct was;
 *  - a LIST column becomes one row per element (unnest), so a list of structs
 *    can then have its fields shown as columns too.
 * When a query result is shown, the new query reads from it (they chain).
 */

/** Quote an identifier for SQL. */
export function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

/**
 * Split a type's parenthesized parameter list at top-level commas:
 * 'a INTEGER, b STRUCT(x INT, y INT)' → ['a INTEGER', 'b STRUCT(x INT, y INT)'].
 */
function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') { quoted = !quoted; }
    if (quoted) { continue; }
    if (c === '(') { depth++; } else if (c === ')') { depth--; } else if (c === ',' && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (text.slice(start).trim()) { parts.push(text.slice(start).trim()); }
  return parts;
}

/**
 * Fields of a STRUCT type, in order: STRUCT("name" VARCHAR, address STRUCT(city VARCHAR))
 * → [{ name: 'name', type: 'VARCHAR' }, { name: 'address', type: 'STRUCT(city VARCHAR)' }].
 * Empty for any other type (a list of structs is a list).
 */
export function structFields(type) {
  if (!type || !type.startsWith('STRUCT(') || !type.endsWith(')')) { return []; }
  return splitTopLevel(type.slice('STRUCT('.length, -1)).map(part => {
    const m = /^"((?:[^"]|"")*)"\s+(.+)$/.exec(part) || /^(\S+)\s+(.+)$/.exec(part);
    return m ? { name: m[1].replace(/""/g, '"'), type: m[2] } : null;
  }).filter(Boolean);
}

/** Whether a type is a list (or a fixed-size array). */
export function isListType(type) {
  return !!type && /\[\d*\]$/.test(type);
}

/** What the queries read from: the file's table, or the query shown (as a subquery). */
export function querySource(tableName, currentQuery) {
  const query = (currentQuery || '').trim().replace(/;+\s*$/, '');
  if (!query) { return quoteIdent(tableName); }
  // A comment it ends with ("-- WHERE …" left out) would take the ")" with it
  return query.includes('--') ? `(${query}\n)` : `(${query})`;
}

/** One column per field of `headers[index]`, in its place. */
export function expandFieldsSql(source, headers, index, fields) {
  const struct = quoteIdent(headers[index]);
  const columns = headers.map((h, i) => (i !== index
    ? quoteIdent(h)
    : fields.map(f => `${struct}.${quoteIdent(f.name)} AS ${quoteIdent(`${headers[index]}.${f.name}`)}`).join(', ')));
  return `SELECT ${columns.join(', ')} FROM ${source}`;
}

/** One row per element of the list `headers[index]` (rows with an empty list are left out). */
export function unnestSql(source, headers, index) {
  const list = quoteIdent(headers[index]);
  return `SELECT * REPLACE (unnest(${list}) AS ${list}) FROM ${source}`;
}

// ─── The query shown ─────────────────────────────────────────────────────────

let lastInlineQuery = '';
let resultShown = false;

/** Called when a query is sent to run inline (it becomes the result shown). */
export function rememberInlineQuery(sql) { lastInlineQuery = sql; }

/** Called with every grid: whether it is a query result. */
export function setResultShown(isQueryResult) {
  resultShown = !!isQueryResult;
  if (!resultShown) { lastInlineQuery = ''; }
}

/** The query whose result is shown, or '' when the grid shows the table. */
export function shownQuery() { return resultShown ? lastInlineQuery : ''; }
