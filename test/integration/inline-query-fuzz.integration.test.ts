/**
 * Fuzz test: random inline queries over the panel's table.
 *
 * A seeded generator builds queries from random pieces (projections, aliases,
 * qualified/upper-case names, *, * EXCLUDE/REPLACE, computed columns, WHERE,
 * ORDER BY, LIMIT, and shapes that must be read-only: DISTINCT, GROUP BY, CTE,
 * subqueries, UNION). It is also an independent oracle: it knows which result
 * columns must be editable and which file column each comes from.
 *
 * For every query:
 *  - the displayed rows equal the original query's rows;
 *  - the editable columns are exactly the expected ones;
 *  - editing an editable cell changes exactly that file cell (checked via Save),
 *    the display shows it, and undo restores the file;
 *  - editing a non-editable cell is refused and changes nothing.
 *
 * Seed and size: DUCKCSV_FUZZ_SEED (default 20261125), DUCKCSV_FUZZ_N (default 150).
 * DUCKCSV_FUZZ_STATS=<file> writes what the run exercised.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';

const SEED = Number(process.env.DUCKCSV_FUZZ_SEED ?? 20261125);
const N = Number(process.env.DUCKCSV_FUZZ_N ?? 150);
vi.setConfig({ testTimeout: 600_000, hookTimeout: 60_000 });

const extUri = vscode.Uri.file('/fake-extension');
const COLS = ['id', 'name', 'city', 'amount'];
const NUMERIC = new Set(['id', 'amount']);
const ROWS = [
  ['1', 'Alice', 'Rome', '10.5'], ['2', 'Bob', 'Milan', '20.0'], ['3', 'Carol', '', '30.0'],
  ['4', 'Bob', 'Milan', ''], ['5', 'Eve', 'Naples', '50.0'], ['6', 'alice', 'Rome', '10.5'],
  ['7', 'Dan', '', ''], ['8', 'Eve', 'Turin', '80.0'], ['9', 'Zoe', 'Milan', '20.0'],
  ['10', 'Bob', 'Rome', '100.0'], ['11', 'Ann', 'Naples', '-1.0'], ['12', 'Bea', 'Bari', '0.0'],
];
const ORIGINAL = [COLS, ...ROWS];

// ─── Seeded random ──────────────────────────────────────────────────────────

function mulberry32(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ─── Query generator + oracle ───────────────────────────────────────────────

interface Generated {
  sql: string;
  /** Per result column: the file column it comes from (editable) or null. 'read-only' for the whole result. */
  sources: (string | null)[] | 'read-only';
  /** Rows are in a deterministic order (compare in order). */
  ordered: boolean;
}

