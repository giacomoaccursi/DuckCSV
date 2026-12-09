/**
 * QueryEditability — decides which cells of an inline query result can be
 * edited, i.e. map to exactly one cell of the panel's file table.
 *
 * Layers (each one fails closed, i.e. towards read-only):
 *
 *  1. AST analysis (DuckDB's own parser, json_serialize_sql): only a plain
 *     SELECT over the panel's table, and per column only direct references to
 *     one of its columns. The stable row id is appended to the SELECT list.
 *  1b. The rewritten query must run.
 *  1c. Its rows must equal the original query's rows (same count and row-hash
 *     sums): a rewriting mistake can never change what the user sees.
 *  2. Data check: every candidate column must equal the file cell of the same
 *     row, for every row of the result.
 *  3. (at edit time, see CsvPreviewPanel) the file cell must still hold the
 *     value the user sees.
 */

import { IQueryEngine } from './IQueryEngine';
import { SqlBuilder } from './SqlBuilder';
import { ORIG_RID_COLUMN } from '../shared/internalColumns';
import { statementText } from '../shared/sqlStatements';

/** The table a query result may edit (the panel's file table). */
export interface EditBase {
  name: string;
  headers: string[];
  rowIdColumn?: string;
}

/** Output of the AST analysis. */
export interface AstAnalysis {
  /** Per result column (in order): index of the base column it references, or null. */
  candidates: (number | null)[];
  /**
   * Per result column that is not a direct reference: the expression computing
   * it (to recompute it for edited rows), or null when it depends on other
   * rows (window functions, subqueries) and can't be recomputed per row.
   */
  expressions: (Ast | null)[];
  /** Name to qualify the injected row id with (table alias or table name). */
  qualifier: string;
}

/** How a result column follows edits of the file table. */
export type ColumnRefresh =
  | { kind: 'mapped' }                 // a file column: edited directly
  | { kind: 'computed'; sql: string }  // recomputed per row: SELECT __v, __rid FROM <table>
  | { kind: 'stale' };                 // depends on other rows: can only be refreshed by re-running

export interface EditPlan {
  /** SQL to execute: the original query with the row id appended as __orig_rid. */
  sql: string;
  candidates: (number | null)[];
  /** Per result column: how it follows edits (see ColumnRefresh). */
  refresh: ColumnRefresh[];
}

/** Whether an expression depends on rows other than its own. */
function dependsOnOtherRows(node: Ast): boolean {
  if (!node || typeof node !== 'object') { return false; }
  if (node.class === 'WINDOW' || node.class === 'SUBQUERY') { return true; }
  return Object.values(node).some(v => (Array.isArray(v) ? v.some(dependsOnOtherRows) : dependsOnOtherRows(v)));
}

// The serialized AST is an untyped JSON document produced by DuckDB.
type Ast = any;

const lc = (s: string) => s.toLowerCase();

/**
 * The serialized AST contains 64-bit integers (e.g. query_location =
 * 18446744073709551615 for "no location") that JSON.parse would round, making
 * the document invalid for json_deserialize_sql. Integers that don't fit a JS
 * number exactly are turned into marked strings before parsing and restored
 * after stringifying. A small scanner skips string contents, so only real JSON
 * numbers are touched.
 */
