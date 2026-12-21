/**
 * Integration tests: random sequences of user operations on a Parquet file
 * with typed and nested columns, checked against a model.
 *
 * The CSV sequences don't reach what is particular to Parquet files: values
 * must fit the column's type (or are refused), lists and structs are written
 * as DuckDB writes them or as JSON, and editing a list moves its row (DuckDB
 * deletes and re-inserts it: a new rowid), while views, kept views, a search
 * narrowing the previous result and undo all point at rows. Operations:
 * edits (fitting or not), append, insert above/below, delete rows or a block,
 * undo, redo, sort (lists and structs too), filter, search typed letter by
 * letter and shortened, Save, Stop. After every step: the table equals the
 * model, the grid shows live rows with their values, right after the view
 * changed the grid is exactly the SQL view, and after Save the file read back
 * equals the model.
 *
 * Real CsvPreviewPanel (fake webview) + real DuckDB worker.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { sqlPath } from '../helpers/sqlPath';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';
import { lostValues } from '../../src/services/TableManager';

vi.setConfig({ testTimeout: 180_000 });

const extUri = vscode.Uri.file('/fake-extension');
const HEADER = ['id', 'name', 'score', 'tags', 'info'];
const TYPES = ['INTEGER', 'VARCHAR', 'DOUBLE', 'VARCHAR[]', 'STRUCT(a INTEGER, b VARCHAR)'];
const PAGE = 7;

/** Values typed into each column: fitting (DuckDB's form or JSON) or not */
const VALUES: string[][] = [
  ['7', '-3', '0', 'x', ''], // (a value that would be rounded, 3.5, is refused: tested apart)
  ['x', '', 'Bob', 'a,b', 'say "hi"', 'two\nlines', 'Ünïcode', "O'Brien", '[1, 2]'],
  ['3.5', '42', '-0.25', '1e3', 'abc', ''],
  ['[x, y]', '["a","b"]', '[]', '[z]', '', 'not a list', '[O\'Brien, "q"]'],
  ["{'a': 5, 'b': zz}", '{"a":1,"b":"q"}', '', '{"a":"x"}', "{'a': 2, 'b': NULL}", 'nope'],
];

interface Row { id: number; values: string[] }