function generate(rand: () => number, k: number): Generated {
  const pick = <T,>(xs: T[]): T => xs[Math.floor(rand() * xs.length)];
  const chance = (p: number) => rand() < p;

  const fromForm = pick(['plain', 'alias', 'schema'] as const);
  const qualifier = fromForm === 'alias' ? 'p' : 'people';
  const from = fromForm === 'alias' ? 'people p' : fromForm === 'schema' ? 'main.people' : 'people';

  const items: string[] = [];
  const sources: (string | null)[] = [];
  let aliasN = 0;
  const nItems = 1 + Math.floor(rand() * 4);
  for (let i = 0; i < nItems; i++) {
    const kind = pick(['col', 'col', 'col', 'computed', 'star', 'exclude', 'replace'] as const);
    if (kind === 'col') {
      const c = pick(COLS);
      const name = pick([c, c.toUpperCase(), `${fromForm === 'schema' ? 'people' : qualifier}.${c}`]);
      // "main.people" can't be referenced as "people.x" in DuckDB? it can: keep only safe forms
      const ref = fromForm === 'schema' && name.includes('.') ? c : name;
      items.push(chance(0.4) ? `${ref} AS a${k}_${aliasN++}` : ref);
      sources.push(c);
    } else if (kind === 'computed') {
      const expr = pick(['upper(name)', 'amount * 2', "coalesce(city, '?')", 'length(name)', "'k'", 'id + 0', 'row_number() OVER (ORDER BY id)']);
      items.push(`${expr} AS e${k}_${aliasN++}`);
      sources.push(null);
    } else if (kind === 'star') {
      items.push('*');
      sources.push(...COLS);
    } else if (kind === 'exclude') {
      const ex = pick(COLS);
      items.push(`* EXCLUDE (${ex})`);
      sources.push(...COLS.filter(c => c !== ex));
    } else {
      const rep = pick(['name', 'city'] as const);
      items.push(`* REPLACE (upper(${rep}) AS ${rep})`);
      sources.push(...COLS.map(c => (c === rep ? null : c)));
    }
  }

  const where = pick(['', '', 'WHERE amount > 15', "WHERE city = 'Milan'", "WHERE name ILIKE '%a%'", 'WHERE city IS NULL', 'WHERE id IN (1, 3, 5, 7, 9)']);
  const orderForm = pick(['none', 'id', 'positional'] as const);
  const order = orderForm === 'id' ? 'ORDER BY id' : orderForm === 'positional' ? 'ORDER BY 1 DESC, id' : '';
  const limit = orderForm !== 'none' && chance(0.3) ? `LIMIT ${1 + Math.floor(rand() * 6)}` : '';
  const ordered = orderForm !== 'none';

  const select = `SELECT ${items.join(', ')} FROM ${from} ${where} ${order} ${limit}`.replace(/\s+/g, ' ').trim();

  // Shapes that must be read-only as a whole
  const wrap = pick(['none', 'none', 'none', 'distinct', 'group', 'cte', 'subquery', 'union', 'comment'] as const);
  switch (wrap) {
    case 'distinct': return { sql: select.replace(/^SELECT /, 'SELECT DISTINCT '), sources: 'read-only', ordered: false };
    case 'group': return { sql: `SELECT city, count(*) AS n FROM ${from} ${where} GROUP BY city`.replace(/\s+/g, ' '), sources: 'read-only', ordered: false };
    case 'cte': return { sql: `WITH x AS (SELECT * FROM people) SELECT name, city FROM x ${where}`.replace(/\s+/g, ' ').trim(), sources: 'read-only', ordered: false };
    case 'subquery': return { sql: `SELECT name FROM (SELECT * FROM people ${where}) s`.replace(/\s+/g, ' '), sources: 'read-only', ordered: false };
    case 'union': return { sql: `SELECT name FROM people UNION ALL SELECT name FROM people ${where}`.replace(/\s+/g, ' ').trim(), sources: 'read-only', ordered: false };
    case 'comment': return { sql: `-- fuzz ${k}\n${select}`, sources: sources.some(s => s !== null) ? sources : 'read-only', ordered };
    default: return { sql: select, sources: sources.some(s => s !== null) ? sources : 'read-only', ordered };
  }
}

// ─── Test ───────────────────────────────────────────────────────────────────