function mapJsonTokens(json: string, onNumber: (n: string) => string, onString: (s: string) => string): string {
  let out = '';
  let i = 0;
  while (i < json.length) {
    const ch = json[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < json.length && json[j] !== '"') { j += json[j] === '\\' ? 2 : 1; }
      out += onString(json.slice(i, j + 1));
      i = j + 1;
    } else if (ch === '-' || (ch >= '0' && ch <= '9')) {
      let j = i + 1;
      while (j < json.length && /[0-9eE+.\-]/.test(json[j])) { j++; }
      out += onNumber(json.slice(i, j));
      i = j;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

export function parseAstJson(json: string): { ast: Ast; stringify: (ast: Ast) => string } {
  const marker = `__duckcsv_int_${Math.random().toString(36).slice(2)}_`;
  const protectedJson = mapJsonTokens(
    json,
    n => (/^-?\d+$/.test(n) && !Number.isSafeInteger(Number(n)) ? `"${marker}${n}"` : n),
    str => str,
  );
  return {
    ast: JSON.parse(protectedJson),
    stringify: (ast: Ast) => mapJsonTokens(
      JSON.stringify(ast),
      n => n,
      str => (str.startsWith(`"${marker}`) ? str.slice(marker.length + 1, -1) : str),
    ),
  };
}
const sqlString = (s: string) => `'${s.replace(/'/g, "''")}'`;

/**
 * Layer 1 — pure analysis of a json_serialize_sql document.
 * Returns null when the result cannot map to rows of `base` at all.
 */
export function analyzeSelectAst(ast: Ast, base: EditBase): AstAnalysis | null {
  if (!ast || ast.error || !Array.isArray(ast.statements) || ast.statements.length !== 1) { return null; }
  const node = ast.statements[0]?.node;
  if (!node || node.type !== 'SELECT_NODE') { return null; }

  // One result row per file row: no CTEs, grouping, aggregation forcing, HAVING, DISTINCT
  if ((node.cte_map?.map?.length ?? 0) > 0) { return null; }
  if ((node.group_expressions?.length ?? 0) > 0 || (node.group_sets?.length ?? 0) > 0) { return null; }
  if (node.aggregate_handling && node.aggregate_handling !== 'STANDARD_HANDLING') { return null; }
  if (node.having) { return null; }
  if ((node.modifiers ?? []).some((m: Ast) => m?.type === 'DISTINCT_MODIFIER')) { return null; }

  // FROM exactly the panel's table, without column renames or time travel
  const from = node.from_table;
  if (!from || from.type !== 'BASE_TABLE') { return null; }
  if (lc(from.table_name ?? '') !== lc(base.name)) { return null; }
  if (from.schema_name && lc(from.schema_name) !== 'main') { return null; }
  if (from.catalog_name) { return null; }
  if ((from.column_name_alias?.length ?? 0) > 0 || from.at_clause) { return null; }
  if (!Array.isArray(node.select_list)) { return null; }

  const qualifier: string = from.alias || from.table_name;
  const headerIndex = new Map(base.headers.map((h, i) => [lc(h), i] as const));
  const earlierAliases = new Set<string>();
  const candidates: (number | null)[] = [];
  const expressions: (Ast | null)[] = [];
  const computed = (expr: Ast) => (dependsOnOtherRows(expr) ? null : expr);

  for (const item of node.select_list) {
    if (item?.class === 'STAR') {
      // COLUMNS(...) / qualified excludes: result columns can't be known here
      if (item.columns || item.expr || (item.qualified_exclude_list?.length ?? 0) > 0) { return null; }
      if (item.relation_name && lc(item.relation_name) !== lc(qualifier)) { return null; }
      const excluded = new Set((item.exclude_list ?? []).map((n: string) => lc(n)));
      const replaced = new Map<string, Ast>((item.replace_list ?? []).map((r: Ast) => [lc(String(r?.key ?? '')), r?.value]));
      // RENAME only changes result names, not where values come from
      base.headers.forEach((h, i) => {
        if (excluded.has(lc(h))) { return; }
        const replacement = replaced.get(lc(h));
        candidates.push(replacement ? null : i);
        expressions.push(replacement ? computed(replacement) : null);
      });
      continue;
    }

    let mapped: number | null = null;
    if (item?.class === 'COLUMN_REF' && Array.isArray(item.column_names)) {
      const parts: string[] = item.column_names;
      let name: string | null = null;
      if (parts.length === 1) { name = parts[0]; }
      else if (parts.length === 2 && lc(parts[0]) === lc(qualifier)) { name = parts[1]; } // not a struct field
      // A bare name equal to an earlier alias is ambiguous (alias vs column)
      if (name !== null && !(parts.length === 1 && earlierAliases.has(lc(name)))) {
        mapped = headerIndex.get(lc(name)) ?? null;
      }
    }
    candidates.push(mapped);
    expressions.push(mapped === null ? computed(item) : null);
    if (item?.alias) { earlierAliases.add(lc(item.alias)); }
  }

  return { candidates, expressions, qualifier };
}

/**
 * Layers 1 + 1b preparation: analyze `sql` and build the rewritten query.
 * Returns null (read-only) on any doubt or error.
 */
export async function planEditableQuery(engine: IQueryEngine, sql: string, base: EditBase): Promise<EditPlan | null> {
  if (!base.rowIdColumn) { return null; }
  try {
    // Without the bundled json extension DuckDB would try to download it
    // (and hang offline): never call json_serialize_sql in that case.
    if (!(await engine.hasBundledExtension?.('json'))) { return null; }

    const serialized = await engine.query(`SELECT json_serialize_sql(${sqlString(sql)})`);
    const { ast, stringify } = parseAstJson(serialized.rows[0]?.[0] ?? 'null');
    const analysis = analyzeSelectAst(ast, base);
    if (!analysis || !analysis.candidates.some(c => c !== null)) { return null; }

    const rowIdRef = (alias: string) => ({
      class: 'COLUMN_REF', type: 'COLUMN_REF', alias, query_location: 0,
      column_names: [analysis.qualifier, base.rowIdColumn],
    });
    const deserialize = async (doc: Ast): Promise<string | undefined> =>
      (await engine.query(`SELECT json_deserialize_sql(${sqlString(stringify(doc))})`)).rows[0]?.[0];

    // Per computed column: "SELECT <expr> AS __v, <row id> AS __rid FROM <same table>"
    const refresh: ColumnRefresh[] = [];
    for (let i = 0; i < analysis.candidates.length; i++) {
      const expr = analysis.expressions[i];
      if (analysis.candidates[i] !== null) { refresh.push({ kind: 'mapped' }); continue; }
      if (!expr) { refresh.push({ kind: 'stale' }); continue; }
      const doc = JSON.parse(JSON.stringify(ast));
      Object.assign(doc.statements[0].node, {
        select_list: [{ ...JSON.parse(JSON.stringify(expr)), alias: '__v' }, rowIdRef('__rid')],
        where_clause: null, modifiers: [], qualify: null, sample: null, having: null,
      });
      const sql = await deserialize(doc).catch(() => undefined);
      refresh.push(sql ? { kind: 'computed', sql } : { kind: 'stale' });
    }

    // Append (not prepend: ORDER BY 1 and other positional references stay valid)
    ast.statements[0].node.select_list.push(rowIdRef(ORIG_RID_COLUMN));
    const rewrittenSql = await deserialize(ast);
    if (!rewrittenSql) { return null; }
    return { sql: rewrittenSql, candidates: analysis.candidates, refresh };
  } catch {
    return null;
  }
}

/** A result of at most 1/FEW_ROWS_SHARE of the file's rows is checked on a copy of them (see verifyEditablePlan). */
const FEW_ROWS_SHARE = 10;
/** Names used by the checks: the copy of the rows, a result row's id and how many times it appears. */
const CHECK_ROWS = '"__duckcsv_check"';
const KEY = '"__duckcsv_check_key"';
const TIMES = '"__duckcsv_check_times"';

/**
 * Multiset equality via a fingerprint per side, computed in one pass: the row
 * count and two independent 64-bit hash sums of the rows (values by position,
 * names don't matter). Differing results pass only on a ~2^-128 hash
 * collision; EXCEPT ALL both ways was exact but ~10x slower on large results.
 */
async function sameRows(engine: IQueryEngine, a: string, b: string): Promise<boolean> {
  const fingerprint = (rows: string) =>
    `SELECT count(*) AS n, sum(hash(*COLUMNS(*))::HUGEINT) AS h1, sum(hash(*COLUMNS(*), 'duckcsv')::HUGEINT) AS h2 FROM (${rows})`;
  const result = await engine.query(
    `SELECT a.n = b.n AND a.h1 IS NOT DISTINCT FROM b.h1 AND a.h2 IS NOT DISTINCT FROM b.h2 ` +
    `FROM (${fingerprint(a)}) a, (${fingerprint(b)}) b`
  );
  return String(result.rows[0][0]) === 'true';
}

/**
 * Layers 1c + 2: given the temp table holding the REWRITTEN result, return the
 * final per-column map (base column index or null), or null when the result
 * must be discarded (it differs from the original query, or can't be checked).
 */
export async function verifyEditablePlan(
  engine: IQueryEngine,
  tempTable: string,
  originalSql: string,
  base: EditBase,
  visibleHeaders: string[],
  candidates: (number | null)[],
): Promise<(number | null)[] | null> {
  if (!base.rowIdColumn || visibleHeaders.length !== candidates.length) { return null; }
  const q = SqlBuilder.quote;
  const temp = q(tempTable);
  const rid = q(base.rowIdColumn);
  const origRid = q(ORIG_RID_COLUMN);
  // Without the comment it may end with: in parentheses below, ")" would be part of it
  const original = statementText(originalSql);
  try {
    // Rows picked out of a table stay tied to the blocks of 2048 rows they
    // were read with: hashing or comparing their nested values went through
    // the whole blocks' values. A result of few of the file's rows (a WHERE)
    // is checked on a copy of them instead.
    const counts = (await engine.query(
      `SELECT (SELECT count(*) FROM ${temp}), (SELECT count(*) FROM ${q(base.name)}), ` +
      `(SELECT count(DISTINCT ${origRid}) = count(*) FROM ${temp})`
    )).rows[0];
    const few = Number(counts[0]) * FEW_ROWS_SHARE <= Number(counts[1]);
    const onceEach = String(counts[2]) === 'true'; // no file row shown twice (unnest…)

    // 1c. Same rows as the original query (multiset equality, column by position)
    const tempRows = `SELECT * EXCLUDE (${origRid}) FROM ${temp}`;
    const origRows = few
      ? `WITH ${CHECK_ROWS} AS MATERIALIZED (${original}) SELECT * FROM ${CHECK_ROWS}`
      : `SELECT * FROM (${original})`;
    if (!await sameRows(engine, origRows, tempRows)) { return null; }

    // 2. Every candidate value equals the file cell of the same row: per
    // column, the (row id, value) pairs of the result and of their file rows
    // (each as many times as the result has it) have the same hash sum (a
    // difference unnoticed: ~2^-64). Comparing value by value took 1.2 s for
    // one nested column of the user's Parquet file (SELECT *: 2.2 s;
    // DuckDB-WASM ran out of memory); two hash sums each doubled the time.
    const mapped = candidates.map((c, i) => ({ c, i })).filter(x => x.c !== null) as { c: number; i: number }[];
    const sums = (id: string, times: string, columns: string[]) =>
      columns.map((column, k) => `, sum(${times}hash(${id}, ${column})::HUGEINT) AS h${k}`).join('');
    const resultSide = `SELECT count(*) AS n${sums(`r.${origRid}`, '', mapped.map(({ i }) => `r.${q(visibleHeaders[i])}`))} FROM ${temp} r`;
    const needed = [rid, ...new Set(mapped.map(({ c }) => q(base.headers[c])))].map(column => `t.${column}`).join(', ');
    const fileRows = onceEach
      ? `SELECT ${needed}, 1 AS ${TIMES} FROM ${q(base.name)} t WHERE t.${rid} IN (SELECT ${origRid} FROM ${temp})`
      : `SELECT ${needed}, k.${TIMES} FROM ${q(base.name)} t ` +
        `JOIN (SELECT ${origRid} AS ${KEY}, count(*) AS ${TIMES} FROM ${temp} GROUP BY 1) k ON t.${rid} = k.${KEY}`;
    const times = onceEach ? '' : `t.${TIMES} * `;
    const fileSide = `SELECT coalesce(sum(t.${TIMES}), 0) AS n${sums(`t.${rid}`, times, mapped.map(({ c }) => `t.${q(base.headers[c])}`))} ` +
      `FROM ${few ? `(WITH ${CHECK_ROWS} AS MATERIALIZED (${fileRows}) SELECT * FROM ${CHECK_ROWS})` : `(${fileRows})`} t`;
    const same = mapped.map((_, k) => `, r.h${k} IS NOT DISTINCT FROM f.h${k}`).join('');
    const row = (await engine.query(`SELECT r.n = f.n${same} FROM (${resultSide}) r, (${fileSide}) f`)).rows[0];
    if (String(row[0]) !== 'true') { return null; } // a result row without its file row

    const final = [...candidates];
    mapped.forEach(({ i }, k) => { if (String(row[1 + k]) !== 'true') { final[i] = null; } });
    return final;
  } catch {
    return null;
  }
}
