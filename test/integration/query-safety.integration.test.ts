/**
 * Integration tests: a query typed in the query bar can only read.
 *
 * The query runs as `CREATE TEMP TABLE … AS <query>`. DuckDB runs every
 * statement of a text separated by ";", so "SELECT 1; DROP TABLE people"
 * dropped the file's table (unsaved edits lost, the panel broken), silently.
 * Several statements are refused before anything runs; one statement that
 * isn't a query (DROP, UPDATE, COPY…) fails as a syntax error, as before.
 *
 * In the preview, the workspace and the side panel.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';
import { CsvWorkspacePanel } from '../../src/panels/CsvWorkspacePanel';
import { QueryResultPanel } from '../../src/panels/QueryResultPanel';
import { sqlPath } from '../helpers/sqlPath';

const extUri = vscode.Uri.file('/fake-extension');

describe('Queries can only read', () => {
  let engine: DuckDbEngine;
  let services: any;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let path: string;

  beforeEach(() => {
    engine = createRealEngine();
    services = { engine, queryHistory: new QueryHistoryService(fakeMemento()) };
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-query-safety-'));
    path = join(tmp, 'people.csv');
    writeFileSync(path, 'id,name\n1,Ann\n2,Bob\n');
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  async function openPreview(): Promise<FakeWebviewPanel> {
    CsvPreviewPanel.createOrShow(extUri, services, vscode.Uri.file(path) as any, 1 as any);
    const p = created[created.length - 1];
    await p.send({ type: 'ready' });
    return p;
  }

  /** The table still holds exactly these rows (id, name). */
  async function tableRows(table: string): Promise<string[][]> {
    const r = await engine.query(`SELECT CAST(id AS VARCHAR), name FROM "${table}" ORDER BY id`);
    return r.rows;
  }

  const MULTIPLE = (t: string) => [
    `SELECT 1; DROP TABLE ${t}`,
    `SELECT * FROM ${t}; DELETE FROM ${t}`,
    `SELECT * FROM ${t};UPDATE ${t} SET name = 'X'`,
    `SELECT 1); DROP TABLE ${t}; (SELECT 1`,
    `SELECT 1; SELECT 2`,
  ];

  describe('in the preview', () => {
    it('several statements are refused, nothing runs, unsaved edits are kept', async () => {
      const p = await openPreview();
      const t = p.last('dataPage').data.tableName;
      const page = (await p.fetchPage(0, 10))!;
      await p.send({ type: 'editCell', rowid: page.rowids[0], columnIndex: 1, value: 'Zara' }); // unsaved

      for (const sql of MULTIPLE(t)) {
        p.clearMessages();
        await p.send({ type: 'executeQuery', sql, mode: 'inline' });
        expect(p.last('queryError')?.message, sql).toMatch(/one statement at a time/i);
        expect(await tableRows(t), sql).toEqual([['1', 'Zara'], ['2', 'Bob']]);
      }
      // The panel still works and saves the edit
      expect((await p.fetchPage(0, 10))!.rows).toEqual([['1', 'Zara'], ['2', 'Bob']]);
      await p.send({ type: 'save' });
      expect(readFileSync(path, 'utf8')).toBe('id,name\n1,Zara\n2,Bob\n');
    });

    it('";" inside strings, quoted names and comments, or at the end, is fine', async () => {
      const p = await openPreview();
      const t = p.last('dataPage').data.tableName;
      for (const sql of [
        `SELECT name || ';' AS x FROM ${t} ORDER BY id`,
        `SELECT name AS "a;b" FROM ${t} ORDER BY id`,
        `SELECT name FROM ${t} -- ; DROP TABLE ${t}\nORDER BY id`,
        `SELECT name FROM ${t} /* ; DROP */ ORDER BY id`,
        `SELECT name FROM ${t} ORDER BY id;`,
        `SELECT name FROM ${t} ORDER BY id; -- done`,
      ]) {
        p.clearMessages();
        await p.send({ type: 'executeQuery', sql, mode: 'inline' });
        expect(p.last('queryError'), sql).toBeUndefined();
        expect((await p.fetchPage(0, 10))!.rows.length, sql).toBe(2);
        await p.send({ type: 'clearQuery' });
      }
      expect(await tableRows(t)).toEqual([['1', 'Ann'], ['2', 'Bob']]);
    });

    it('a single statement that is not a query changes nothing', async () => {
      const p = await openPreview();
      const t = p.last('dataPage').data.tableName;
      for (const sql of [`DROP TABLE ${t}`, `UPDATE ${t} SET name = 'X'`, `DELETE FROM ${t}`, `COPY ${t} TO '${sqlPath(join(tmp, 'leak.csv'))}'`]) {
        p.clearMessages();
        await p.send({ type: 'executeQuery', sql, mode: 'inline' });
        expect(p.last('queryError'), sql).toBeDefined();
      }
      expect(await tableRows(t)).toEqual([['1', 'Ann'], ['2', 'Bob']]);
      expect(existsSync(join(tmp, 'leak.csv'))).toBe(false);
    });

    it('PIVOT (several statements inside DuckDB, one written) still runs', async () => {
      const p = await openPreview();
      const t = p.last('dataPage').data.tableName;
      await p.send({ type: 'executeQuery', sql: `PIVOT ${t} ON name USING count(*)`, mode: 'inline' });
      expect(p.last('queryError')).toBeUndefined();
      expect(p.last('dataPage').data.headers).toEqual(['id', 'Ann', 'Bob']);
    });
  });

  it('in the workspace', async () => {
    CsvWorkspacePanel.createOrShow(extUri, services, vscode.Uri.file(path) as any);
    const ws = created[created.length - 1];
    await ws.send({ type: 'ready' });
    const t = ws.last('dataPage').data.fileName; // the workspace shows table names
    for (const sql of MULTIPLE(t)) {
      ws.clearMessages();
      await ws.send({ type: 'executeQuery', sql, mode: 'inline' });
      expect(ws.last('queryError')?.message, sql).toMatch(/one statement at a time/i);
      expect(await tableRows(t), sql).toEqual([['1', 'Ann'], ['2', 'Bob']]);
    }
  });

  it('in the side panel', async () => {
    const p = await openPreview();
    const t = p.last('dataPage').data.tableName;
    for (const sql of MULTIPLE(t)) {
      await QueryResultPanel.open(extUri as any, engine, sql);
      const html = created[created.length - 1].webview.html;
      expect(html, sql).toMatch(/one statement at a time/i);
      expect(await tableRows(t), sql).toEqual([['1', 'Ann'], ['2', 'Bob']]);
    }
  });
});