describe('Random sequences of operations on a Parquet file', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-pqseq-'));
    vi.spyOn(vscode.window as any, 'showWarningMessage').mockImplementation(async () => undefined);
    vi.spyOn(vscode.window as any, 'showErrorMessage').mockImplementation(async () => undefined);
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  const seeds = process.env.FUZZ_SEEDS ? process.env.FUZZ_SEEDS.split(',').map(Number) : [1, 2, 3];
  for (const seed of seeds) {
    it(`seed ${seed}: the file, the table and the grid always agree with the model`, async () => {
      let s = seed * 7919;
      const rand = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
      const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)];

      // What each value becomes in each column, as DuckDB shows it ('' = NULL; null = refused), decided by DuckDB itself:
      // a value read as DuckDB writes it, else as JSON; a JSON value either reading would leave NULL in parts, refused
      const shown = new Map<string, string | null>();
      for (let c = 0; c < HEADER.length; c++) {
        for (const v of VALUES[c]) {
          const lit = `'${v.replace(/'/g, "''")}'`;
          if (v === '' || TYPES[c] === 'VARCHAR') {
            shown.set(`${c}|${v}`, (await engine.query(v === '' ? `SELECT ''` : `SELECT ${lit}`)).rows[0][0]);
            continue;
          }
          let typed: unknown;
          let json = false;
          try { typed = JSON.parse(v); json = true; } catch { /* DuckDB's form */ }
          let out: string | null = null;
          for (const reading of [`TRY_CAST(${lit} AS ${TYPES[c]})`, `TRY_CAST(TRY_CAST(${lit} AS JSON) AS ${TYPES[c]})`]) {
            const [text, asJson, isNull] = (await engine.query(`SELECT CAST(${reading} AS VARCHAR), CAST(to_json(${reading}) AS VARCHAR), ${reading} IS NULL`)).rows[0];
            if (isNull === 'true' || (json && lostValues(typed, JSON.parse(asJson)).length > 0)) { continue; }
            out = text;
            break;
          }
          shown.set(`${c}|${v}`, out);
        }
      }

      // ── The file and the model ──
      const path = join(tmp, 'data.parquet');
      await engine.query(
        `COPY (SELECT CAST(i + 1 AS INTEGER) AS id, ['Ann', 'Bob', 'Cy', 'Dee'][i % 4 + 1] AS name, CAST((i * 37) % 50 * 1.5 AS DOUBLE) AS score, ` +
        `CASE WHEN i % 3 = 0 THEN NULL ELSE ['t' || i, 'u'] END AS tags, CAST({'a': i, 'b': 'b' || i} AS STRUCT(a INTEGER, b VARCHAR)) AS info ` +
        `FROM range(12) r(i)) ` +
        `TO '${sqlPath(path)}' (FORMAT PARQUET)`
      );
      // DuckDB-WASM keeps what it read of a file: forget it, to read the file as saved
      // (and left open: the next save must replace it all the same)
      const readFile = async () => (await engine.dropFile(path), await engine.query(
        `SELECT ${HEADER.map(h => `coalesce(CAST("${h}" AS VARCHAR), '')`).join(', ')} FROM read_parquet('${sqlPath(path)}', file_row_number = true) ORDER BY file_row_number`
      )).rows;
      let model: Row[] = (await readFile()).map((values, i) => ({ id: i, values }));
      let nextId = model.length;

      CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
      const p = created[created.length - 1];
      await p.send({ type: 'ready' });
      const table = p.last('dataPage').data.tableName as string;
      expect(p.last('dataPage').data.columnTypes).toEqual(TYPES);

      const undo: Row[][] = [];
      let redo: Row[][] = [];
      const clone = (m: Row[]) => m.map(r => ({ id: r.id, values: [...r.values] }));
      const view = { sort: { columnIndex: -1, direction: 'none' as 'none' | 'asc' | 'desc' }, filters: {} as Record<number, string[]>, search: '' };
      const log: string[] = [];

      async function grid(): Promise<{ rows: string[][]; rowids: number[] }> {
        const rows: string[][] = [];
        const rowids: number[] = [];
        for (let offset = 0; ; offset += PAGE) {
          const page = (await p.fetchPage(offset, PAGE))!;
          rows.push(...page.rows);
          rowids.push(...page.rowids);
          if (page.rows.length < PAGE) { break; }
        }
        return { rows, rowids };
      }

      async function expectedView(): Promise<number[]> {
        const q = (h: string) => `"${h}"`;
        const lit = (v: string) => `'${v.replace(/'/g, "''")}'`;
        const where: string[] = [];
        for (const [c, values] of Object.entries(view.filters)) {
          if (values.length) { where.push(`CAST(${q(HEADER[Number(c)])} AS VARCHAR) IN (${values.map(lit).join(', ')})`); }
        }
        if (view.search) {
          where.push(`(${HEADER.map(h => `contains(lower(CAST(${q(h)} AS VARCHAR)), lower(${lit(view.search)}))`).join(' OR ')})`);
        }
        const order = view.sort.direction === 'none' ? '' : `${q(HEADER[view.sort.columnIndex])} ${view.sort.direction.toUpperCase()} NULLS LAST, `;
        const r = await engine.query(
          `SELECT "__duckcsv_row_id" FROM "${table}" ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${order}"__duckcsv_row_pos"`
        );
        return r.rows.map(row => Number(row[0]));
      }

      async function check(step: string, viewChanged: boolean) {
        const t = await engine.query(
          `SELECT "__duckcsv_row_id", ${HEADER.map(h => `coalesce(CAST("${h}" AS VARCHAR), '')`).join(', ')} FROM "${table}" ORDER BY "__duckcsv_row_pos"`
        );
        expect(t.rows.map(r => ({ id: Number(r[0]), values: r.slice(1) })), `${step}: table\n${log.join('\n')}`).toEqual(model);
        const g = await grid();
        expect(new Set(g.rowids).size, `${step}: duplicate rows in the grid\n${log.join('\n')}`).toBe(g.rowids.length);
        const byId = new Map(model.map(r => [r.id, r.values]));
        g.rowids.forEach((id, i) => {
          expect(byId.get(id), `${step}: grid shows a removed row ${id}\n${log.join('\n')}`).toBeDefined();
          expect(g.rows[i], `${step}: grid row ${id} has stale values\n${log.join('\n')}`).toEqual(byId.get(id));
        });
        if (viewChanged) {
          expect(g.rowids, `${step}: grid != view\n${log.join('\n')}`).toEqual(await expectedView());
        }
      }

      async function mutate(label: string, msg: any, apply: () => void, refusedWhen = false) {
        p.clearMessages();
        await p.send(msg);
        const error = p.last('error');
        if (refusedWhen) {
          expect(error, `${label} should be refused\n${log.join('\n')}`).toBeDefined();
          return;
        }
        expect(error, `${label}: ${error?.message}\n${log.join('\n')}`).toBeUndefined();
        undo.push(clone(model));
        if (undo.length > 100) { undo.shift(); }
        redo = [];
        apply();
      }

      const viewIsFileOrder = () => view.sort.direction === 'none' && !view.search && Object.values(view.filters).every(v => v.length === 0);

      for (let step = 0; step < 160; step++) {
        const r = rand();
        let viewChanged = false;
        const viewBefore = JSON.stringify(view);
        let label = '';
        const g = await grid();
        const extra = rand();

        if (extra < 0.10 && model.length > 0) {
          const containing = model.flatMap(x => x.values).filter(v => v.toLowerCase().includes(view.search.toLowerCase()) && v.length > 0);
          const source = containing.length > 0 ? pick(containing) : pick(pick(model).values);
          const at = source.toLowerCase().indexOf(view.search.toLowerCase());
          const next = at >= 0 && at + view.search.length < source.length ? source[at + view.search.length] : pick(['a', 'e', '1', ' ']);
          const term = view.search + next;
          label = `type ${JSON.stringify(term)}`;
          log.push(label);
          view.search = term;
          await p.send({ type: 'search', term });
          viewChanged = true;
        } else if (extra < 0.15 && view.search.length > 0) {
          const term = view.search.slice(0, -1);
          label = `backspace ${JSON.stringify(term)}`;
          log.push(label);
          view.search = term;
          await p.send({ type: 'search', term });
          viewChanged = true;
        } else if (extra < 0.20 && g.rowids.length > 2) {
          const from = Math.floor(rand() * g.rowids.length);
          const ids = g.rowids.slice(from, from + 2 + Math.floor(rand() * 6));
          label = `delete block ${ids.join(',')}`;
          log.push(label);
          await mutate(label, { type: 'deleteRows', rowids: ids }, () => { model = model.filter(x => !ids.includes(x.id)); });
        } else if (r < 0.34 && g.rowids.length > 0) {
          const id = g.rowids[Math.floor(rand() * g.rowids.length)];
          const col = Math.floor(rand() * HEADER.length);
          const value = pick(VALUES[col]);
          const becomes = shown.get(`${col}|${value}`)!;
          label = `edit row ${id} ${HEADER[col]} = ${JSON.stringify(value)}${becomes === null ? ' (refused)' : ''}`;
          log.push(label);
          await mutate(label, { type: 'editCell', rowid: id, columnIndex: col, value }, () => {
            model.find(x => x.id === id)!.values[col] = becomes!;
          }, becomes === null);
        } else if (r < 0.40) {
          label = 'append';
          log.push(label);
          const id = nextId++;
          await mutate(label, { type: 'addRow' }, () => { model.push({ id, values: HEADER.map(() => '') }); });
          view.filters = {};
          view.search = '';
        } else if (r < 0.47 && g.rowids.length > 0) {
          const target = pick(g.rowids);
          const where = pick(['above', 'below'] as const);
          label = `insert ${where} ${target}`;
          log.push(label);
          const refused = !viewIsFileOrder();
          const id = refused ? -1 : nextId++;
          await mutate(label, { type: 'addRowAt', rowid: target, position: where }, () => {
            const at = model.findIndex(x => x.id === target) + (where === 'below' ? 1 : 0);
            model.splice(at, 0, { id, values: HEADER.map(() => '') });
          }, refused);
        } else if (r < 0.55 && g.rowids.length > 0) {
          const ids = [...new Set(Array.from({ length: 1 + Math.floor(rand() * 3) }, () => pick(g.rowids)))];
          label = `delete ${ids.join(',')}`;
          log.push(label);
          await mutate(label, { type: 'deleteRows', rowids: ids }, () => { model = model.filter(x => !ids.includes(x.id)); });
        } else if (r < 0.65) {
          label = 'undo';
          log.push(label);
          p.clearMessages();
          await p.send({ type: 'undo' });
          expect(p.last('error')?.message, `undo\n${log.join('\n')}`).toBeUndefined();
          if (undo.length) { redo.push(clone(model)); model = undo.pop()!; }
        } else if (r < 0.71) {
          label = 'redo';
          log.push(label);
          p.clearMessages();
          await p.send({ type: 'redo' });
          expect(p.last('error')?.message, `redo\n${log.join('\n')}`).toBeUndefined();
          if (redo.length) { undo.push(clone(model)); model = redo.pop()!; }
        } else if (r < 0.80) {
          const col = Math.floor(rand() * HEADER.length);
          const direction = pick(['asc', 'desc', 'none'] as const);
          label = `sort ${HEADER[col]} ${direction}`;
          log.push(label);
          view.sort = { columnIndex: direction === 'none' ? -1 : col, direction };
          await p.send({ type: 'sort', columnIndex: view.sort.columnIndex, direction });
          viewChanged = true;
        } else if (r < 0.87) {
          const col = Math.floor(rand() * HEADER.length);
          const present = (await engine.query(
            `SELECT DISTINCT CAST("${HEADER[col]}" AS VARCHAR) AS v FROM "${table}" WHERE "${HEADER[col]}" IS NOT NULL ORDER BY v`
          )).rows.map(row => row[0]).filter(v => v !== '');
          const values = rand() < 0.25 || present.length === 0 ? [] : [...new Set([pick(present), pick(present)])];
          label = `filter ${HEADER[col]} in ${JSON.stringify(values)}`;
          log.push(label);
          view.filters = values.length ? { [col]: values } : {};
          await p.send({ type: 'setFilters', filters: view.filters });
          viewChanged = true;
        } else if (r < 0.92) {
          const cell = model.length && rand() < 0.8 ? pick(pick(model).values) : '';
          const term = cell.slice(0, 1 + Math.floor(rand() * 3));
          label = `search ${JSON.stringify(term)}`;
          log.push(label);
          view.search = term;
          await p.send({ type: 'search', term });
          viewChanged = true;
        } else if (r < 0.95) {
          label = 'stop';
          log.push(label);
          p.clearMessages();
          await p.send({ type: 'cancelQuery' });
          await vi.waitFor(() => expect(p.last('dataPage')).toBeDefined(), { timeout: 25_000, interval: 50 });
          const saved = await readFile();
          const reloaded = await engine.query(
            `SELECT "__duckcsv_row_id", ${HEADER.map(h => `coalesce(CAST("${h}" AS VARCHAR), '')`).join(', ')} FROM "${table}" ORDER BY "__duckcsv_row_pos"`
          );
          expect(reloaded.rows.map(r => r.slice(1)), `stop: reloaded as saved\n${log.join('\n')}`).toEqual(saved);
          model = reloaded.rows.map(r => ({ id: Number(r[0]), values: r.slice(1) }));
          nextId = Math.max(-1, ...model.map(x => x.id)) + 1;
          undo.length = 0;
          redo = [];
          viewChanged = true;
        } else {
          label = 'save';
          log.push(label);
          p.clearMessages();
          await p.send({ type: 'save' });
          expect(p.last('error')?.message, `save\n${log.join('\n')}`).toBeUndefined();
          expect(p.last('saveFailed')?.message, `save\n${log.join('\n')}`).toBeUndefined();
          expect(await readFile(), `save: file\n${log.join('\n')}`).toEqual(model.map(x => x.values));
        }
        const rebuilt = label === 'stop' || JSON.stringify(view) !== viewBefore;
        if (label) { await check(`step ${step} (${label})`, viewChanged && rebuilt); }
      }
    });
  }
});
