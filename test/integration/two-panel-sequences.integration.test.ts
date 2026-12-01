/**
 * Integration tests: random operations on two previews at once, on one
 * DuckDB engine, each checked against its own model after every step.
 *
 * What panels share — the engine, compacting the tables in memory (all of
 * them at once), the temporary tables keeping deleted rows for undo, a
 * restart (Stop in either panel reloads both) — must never let one panel's
 * operations touch the other's rows, views, kept views or history. After
 * every step, for BOTH panels: the table equals the model, the grid shows
 * live rows with their values, a grid whose view just changed is exactly
 * the SQL view, and a saved file equals the model. Compacting is forced
 * after every step (as for large files), whenever its rules allow.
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

vi.setConfig({ testTimeout: 240_000 });

const extUri = vscode.Uri.file('/fake-extension');
const HEADER = ['id', 'name', 'amount'];
const PAGE = 5;
const VALUES = ['x', '', '42', '-7', '3.5', 'a,b', 'say "hi"', 'Bob', 'Ann', '10', 'two\nlines'];

interface Row { id: number; values: string[] }
const canon = (v: string) => (/^-?\d+\.0$/.test(v) ? v.slice(0, -2) : v);
const canonModel = (m: Row[]) => m.map(r => ({ id: r.id, values: r.values.map(canon) }));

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

describe('Random operations on two panels sharing one engine', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-twopanels-'));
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
    it(`seed ${seed}: both panels always agree with their models`, async () => {
      let s = seed * 104729;
      const rand = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
      const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)];
      const log: string[] = [];

      interface Panel {
        name: string; path: string; p: FakeWebviewPanel; table: string; model: Row[]; saved: string[][]; nextId: number;
        undo: Row[][]; redo: Row[][]; view: { sort: { columnIndex: number; direction: 'none' | 'asc' | 'desc' }; filters: Record<number, string[]>; search: string };
      }
      const clone = (m: Row[]) => m.map(r => ({ id: r.id, values: [...r.values] }));

      async function openPanel(name: string): Promise<Panel> {
        const model: Row[] = Array.from({ length: 10 }, (_, i) => ({
          id: i, values: [String(i + 1), pick(['Ann', 'Bob', 'Cy']), String((i * 13) % 20)],
        }));
        const path = join(tmp, `${name}.csv`);
        writeFileSync(path, [HEADER, ...model.map(r => r.values)].map(r => r.map(v => quoteCsvField(v, ',')).join(',')).join('\n') + '\n');
        const before = created.length;
        CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
        expect(created.length).toBe(before + 1);
        const p = created[created.length - 1];
        await p.send({ type: 'ready' });
        return {
          name, path, p, table: p.last('dataPage').data.tableName, model, saved: model.map(r => [...r.values]), nextId: model.length,
          undo: [], redo: [], view: { sort: { columnIndex: -1, direction: 'none' }, filters: {}, search: '' },
        };
      }
      const panels = [await openPanel('left'), await openPanel('right')];
      const managerOf = (x: Panel) => [...(CsvPreviewPanel as any).panels.values()].find((panel: any) => panel.tableName === x.table).tableManager;
      expect(panels[0].table).not.toBe(panels[1].table);

      async function grid(x: Panel): Promise<{ rows: string[][]; rowids: number[] }> {
        const rows: string[][] = [];
        const rowids: number[] = [];
        for (let offset = 0; ; offset += PAGE) {
          const page = (await x.p.fetchPage(offset, PAGE))!;
          rows.push(...page.rows);
          rowids.push(...page.rowids);
          if (page.rows.length < PAGE) { break; }
        }
        return { rows, rowids };
      }

      async function expectedView(x: Panel): Promise<number[]> {
        const q = (h: string) => `"${h}"`;
        const lit = (v: string) => `'${v.replace(/'/g, "''")}'`;
        const types = new Map((await engine.query(`DESCRIBE "${x.table}"`)).rows.map(r => [r[0], r[1]]));
        // A column showing the file's own text compares and is searched as that text
        const meta = managerOf(x).getTableMeta(x.table);
        const text = (c: number) => managerOf(x).shownTextOf(meta)?.(c, '') ?? `CAST(${q(HEADER[c])} AS VARCHAR)`;
        const where: string[] = [];
        for (const [c, values] of Object.entries(x.view.filters)) {
          if (!values.length) { continue; }
          const type = meta?.textColumns?.[Number(c)] ? 'VARCHAR' : types.get(HEADER[Number(c)]);
          where.push(type && type !== 'VARCHAR'
            ? `${q(HEADER[Number(c)])} IN (${values.map(v => `TRY_CAST(${lit(v)} AS ${type})`).join(', ')})`
            : `${text(Number(c))} IN (${values.map(lit).join(', ')})`);
        }
        if (x.view.search) {
          where.push(`(${HEADER.map((_, c) => `contains(lower(${text(c)}), lower(${lit(x.view.search)}))`).join(' OR ')})`);
        }
        const order = x.view.sort.direction === 'none' ? '' : `${q(HEADER[x.view.sort.columnIndex])} ${x.view.sort.direction.toUpperCase()} NULLS LAST, `;
        const r = await engine.query(
          `SELECT "__duckcsv_row_id" FROM "${x.table}" ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${order}"__duckcsv_row_pos"`
        );
        return r.rows.map(row => Number(row[0]));
      }

      async function check(x: Panel, step: string, viewChanged: boolean) {
        const ctx = `${step} [${x.name}]\n${log.join('\n')}`;
        const t = await engine.query(
          `SELECT "__duckcsv_row_id", ${HEADER.map(h => `coalesce(CAST("${h}" AS VARCHAR), '')`).join(', ')} FROM "${x.table}" ORDER BY "__duckcsv_row_pos"`
        );
        expect(canonModel(t.rows.map(r => ({ id: Number(r[0]), values: r.slice(1) }))), `${ctx}: table`).toEqual(canonModel(x.model));
        const g = await grid(x);
        expect(new Set(g.rowids).size, `${ctx}: duplicate rows`).toBe(g.rowids.length);
        const byId = new Map(x.model.map(r => [r.id, r.values]));
        g.rowids.forEach((id, i) => {
          expect(byId.get(id), `${ctx}: grid shows a removed row ${id}`).toBeDefined();
          expect(g.rows[i].map(canon), `${ctx}: grid row ${id} has stale values`).toEqual(byId.get(id)!.map(canon));
        });
        if (viewChanged) {
          expect(g.rowids, `${ctx}: grid != view`).toEqual(await expectedView(x));
        }
      }

      async function mutate(x: Panel, label: string, msg: any, apply: () => void, refusedWhen = false) {
        x.p.clearMessages();
        await x.p.send(msg);
        const error = x.p.last('error');
        if (refusedWhen) {
          expect(error, `${label} should be refused\n${log.join('\n')}`).toBeDefined();
          return;
        }
        expect(error, `${label}: ${error?.message}\n${log.join('\n')}`).toBeUndefined();
        x.undo.push(clone(x.model));
        if (x.undo.length > 100) { x.undo.shift(); }
        x.redo = [];
        apply();
      }

      for (let step = 0; step < 200; step++) {
        const x = pick(panels);
        const r = rand();
        let label = '';
        let viewChanged = false;
        const viewBefore = JSON.stringify(x.view);
        const g = await grid(x);
        const fileOrder = x.view.sort.direction === 'none' && !x.view.search && Object.values(x.view.filters).every(v => v.length === 0);

        if (r < 0.22 && g.rowids.length > 0) {
          const id = pick(g.rowids);
          const col = Math.floor(rand() * HEADER.length);
          const value = pick(VALUES);
          label = `${x.name}: edit row ${id} ${HEADER[col]} = ${JSON.stringify(value)}`;
          log.push(label);
          await mutate(x, label, { type: 'editCell', rowid: id, columnIndex: col, value }, () => { x.model.find(m => m.id === id)!.values[col] = value; });
        } else if (r < 0.30) {
          label = `${x.name}: append`;
          log.push(label);
          const id = x.nextId++;
          await mutate(x, label, { type: 'addRow' }, () => { x.model.push({ id, values: HEADER.map(() => '') }); });
          x.view.filters = {};
          x.view.search = '';
        } else if (r < 0.37 && g.rowids.length > 0) {
          const target = pick(g.rowids);
          const where = pick(['above', 'below'] as const);
          label = `${x.name}: insert ${where} ${target}`;
          log.push(label);
          const id = fileOrder ? x.nextId++ : -1;
          await mutate(x, label, { type: 'addRowAt', rowid: target, position: where }, () => {
            const at = x.model.findIndex(m => m.id === target) + (where === 'below' ? 1 : 0);
            x.model.splice(at, 0, { id, values: HEADER.map(() => '') });
          }, !fileOrder);
        } else if (r < 0.47 && g.rowids.length > 0) {
          const from = Math.floor(rand() * g.rowids.length);
          const ids = rand() < 0.5 ? [g.rowids[from]] : g.rowids.slice(from, from + 2 + Math.floor(rand() * 4));
          label = `${x.name}: delete ${ids.join(',')}`;
          log.push(label);
          await mutate(x, label, { type: 'deleteRows', rowids: ids }, () => { x.model = x.model.filter(m => !ids.includes(m.id)); });
        } else if (r < 0.57) {
          label = `${x.name}: undo`;
          log.push(label);
          x.p.clearMessages();
          await x.p.send({ type: 'undo' });
          expect(x.p.last('error')?.message, `${label}\n${log.join('\n')}`).toBeUndefined();
          if (x.undo.length) { x.redo.push(clone(x.model)); x.model = x.undo.pop()!; }
        } else if (r < 0.63) {
          label = `${x.name}: redo`;
          log.push(label);
          x.p.clearMessages();
          await x.p.send({ type: 'redo' });
          expect(x.p.last('error')?.message, `${label}\n${log.join('\n')}`).toBeUndefined();
          if (x.redo.length) { x.undo.push(clone(x.model)); x.model = x.redo.pop()!; }
        } else if (r < 0.72) {
          const col = Math.floor(rand() * HEADER.length);
          const direction = pick(['asc', 'desc', 'none'] as const);
          label = `${x.name}: sort ${HEADER[col]} ${direction}`;
          log.push(label);
          x.view.sort = { columnIndex: direction === 'none' ? -1 : col, direction };
          await x.p.send({ type: 'sort', columnIndex: x.view.sort.columnIndex, direction });
          viewChanged = true;
        } else if (r < 0.77) {
          const col = Math.floor(rand() * HEADER.length);
          const shown = managerOf(x).shownTextOf(managerOf(x).getTableMeta(x.table))?.(col, '') ?? `CAST("${HEADER[col]}" AS VARCHAR)`;
          const present = (await engine.query(
            `SELECT DISTINCT ${shown} AS v FROM "${x.table}" WHERE "${HEADER[col]}" IS NOT NULL ORDER BY v`
          )).rows.map(row => row[0]).filter(v => v !== '');
          const values = rand() < 0.3 || present.length === 0 ? [] : [pick(present)];
          label = `${x.name}: filter ${HEADER[col]} in ${JSON.stringify(values)}`;
          log.push(label);
          x.view.filters = values.length ? { [col]: values } : {};
          await x.p.send({ type: 'setFilters', filters: x.view.filters });
          viewChanged = true;
        } else if (r < 0.87) {
          // Typing, Backspace, or a new term
          const k = rand();
          const term = k < 0.4 && x.model.length ? x.view.search + (pick(pick(x.model).values)[0] ?? 'a')
            : k < 0.7 ? x.view.search.slice(0, -1)
              : (pick(pick(x.model)?.values ?? ['']) || '').slice(0, 2);
          label = `${x.name}: search ${JSON.stringify(term)}`;
          log.push(label);
          x.view.search = term;
          await x.p.send({ type: 'search', term });
          viewChanged = true;
        } else if (r < 0.90) {
          label = `${x.name}: stop (both panels reload)`;
          log.push(label);
          for (const y of panels) { y.p.clearMessages(); }
          await x.p.send({ type: 'cancelQuery' });
          for (const y of panels) {
            await vi.waitFor(() => expect(y.p.last('dataPage')).toBeDefined(), { timeout: 25_000, interval: 50 });
            const reloaded = await engine.query(
              `SELECT "__duckcsv_row_id", ${HEADER.map(h => `coalesce(CAST("${h}" AS VARCHAR), '')`).join(', ')} FROM "${y.table}" ORDER BY "__duckcsv_row_pos"`
            );
            expect(reloaded.rows.map(row => row.slice(1).map(canon)), `stop: ${y.name} reloaded as saved\n${log.join('\n')}`).toEqual(y.saved.map(v => v.map(canon)));
            y.model = reloaded.rows.map(row => ({ id: Number(row[0]), values: row.slice(1) }));
            y.nextId = y.model.length;
            y.undo = [];
            y.redo = [];
          }
        } else {
          label = `${x.name}: save`;
          log.push(label);
          x.p.clearMessages();
          await x.p.send({ type: 'save' });
          expect(x.p.last('error')?.message, `${label}\n${log.join('\n')}`).toBeUndefined();
          expect(x.p.last('saveFailed')?.message, `${label}\n${log.join('\n')}`).toBeUndefined();
          const file = parseCsv(readFileSync(x.path, 'utf8')).map(v => v.map(canon));
          expect(file, `${label}: file\n${log.join('\n')}`).toEqual([HEADER, ...x.model.map(m => m.values.map(canon))]);
          x.saved = x.model.map(m => [...m.values]);
        }

        // As after opening a large file: compact whenever the rules allow (never with deleted rows)
        await [...(CsvPreviewPanel as any).panels.values()][step % 2].tableManager.compactMemory(0);

        const stopped = label.includes('stop');
        for (const y of panels) {
          const changed = stopped || (y === x && viewChanged && JSON.stringify(x.view) !== viewBefore);
          await check(y, `step ${step} (${label})`, changed);
        }
      }
    });
  }
});
