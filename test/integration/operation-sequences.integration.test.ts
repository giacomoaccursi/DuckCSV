/**
 * Integration tests: random sequences of user operations on a preview,
 * checked against a model of what the file should contain.
 *
 * Operations: edit (awkward values, text into numbers), append, insert
 * above/below, delete one or several rows or a block of them, undo, redo,
 * sort, filter, search — also typed one letter at a time and shortened with
 * Backspace (a longer term searches the previous result, a shorter one takes
 * the view kept for it) —, clearing them, Save, Stop (the engine restarts: the
 * file is reloaded as last saved, unsaved edits are lost). After every step:
 *  1. the table, in file order, equals the model;
 *  2. every row the grid shows is a live row, once, with its current values;
 *  3. right after the sort / filter / search changed, the grid is exactly
 *     what SQL computes for that view (edits leave rows where they are until
 *     then, by design);
 *  4. after every Save, the file (parsed independently) equals the model.
 *
 * Real CsvPreviewPanel (fake webview) + real DuckDB worker.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';
import { quoteCsvField } from '../../src/shared/csvUtils';

vi.setConfig({ testTimeout: 120_000 });

const extUri = vscode.Uri.file('/fake-extension');
const HEADER = ['id', 'name', 'amount', 'note'];
const PAGE = 7; // small pages: every check crosses page boundaries

/** Values typed into cells: separators, quotes, line breaks, text into numbers... */
const VALUES = ['x', '', '42', '-7', '3.5', 'a,b', 'say "hi"', 'two\nlines', '#tag', ' sp ', 'Ünïcode', "O'Brien",
  'NULL', '9007199254740993', '0', 'Bob', '10'];

interface Row { id: number; values: string[] }

/**
 * The same value as DuckDB shows it: in a floating-point column a whole
 * number is shown with ".0" (42 → 42.0). Anything else (3.5 → 4) still differs.
 */
const canon = (v: string) => (/^-?\d+\.0$/.test(v) ? v.slice(0, -2) : v);
const canonRows = (rows: string[][]) => rows.map(r => r.map(canon));
const canonModel = (m: Row[]) => m.map(r => ({ id: r.id, values: r.values.map(canon) }));

/** Minimal RFC 4180 parser (independent of the code under test). */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; } else if (c === '"') { quoted = false; } else { field += c; }
    } else if (c === '"') { quoted = true; } else if (c === ',') { row.push(field); field = ''; } else if (c === '\n') {
      row.push(field); rows.push(row); row = []; field = '';
    } else { field += c; }
  }
  if (field !== '' || row.length > 0) { row.push(field); rows.push(row); }
  return rows;
}

