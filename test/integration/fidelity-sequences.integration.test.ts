/**
 * Integration tests: random sequences of operations on a CSV whose cells
 * DuckDB would write otherwise ("10.50", "31/12/2024", "yes"), checked
 * against the simplest model: every cell shows — and is saved as — exactly
 * the text the file or the user wrote. Whatever happens: edits (values that
 * fit the column's type and keep their text, values that make it text, values
 * that bring it back), undo, redo, deletes, inserts, sorting (by value),
 * filtering and searching (by text), Save, Stop (reloaded as saved).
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
const HEADER = ['id', 'price', 'day', 'flag', 'note'];
const PAGE = 6;
/** What people type into each column: fitting its type or not, written their way */
const VALUES = [
  ['5', '007', '-3', 'x', ''],
  ['2.50', '7', '1e3', '-0.5', '10.00', 'x', ''],
  ['31/01/2025', '2025-01-31', '01/01/2000', 'x', ''],
  ['yes', 'no', 'TRUE', 'false', 'maybe', ''],
  ['a,b', 'say "hi"', '', ' sp ', 'Bob'],
];

interface Row { id: number; values: string[] }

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

describe('Random sequences on a CSV that keeps its text', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-fidseq-'));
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
    it(`seed ${seed}: every cell shows and is saved exactly as written`, async () => {
      let s = seed * 15485863;
      const rand = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
      const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)];
      const log: string[] = [];

      let model: Row[] = Array.from({ length: 12 }, (_, i) => ({
        id: i,
        values: [String(i + 1), pick(['10.50', '3', '2.25', '0.10', '1e2']), `${String(1 + (i * 7) % 28).padStart(2, '0')}/0${1 + (i % 9)}/202${i % 5}`,
          pick(['yes', 'no']), pick(['', 'n', 'note'])],
      }));
      let nextId = model.length;
      const path = join(tmp, 'data.csv');
      const fileOf = (rows: string[][]) => [HEADER, ...rows].map(r => r.map(v => quoteCsvField(v, ',')).join(',')).join('\n') + '\n';
      writeFileSync(path, fileOf(model.map(r => r.values)));
      let saved = model.map(r => [...r.values]);

      CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
      const p = created[created.length - 1];
      await p.send({ type: 'ready' });
      const table = p.last('dataPage').data.tableName as string;
      const manager = () => [...(CsvPreviewPanel as any).panels.values()][0].tableManager;
      // The file was read with its types (the point: they still sort)
      expect(p.last('dataPage').data.columnTypes.slice(1, 4)).toEqual(['DOUBLE', 'DATE', 'BOOLEAN']);

      const undo: Row[][] = [];
      let redo: Row[][] = [];
      const clone = (m: Row[]) => m.map(r => ({ id: r.id, values: [...r.values] }));
      const view = { sort: { columnIndex: -1, direction: 'none' as 'none' | 'asc' | 'desc' }, filters: {} as Record<number, string[]>, search: '' };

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

      /** Rows of the view: filtered and searched by the text shown (the model), sorted by value */
      async function expectedView(): Promise<number[]> {
        let rows = model.filter(r => Object.entries(view.filters).every(([c, values]) => values.length === 0 || values.includes(r.values[Number(c)])));
        if (view.search) { rows = rows.filter(r => r.values.some(v => v.toLowerCase().includes(view.search.toLowerCase()))); }
        if (view.sort.direction === 'none') { return rows.map(r => r.id); }
        const c = `"${HEADER[view.sort.columnIndex]}"`;
        const order = (await engine.query(
          `SELECT "__duckcsv_row_id" FROM "${table}" ORDER BY ${c} ${view.sort.direction.toUpperCase()} NULLS LAST, "__duckcsv_row_pos"`
        )).rows.map(r => Number(r[0]));
        const kept = new Set(rows.map(r => r.id));
        return order.filter(id => kept.has(id));
      }

      async function check(step: string, viewChanged: boolean) {
        const ctx = `${step}\n${log.join('\n')}`;
        const meta = manager().getTableMeta(table);
        const text = (i: number) => manager().shownTextOf(meta)?.(i, '') ?? `CAST("${HEADER[i]}" AS VARCHAR)`;
        const t = await engine.query(
          `SELECT "__duckcsv_row_id", ${HEADER.map((_, i) => `coalesce(${text(i)}, '')`).join(', ')} FROM "${table}" ORDER BY "__duckcsv_row_pos"`
        );
        expect(t.rows.map(r => ({ id: Number(r[0]), values: r.slice(1) })), `${ctx}: table`).toEqual(model);
        const g = await grid();
        const byId = new Map(model.map(r => [r.id, r.values]));
        g.rowids.forEach((id, i) => {
          expect(byId.get(id), `${ctx}: grid shows a removed row ${id}`).toBeDefined();
          expect(g.rows[i], `${ctx}: grid row ${id}`).toEqual(byId.get(id));
        });
        if (viewChanged) {
          expect(g.rowids, `${ctx}: grid != view`).toEqual(await expectedView());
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

      for (let step = 0; step < 150; step++) {
        const r = rand();
        let label = '';
        let viewChanged = false;
        const viewBefore = JSON.stringify(view);
        const g = await grid();
        const fileOrder = view.sort.direction === 'none' && !view.search && Object.values(view.filters).every(v => v.length === 0);

        if (r < 0.35 && g.rowids.length > 0) {
          const id = pick(g.rowids);
          const c = Math.floor(rand() * HEADER.length);
          const value = pick(VALUES[c]);
          label = `edit row ${id} ${HEADER[c]} = ${JSON.stringify(value)}`;
          log.push(label);
          await mutate(label, { type: 'editCell', rowid: id, columnIndex: c, value }, () => { model.find(m => m.id === id)!.values[c] = value; });
        } else if (r < 0.40) {
          label = 'append';
          log.push(label);
          const id = nextId++;
          await mutate(label, { type: 'addRow' }, () => { model.push({ id, values: HEADER.map(() => '') }); });
          view.filters = {};
          view.search = '';
        } else if (r < 0.46 && g.rowids.length > 0) {
          const target = pick(g.rowids);
          const where = pick(['above', 'below'] as const);
          label = `insert ${where} ${target}`;
          log.push(label);
          const id = fileOrder ? nextId++ : -1;
          await mutate(label, { type: 'addRowAt', rowid: target, position: where }, () => {
            const at = model.findIndex(m => m.id === target) + (where === 'below' ? 1 : 0);
            model.splice(at, 0, { id, values: HEADER.map(() => '') });
          }, !fileOrder);
        } else if (r < 0.54 && g.rowids.length > 0) {
          const from = Math.floor(rand() * g.rowids.length);
          const ids = g.rowids.slice(from, from + 1 + Math.floor(rand() * 3));
          label = `delete ${ids.join(',')}`;
          log.push(label);
          await mutate(label, { type: 'deleteRows', rowids: ids }, () => { model = model.filter(m => !ids.includes(m.id)); });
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
          const c = Math.floor(rand() * HEADER.length);
          const direction = pick(['asc', 'desc', 'none'] as const);
          label = `sort ${HEADER[c]} ${direction}`;
          log.push(label);
          view.sort = { columnIndex: direction === 'none' ? -1 : c, direction };
          await p.send({ type: 'sort', columnIndex: view.sort.columnIndex, direction });
          viewChanged = true;
        } else if (r < 0.86) {
          const c = Math.floor(rand() * HEADER.length);
          // as the dropdown lists them: the text shown
          p.clearMessages();
          await p.send({ type: 'getColumnValues', columnIndex: c });
          const listed: string[] = p.last('columnValues')?.data?.values ?? [];
          // within the other filters and the search, as the dropdown lists them
          const within = model.filter(m => Object.entries(view.filters).every(([f, values]) => Number(f) === c || values.length === 0 || values.includes(m.values[Number(f)]))
            && (!view.search || m.values.some(v => v.toLowerCase().includes(view.search.toLowerCase()))));
          expect([...listed].sort(), `values of ${HEADER[c]}\n${log.join('\n')}`).toEqual([...new Set(within.map(m => m.values[c]).filter(v => v !== ''))].sort());
          const values = rand() < 0.3 || listed.length === 0 ? [] : [pick(listed)];
          label = `filter ${HEADER[c]} in ${JSON.stringify(values)}`;
          log.push(label);
          view.filters = values.length ? { [c]: values } : {};
          await p.send({ type: 'setFilters', filters: view.filters });
          viewChanged = true;
        } else if (r < 0.92) {
          const k = rand();
          const term = k < 0.5 && model.length ? (pick(pick(model).values) || 'e').slice(0, 1 + Math.floor(rand() * 3)) : view.search.slice(0, -1);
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
          // Reloaded as saved: every cell as the file writes it
          model = saved.map((values, i) => ({ id: i, values: [...values] }));
          nextId = model.length;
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
          const file = readFileSync(path, 'utf8');
          expect(parseCsv(file), `save: file\n${log.join('\n')}`).toEqual([HEADER, ...model.map(m => m.values)]);
          saved = model.map(m => [...m.values]);
        }
        const rebuilt = label === 'stop' || JSON.stringify(view) !== viewBefore;
        if (label) { await check(`step ${step} (${label})`, viewChanged && rebuilt); }
      }
    });
  }
});