describe(`Inline query fuzz (seed ${SEED}, ${N} queries)`, () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let path: string;
  let p: FakeWebviewPanel;

  beforeAll(async () => {
    engine = createRealEngine();
    const services = { engine, queryHistory: new QueryHistoryService(fakeMemento()) };
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-fuzz-'));
    path = join(tmp, 'people.csv');
    writeFileSync(path, ORIGINAL.map(r => r.join(',')).join('\n') + '\n');
    CsvPreviewPanel.createOrShow(extUri, services as any, vscode.Uri.file(path) as any, 1 as any);
    p = created[0];
    await p.send({ type: 'ready' });
    expect(p.last('dataPage').data.tableName).toBe('people');
  });

  afterAll(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  const readFile = () => readFileSync(path, 'utf8').trimEnd().split('\n').map(l => l.split(','));
  async function save() { await p.send({ type: 'save' }); return readFile(); }
  function diff(saved: string[][]) {
    const out: { row: number; col: string; value: string }[] = [];
    for (let r = 1; r < ORIGINAL.length; r++) {
      for (let c = 0; c < COLS.length; c++) {
        if ((saved[r]?.[c] ?? '') !== ORIGINAL[r][c]) { out.push({ row: r, col: COLS[c], value: saved[r]?.[c] ?? '' }); }
      }
    }
    return out;
  }
  async function direct(sql: string) {
    const r = await engine.query(`SELECT CAST(COLUMNS(*) AS VARCHAR) FROM (${sql})`);
    const keep = r.columns.map(c => !c.startsWith('__duckcsv_'));
    return r.rows.map(row => row.filter((_, i) => keep[i]));
  }
  const multiset = (rows: string[][]) => rows.map(r => JSON.stringify(r)).sort();

  it('every random query is displayed faithfully and edited safely', async () => {
    const rand = mulberry32(SEED);
    const stats = { queries: 0, editable: 0, readOnly: 0, edits: 0, refused: 0 };

    for (let k = 0; k < N; k++) {
      const g = generate(rand, k);
      const ctx = `#${k} seed=${SEED}\n${g.sql}`;
      stats.queries++;

      p.clearMessages();
      await p.send({ type: 'executeQuery', sql: g.sql, mode: 'inline' });
      expect(p.last('queryError'), ctx).toBeUndefined();
      expect(p.last('error'), ctx).toBeUndefined();
      const data = p.last('dataPage').data;
      const page = (await p.fetchPage(0, 500))!;

      // Display: exactly the original query's rows
      const expectedRows = await direct(g.sql);
      if (g.ordered) { expect(page.rows, ctx).toEqual(expectedRows); } else { expect(multiset(page.rows), ctx).toEqual(multiset(expectedRows)); }

      // Editability: exactly what the oracle says
      const expectedEditable = g.sources === 'read-only' ? data.headers.map(() => false) : g.sources.map(s => s !== null);
      expect(data.editableColumns, ctx).toEqual(expectedEditable);
      if (g.sources === 'read-only') { stats.readOnly++; } else { stats.editable++; }

      if (page.rows.length > 0) {
        const rowIndex = Math.floor(rand() * page.rows.length);
        const editableCols = expectedEditable.map((e, i) => (e ? i : -1)).filter(i => i >= 0);
        const lockedCols = expectedEditable.map((e, i) => (e ? -1 : i)).filter(i => i >= 0);

        // A non-editable cell: refused, nothing changes
        if (lockedCols.length > 0) {
          const col = lockedCols[Math.floor(rand() * lockedCols.length)];
          p.clearMessages();
          await p.send({ type: 'editCell', rowid: page.rowids[rowIndex], columnIndex: col, value: `NOPE${k}` });
          expect(p.last('cellEditRejected'), ctx).toBeDefined();
          expect(p.last('cellEditRejected').data.value, ctx).toBe(page.rows[rowIndex][col]);
          stats.refused++;
        }

        // An editable cell: exactly that file cell changes
        if (editableCols.length > 0 && g.sources !== 'read-only') {
          const col = editableCols[Math.floor(rand() * editableCols.length)];
          const source = g.sources[col]!;
          const value = NUMERIC.has(source) ? String(9000 + k) : `V${k}`;
          p.clearMessages();
          await p.send({ type: 'editCell', rowid: page.rowids[rowIndex], columnIndex: col, value });
          expect(p.last('error'), ctx).toBeUndefined();
          expect(p.last('cellEditRejected'), ctx).toBeUndefined();

          const changes = diff(await save());
          expect(changes.length, `${ctx}\n${JSON.stringify(changes)}`).toBe(1);
          const { row, col: changedCol, value: saved } = changes[0];
          expect(changedCol, ctx).toBe(source);
          expect(Number(saved) || saved, ctx).toBe(Number(value) || value);
          // It is the file row behind the clicked result row
          expect(ORIGINAL[row][COLS.indexOf(source)], ctx).toBe(page.rows[rowIndex][col]);
          g.sources.forEach((s, i) => {
            if (s !== null && s !== source) { expect(ORIGINAL[row][COLS.indexOf(s)], `${ctx}\ncolumn ${i}`).toBe(page.rows[rowIndex][i]); }
          });
          // The result shows the new value
          const after = (await p.fetchPage(0, 500))!;
          const at = after.rowids.indexOf(page.rowids[rowIndex]);
          expect(Number(after.rows[at][col]) || after.rows[at][col], ctx).toBe(Number(value) || value);

          // Undo restores the file exactly
          await p.send({ type: 'undo' });
          expect(diff(await save()), ctx).toEqual([]);
          stats.edits++;
        }
      }

      await p.send({ type: 'clearQuery' });
    }

    // The run must have exercised both kinds of results and both kinds of edits
    if (process.env.DUCKCSV_FUZZ_STATS) { writeFileSync(process.env.DUCKCSV_FUZZ_STATS, JSON.stringify({ seed: SEED, ...stats })); }
    expect(stats.editable).toBeGreaterThan(N / 3);
    expect(stats.readOnly).toBeGreaterThan(N / 10);
    expect(stats.edits).toBeGreaterThan(N / 4);
    expect(stats.refused).toBeGreaterThan(N / 10);
    expect(diff(readFile())).toEqual([]);
  });
});