describe('Random sequences of operations', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-sequences-'));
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

  // More seeds to hunt with: FUZZ_SEEDS=7,8,9 npx vitest run …
  const seeds = process.env.FUZZ_SEEDS ? process.env.FUZZ_SEEDS.split(',').map(Number) : [1, 2, 3, 4, 5, 6];
  for (const [seed, compactEveryStep] of [...seeds.map(s => [s, false] as const), ...seeds.slice(0, 3).map(s => [s, true] as const)]) {
    it(`seed ${seed}${compactEveryStep ? ', compacting after every step' : ''}: the file, the table and the grid always agree with the model`, async () => {
      let s = seed * 7919;
      const rand = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
      const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)];

      // ── The file and the model ──
      let model: Row[] = Array.from({ length: 12 }, (_, i) => ({
        id: i, values: [String(i + 1), pick(['Ann', 'Bob', 'Cy', 'Dee']), String((i * 37) % 50), pick(['', 'n', 'note'])],
      }));
      let nextId = model.length;
      let saved = model.map(r => [...r.values]); // the file's rows, as last saved
      const path = join(tmp, 'data.csv');
      writeFileSync(path, [HEADER, ...model.map(r => r.values)].map(r => r.map(v => quoteCsvField(v, ',')).join(',')).join('\n') + '\n');

      CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
      const p = created[created.length - 1];
      await p.send({ type: 'ready' });
      const table = p.last('dataPage').data.tableName as string;
      const manager = () => [...(CsvPreviewPanel as any).panels.values()][0].tableManager;

      const undo: Row[][] = [];
      let redo: Row[][] = [];
      const clone = (m: Row[]) => m.map(r => ({ id: r.id, values: [...r.values] }));
      const view = { sort: { columnIndex: -1, direction: 'none' as 'none' | 'asc' | 'desc' }, filters: {} as Record<number, string[]>, search: '' };
      const log: string[] = [];

      /** Every row of the grid, page by page, as the virtual scroller reads them. */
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

      /** The view computed directly in SQL (filters, search, sort, ties in file order). */
      async function expectedView(): Promise<number[]> {
        const q = (h: string) => `"${h}"`;
        const lit = (v: string) => `'${v.replace(/'/g, "''")}'`;
        const where: string[] = [];
        // Filter values compare as the column's current type (7 matches 7.0 once the column holds 3.5), text as text;
        // a column showing the file's own text ("42" in a DOUBLE column) compares and is searched as that text
        const types = new Map((await engine.query(`DESCRIBE "${table}"`)).rows.map(r => [r[0], r[1]]));
        const meta = manager().getTableMeta(table);
        const text = (c: number) => manager().shownTextOf(meta)?.(c, '') ?? `CAST(${q(HEADER[c])} AS VARCHAR)`;
        for (const [c, values] of Object.entries(view.filters)) {
          if (!values.length) { continue; }
          const col = q(HEADER[Number(c)]);
          const type = meta?.textColumns?.[Number(c)] ? 'VARCHAR' : types.get(HEADER[Number(c)]);
          where.push(type && type !== 'VARCHAR'
            ? `${col} IN (${values.map(v => `TRY_CAST(${lit(v)} AS ${type})`).join(', ')})`
            : `${text(Number(c))} IN (${values.map(lit).join(', ')})`);
        }
        if (view.search) {
          where.push(`(${HEADER.map((_, c) => `contains(lower(${text(c)}), lower(${lit(view.search)}))`).join(' OR ')})`);
        }
        const order = view.sort.direction === 'none' ? '' : `${q(HEADER[view.sort.columnIndex])} ${view.sort.direction.toUpperCase()} NULLS LAST, `;
        const r = await engine.query(
          `SELECT "__duckcsv_row_id" FROM "${table}" ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${order}"__duckcsv_row_pos"`
        );
        return r.rows.map(row => Number(row[0]));
      }

      async function check(step: string, viewChanged: boolean) {
        // 1. The table, in file order, equals the model
        const t = await engine.query(
          `SELECT "__duckcsv_row_id", ${HEADER.map(h => `coalesce(CAST("${h}" AS VARCHAR), '')`).join(', ')} FROM "${table}" ORDER BY "__duckcsv_row_pos"`
        );
        expect(canonModel(t.rows.map(r => ({ id: Number(r[0]), values: r.slice(1) }))), `${step}: table\n${log.join('\n')}`).toEqual(canonModel(model));
        // 2. The grid shows live rows, once each, with their current values
        const g = await grid();
        expect(new Set(g.rowids).size, `${step}: duplicate rows in the grid\n${log.join('\n')}`).toBe(g.rowids.length);
        const byId = new Map(model.map(r => [r.id, r.values]));
        g.rowids.forEach((id, i) => {
          expect(byId.get(id), `${step}: grid shows a removed row ${id}\n${log.join('\n')}`).toBeDefined();
          expect(g.rows[i].map(canon), `${step}: grid row ${id} has stale values\n${log.join('\n')}`).toEqual(byId.get(id)!.map(canon));
        });
        // 3. Right after the view changed, the grid is exactly the SQL view
        if (viewChanged) {
          expect(g.rowids, `${step}: grid != view\n${log.join('\n')}`).toEqual(await expectedView());
        }
      }

      /** A mutation through the panel: on success the model changes like `apply`. */
      async function mutate(label: string, msg: any, apply: () => void, refusedWhen = false) {
        p.clearMessages();
        await p.send(msg);
        const error = p.last('error');
        if (refusedWhen) {
          expect(error, `${label} should be refused`).toBeDefined();
          return;
        }
        expect(error, `${label}: ${error?.message}\n${log.join('\n')}`).toBeUndefined();
        undo.push(clone(model));
        if (undo.length > 100) { undo.shift(); } // CommandHistory keeps 100
        redo = [];
        apply();
      }

      const displayed = async () => (await grid());
      const viewIsFileOrder = () => view.sort.direction === 'none' && !view.search && Object.values(view.filters).every(v => v.length === 0);

      for (let step = 0; step < 160; step++) {
        const r = rand();
        let viewChanged = false;
        // Edits leave rows where they are; the view is rebuilt only when its sort/filter/search changes
        const viewBefore = JSON.stringify(view);
        let label = '';
        const g = await displayed();

        const extra = rand();
        if (extra < 0.10 && model.length > 0) {
          // Typing one more letter: taken from a value containing the term, so it often still matches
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
          // A block of rows as shown (shift-click): consecutive in the grid
          const from = Math.floor(rand() * g.rowids.length);
          const ids = g.rowids.slice(from, from + 2 + Math.floor(rand() * 6));
          label = `delete block ${ids.join(',')}`;
          log.push(label);
          await mutate(label, { type: 'deleteRows', rowids: ids }, () => { model = model.filter(x => !ids.includes(x.id)); });
        } else if (r < 0.30 && g.rowids.length > 0) {
          const i = Math.floor(rand() * g.rowids.length);
          const col = Math.floor(rand() * HEADER.length);
          const value = pick(VALUES);
          const id = g.rowids[i];
          label = `edit row ${id} ${HEADER[col]} = ${JSON.stringify(value)}`;
          log.push(label);
          await mutate(label, { type: 'editCell', rowid: id, columnIndex: col, value }, () => {
            model.find(x => x.id === id)!.values[col] = value;
          });
        } else if (r < 0.38) {
          label = 'append';
          log.push(label);
          const id = nextId++;
          await mutate(label, { type: 'addRow' }, () => { model.push({ id, values: HEADER.map(() => '') }); });
          // appending clears filters and search
          view.filters = {};
          view.search = '';
        } else if (r < 0.46 && g.rowids.length > 0) {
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
        } else if (r < 0.56 && g.rowids.length > 0) {
          const ids = rand() < 0.5 ? [pick(g.rowids)] : [...new Set(Array.from({ length: 1 + Math.floor(rand() * 4) }, () => pick(g.rowids)))];
          label = `delete ${ids.join(',')}`;
          log.push(label);
          await mutate(label, { type: 'deleteRows', rowids: ids }, () => { model = model.filter(x => !ids.includes(x.id)); });
        } else if (r < 0.66) {
          label = 'undo';
          log.push(label);
          p.clearMessages();
          await p.send({ type: 'undo' });
          expect(p.last('error')?.message, `undo\n${log.join('\n')}`).toBeUndefined();
          if (undo.length) { redo.push(clone(model)); model = undo.pop()!; }
        } else if (r < 0.72) {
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
          // As the filter dropdown offers them: the values as DuckDB shows them
          // As the filter dropdown offers them: the values as shown
          const shown = manager().shownTextOf(manager().getTableMeta(table))?.(col, '') ?? `CAST("${HEADER[col]}" AS VARCHAR)`;
          const present = (await engine.query(
            `SELECT DISTINCT ${shown} AS v FROM "${table}" WHERE "${HEADER[col]}" IS NOT NULL ORDER BY v`
          )).rows.map(row => row[0]).filter(v => v !== '');
          const values = rand() < 0.25 || present.length === 0 ? [] : [...new Set([pick(present), pick(present)])];
          label = `filter ${HEADER[col]} in ${JSON.stringify(values)}`;
          log.push(label);
          view.filters = values.length ? { [col]: values } : {};
          await p.send({ type: 'setFilters', filters: view.filters });
          viewChanged = true;
        } else if (r < 0.93) {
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
          // The panel reloads the file: rows get ids in file order again, history is gone
          await vi.waitFor(() => expect(p.last('dataPage')).toBeDefined(), { timeout: 25_000, interval: 50 });
          // Reloaded as DuckDB reads the saved file (a column with 3.5 and 42 becomes DOUBLE: 42.0)
          const reloaded = await engine.query(
            `SELECT "__duckcsv_row_id", ${HEADER.map(h => `coalesce(CAST("${h}" AS VARCHAR), '')`).join(', ')} FROM "${table}" ORDER BY "__duckcsv_row_pos"`
          );
          expect(reloaded.rows.map(r => Number(r[0])), `stop: ids in file order\n${log.join('\n')}`).toEqual(saved.map((_, i) => i));
          model = reloaded.rows.map(r => ({ id: Number(r[0]), values: r.slice(1) }));
          nextId = model.length;
          undo.length = 0;
          redo = [];
          viewChanged = true; // the view is rebuilt from scratch
        } else {
          label = 'save';
          log.push(label);
          p.clearMessages();
          await p.send({ type: 'save' });
          expect(p.last('error')?.message, `save\n${log.join('\n')}`).toBeUndefined();
          expect(p.last('saveFailed')?.message, `save\n${log.join('\n')}`).toBeUndefined();
          const file = parseCsv(readFileSync(path, 'utf8'));
          expect(canonRows(file), `save: file\n${log.join('\n')}`).toEqual(canonRows([HEADER, ...model.map(x => x.values)]));
          saved = model.map(x => [...x.values]);
        }
        if (compactEveryStep) {
          // As after opening a large file — whenever its rules allow (never with deleted rows)
          await [...(CsvPreviewPanel as any).panels.values()][0].tableManager.compactMemory(0);
        }
        const rebuilt = label === 'stop' || JSON.stringify(view) !== viewBefore;
        if (label) { await check(`step ${step} (${label})`, viewChanged && rebuilt); }
      }
    });
  }
});
