/**
 * Integration tests: panels sharing the same DuckDB engine must not interfere.
 *
 * Drives the real CsvPreviewPanel / CsvWorkspacePanel / QueryResultPanel through
 * fake webviews, on top of the real DuckDbEngine + worker (as in the extension,
 * where a single engine is shared by every panel).
 *
 *  A. Two files with the same name in different folders
 *  B. Workspace opened on a file that is open (with unsaved edits) in a preview
 *  C. DuckDB restarts (file changed on disk, Stop on a running query)
 *  D. View state / temp table names shared between panels
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { crashEngine, createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { TableManager } from '../../src/services/TableManager';
import { TableExporter } from '../../src/services/TableExporter';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';
import { CsvWorkspacePanel } from '../../src/panels/CsvWorkspacePanel';
import { QueryResultPanel } from '../../src/panels/QueryResultPanel';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/** Restarting the worker and reloading every panel: seconds when the machine is busy. */
const RECOVERY_TIMEOUT = 25_000;

const extUri = vscode.Uri.file('/fake-extension');

describe('Panels sharing one DuckDB engine', () => {
  let engine: DuckDbEngine;
  let services: any;
  let created: FakeWebviewPanel[];
  let tmp: string;

  beforeEach(() => {
    engine = createRealEngine();
    const tableManager = new TableManager(engine);
    // Same shape as the services built in extension.ts
    services = {
      engine,
      tableManager,
      tableExporter: new TableExporter(engine, tableManager),
      queryHistory: new QueryHistoryService(fakeMemento()),
    };
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-panels-'));
  });

  afterEach(async () => {
    for (const p of created) { p.dispose(); }
    try { await flush(engine); } catch { /* engine may be restarting */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  // ─── Helpers ─────────────────────────────────────────────────────────────

  function file(relPath: string, content: string): string {
    const full = join(tmp, relPath);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
    return full;
  }

  /** Rewrite a file and push its mtime forward so change detection always sees it. */
  function rewrite(path: string, content: string): void {
    writeFileSync(path, content);
    const future = new Date(Date.now() + 60_000);
    utimesSync(path, future, future);
  }

  async function openPreview(path: string): Promise<FakeWebviewPanel> {
    const before = created.length;
    CsvPreviewPanel.createOrShow(extUri, services, vscode.Uri.file(path) as any, 1 as any);
    expect(created.length).toBe(before + 1);
    const p = created[created.length - 1];
    await p.send({ type: 'ready' });
    expect(p.last('error')).toBeUndefined();
    return p;
  }

  async function openWorkspace(path: string): Promise<FakeWebviewPanel> {
    CsvWorkspacePanel.createOrShow(extUri, services, vscode.Uri.file(path) as any);
    const p = created[created.length - 1];
    await p.send({ type: 'ready' });
    expect(p.last('error')).toBeUndefined();
    return p;
  }

  function tableNameOf(p: FakeWebviewPanel): string {
    return p.last('dataPage').data.tableName ?? p.last('dataPage').data.fileName;
  }

  async function editCell(p: FakeWebviewPanel, rowid: number, columnIndex: number, value: string) {
    await p.send({ type: 'editCell', rowid, columnIndex, value });
    expect(p.last('error')).toBeUndefined();
    expect(p.last('cellEditConfirm')).toBeDefined();
  }

  // ─── A. Same file name in different folders ──────────────────────────────

  describe('A. two files with the same name in different folders', () => {
    it('each preview shows its own file', async () => {
      const f1 = file('sales/2024.csv', 'id,v\n1,from-sales\n');
      const f2 = file('backup/2024.csv', 'id,v\n1,from-backup\n');

      const p1 = await openPreview(f1);
      const p2 = await openPreview(f2);

      expect(await p1.fetchRows()).toEqual([['1', 'from-sales']]);
      expect(await p2.fetchRows()).toEqual([['1', 'from-backup']]);
      expect(tableNameOf(p1)).not.toBe(tableNameOf(p2));
    });

    it('Save in the first preview writes only its own data', async () => {
      const f1 = file('sales/2024.csv', 'id,v\n1,from-sales\n2,sales-row-2\n');
      const f2 = file('backup/2024.csv', 'id,v\n1,from-backup\n');

      const p1 = await openPreview(f1);
      await openPreview(f2);

      await editCell(p1, 0, 1, 'edited-sales');
      await p1.send({ type: 'save' });

      expect(readFileSync(f1, 'utf8')).toBe('id,v\n1,edited-sales\n2,sales-row-2\n');
      expect(readFileSync(f2, 'utf8')).toBe('id,v\n1,from-backup\n');
    });

    it('closing one preview does not break the other', async () => {
      const f1 = file('sales/2024.csv', 'id,v\n1,from-sales\n');
      const f2 = file('backup/2024.csv', 'id,v\n1,from-backup\n');

      const p1 = await openPreview(f1);
      const p2 = await openPreview(f2);
      p2.dispose();
      await flush(engine);

      expect(await p1.fetchRows()).toEqual([['1', 'from-sales']]);
    });

    it('reopening a closed preview with the same name works', async () => {
      const f1 = file('sales/2024.csv', 'id,v\n1,from-sales\n');
      const f2 = file('backup/2024.csv', 'id,v\n1,from-backup\n');

      const p1 = await openPreview(f1);
      const p2 = await openPreview(f2);
      p1.dispose();
      await flush(engine);
      const p1b = await openPreview(f1);

      expect(await p1b.fetchRows()).toEqual([['1', 'from-sales']]);
      expect(await p2.fetchRows()).toEqual([['1', 'from-backup']]);
    });
  });

  // ─── B. Workspace opened from a preview ──────────────────────────────────

  describe('B. workspace opened on a file open in a preview', () => {
    it('keeps the unsaved edits of the preview', async () => {
      const f = file('people.csv', 'id,name\n1,Alice\n2,Bob\n');
      const p = await openPreview(f);
      await editCell(p, 0, 1, 'Zara');

      await openWorkspace(f);

      expect((await p.fetchRows())![0]).toEqual(['1', 'Zara']);
      await p.send({ type: 'save' });
      expect(readFileSync(f, 'utf8')).toBe('id,name\n1,Zara\n2,Bob\n');
    });

    it('workspace shows the file content from disk', async () => {
      const f = file('people.csv', 'id,name\n1,Alice\n2,Bob\n');
      const p = await openPreview(f);
      await editCell(p, 0, 1, 'Zara');

      const ws = await openWorkspace(f);

      expect(await ws.fetchRows()).toEqual([['1', 'Alice'], ['2', 'Bob']]);
    });

    it('closing the workspace does not drop the preview table', async () => {
      const f = file('people.csv', 'id,name\n1,Alice\n2,Bob\n');
      const p = await openPreview(f);
      const ws = await openWorkspace(f);

      ws.dispose();
      await flush(engine);

      expect(await p.fetchRows()).toEqual([['1', 'Alice'], ['2', 'Bob']]);
      await p.send({ type: 'save' });
      expect(p.last('saved')).toBeDefined();
    });

    it('removing the table from the workspace does not drop the preview table', async () => {
      const f = file('people.csv', 'id,name\n1,Alice\n');
      const p = await openPreview(f);
      const ws = await openWorkspace(f);

      await ws.send({ type: 'removeTable', tableName: ws.last('tableList').tables[0].name });
      await flush(engine);

      expect(await p.fetchRows()).toEqual([['1', 'Alice']]);
    });
  });

  // ─── C. DuckDB restarts ──────────────────────────────────────────────────

  describe('C. file changes and Stop', () => {
    it('preview reload after an external change reads the new content', async () => {
      const f = file('people.csv', 'id,name\n1,Alice\n');
      const p = await openPreview(f);

      rewrite(f, 'id,name\n1,Alice\n2,Bob\n3,Carol\n');
      await p.setVisible(true);

      expect(await p.fetchRows()).toEqual([['1', 'Alice'], ['2', 'Bob'], ['3', 'Carol']]);
    });

    it('reload works for file names with glob characters', async () => {
      const f = file('report (1) [v2].csv', 'id,name\n1,old\n');
      const p = await openPreview(f);

      rewrite(f, 'id,name\n1,new\n');
      await p.setVisible(true);

      expect(await p.fetchRows()).toEqual([['1', 'new']]);
    });

    it('workspace reload of a changed file does not touch other panels', async () => {
      const a = file('a.csv', 'id,v\n1,a-original\n');
      const b = file('b.csv', 'id,v\n1,b-original\n');
      const p = await openPreview(a);
      await editCell(p, 0, 1, 'a-unsaved-edit');
      const ws = await openWorkspace(b);

      rewrite(b, 'id,v\n1,b-changed\n');
      await ws.setVisible(true);

      expect(await ws.fetchRows()).toEqual([['1', 'b-changed']]);
      expect(await p.fetchRows()).toEqual([['1', 'a-unsaved-edit']]);
    });

    it('after a Save in the preview, the workspace picks up the saved file and the preview keeps working', async () => {
      const f = file('people.csv', 'id,name\n1,Alice\n');
      const p = await openPreview(f);
      const ws = await openWorkspace(f);

      await editCell(p, 0, 1, 'Zara');
      await p.send({ type: 'save' });
      const future = new Date(Date.now() + 60_000);
      utimesSync(f, future, future);
      await ws.setVisible(true);

      expect(await ws.fetchRows()).toEqual([['1', 'Zara']]);
      expect(await p.fetchRows()).toEqual([['1', 'Zara']]);
      await editCell(p, 0, 1, 'Zoe');
      expect(await p.fetchRows()).toEqual([['1', 'Zoe']]);
    });

    it('Stop in one panel restores the tables of every other panel', async () => {
      const a = file('a.csv', 'id,v\n1,a\n');
      const b = file('b.csv', 'id,v\n1,b\n');
      const c = file('c.csv', 'id,v\n1,c\n');
      const p1 = await openPreview(a);
      const p2 = await openPreview(b);
      const ws = await openWorkspace(c);

      await p1.send({ type: 'cancelQuery' });

      await vi.waitFor(async () => {
        expect(await p1.fetchRows()).toEqual([['1', 'a']]);
        expect(await p2.fetchRows()).toEqual([['1', 'b']]);
        expect(await ws.fetchRows()).toEqual([['1', 'c']]);
      }, { timeout: RECOVERY_TIMEOUT, interval: 100 });
    });

    it('Stop in the workspace restores the previews too', async () => {
      const a = file('a.csv', 'id,v\n1,a\n');
      const c = file('c.csv', 'id,v\n1,c\n');
      const p = await openPreview(a);
      const ws = await openWorkspace(c);

      await ws.send({ type: 'cancelQuery' });

      await vi.waitFor(async () => {
        expect(await p.fetchRows()).toEqual([['1', 'a']]);
        expect(await ws.fetchRows()).toEqual([['1', 'c']]);
      }, { timeout: RECOVERY_TIMEOUT, interval: 100 });
    });

    it('Stop warns about unsaved edits lost in another preview', async () => {
      const warn = vi.spyOn(vscode.window, 'showWarningMessage');
      const a = file('a.csv', 'id,v\n1,a\n');
      const b = file('b.csv', 'id,v\n1,b\n');
      const p1 = await openPreview(a);
      const p2 = await openPreview(b);
      await editCell(p2, 0, 1, 'b-unsaved');

      p2.clearMessages();
      await p1.send({ type: 'cancelQuery' });

      // Warned, and no longer marked dirty, right away
      expect(warn.mock.calls.some(c => String(c[0]).includes('b.csv'))).toBe(true);
      expect(p2.title.startsWith('●')).toBe(false);

      // Then the reload completes with the file content from disk
      await vi.waitFor(() => {
        expect(p2.last('dataPage')?.data.isDirty).toBe(false);
      }, { timeout: RECOVERY_TIMEOUT, interval: 100 });
      expect(await p2.fetchRows()).toEqual([['1', 'b']]);
      expect(p2.title.startsWith('●')).toBe(false);

      // Undo history belonged to the lost data: undo must not resurrect the edit
      await p2.send({ type: 'undo' });
      expect(await p2.fetchRows()).toEqual([['1', 'b']]);
      expect(p2.title.startsWith('●')).toBe(false);
    });

    it('a worker crash restores every panel like Stop does', async () => {
      const a = file('a.csv', 'id,v\n1,a\n');
      const c = file('c.csv', 'id,v\n1,c\n');
      const p = await openPreview(a);
      const ws = await openWorkspace(c);

      await crashEngine(engine); // as a crash / running out of memory would

      await vi.waitFor(async () => {
        expect(await p.fetchRows()).toEqual([['1', 'a']]);
        expect(await ws.fetchRows()).toEqual([['1', 'c']]);
      }, { timeout: RECOVERY_TIMEOUT, interval: 100 });
    });

    it('after Stop the workspace keeps all its tables and the active one', async () => {
      const a = file('a.csv', 'id,v\n1,a\n');
      const b = file('b.csv', 'id,v\n1,b\n2,b2\n');
      const ws = await openWorkspace(a);
      await ws.send({ type: 'addTable', filePath: b });
      await ws.send({ type: 'switchTable', tableName: 'b' });
      expect(await ws.fetchRows()).toEqual([['1', 'b'], ['2', 'b2']]);

      ws.clearMessages();
      await ws.send({ type: 'cancelQuery' });

      await vi.waitFor(() => {
        expect(ws.last('tableList')?.tables.map((t: any) => t.name)).toEqual(['a', 'b']);
        expect(ws.last('dataPage')?.data.rows).toEqual([['1', 'b'], ['2', 'b2']]);
      }, { timeout: RECOVERY_TIMEOUT, interval: 100 });
      // Both tables are queryable again
      await ws.send({ type: 'executeQuery', sql: 'SELECT a.v, b.v FROM a JOIN b USING (id)', mode: 'inline' });
      expect(ws.last('queryError')).toBeUndefined();
      expect(await ws.fetchRows()).toEqual([['a', 'b']]);
    });

    it('Stop while an inline query is shown goes back to the table data', async () => {
      const a = file('a.csv', 'id,v\n1,a\n2,b\n');
      const p = await openPreview(a);
      await p.send({ type: 'executeQuery', sql: `SELECT v FROM "${tableNameOf(p)}" WHERE id = 2`, mode: 'inline' });
      expect(p.last('dataPage').data.isQueryResult).toBe(true);

      p.clearMessages();
      await p.send({ type: 'cancelQuery' });

      await vi.waitFor(() => {
        expect(p.last('dataPage')?.data.isQueryResult).toBe(false);
      }, { timeout: RECOVERY_TIMEOUT, interval: 100 });
      expect(await p.fetchRows()).toEqual([['1', 'a'], ['2', 'b']]);
      expect(p.last('error')).toBeUndefined();
    });

    it('a query result panel reports that its result is gone after a restart', async () => {
      const a = file('a.csv', 'id,v\n1,a\n');
      const p = await openPreview(a);
      await QueryResultPanel.open(extUri as any, engine, 'SELECT 42 AS answer');
      const qr = created[created.length - 1];
      await qr.send({ type: 'ready' });
      expect(await qr.fetchRows()).toEqual([['42']]);

      await p.send({ type: 'cancelQuery' });

      await vi.waitFor(() => {
        expect(qr.last('error')?.message).toMatch(/no longer available/i);
      }, { timeout: RECOVERY_TIMEOUT, interval: 100 });
    });
  });

  // ─── D. State shared between panels ──────────────────────────────────────

  describe('D. view state and temp tables', () => {
    it('deleting a row in one preview does not touch the sorted view of another', async () => {
      const a = file('a.csv', 'id,v\n1,a1\n2,a2\n3,a3\n');
      const b = file('b.csv', 'id,v\n1,b1\n2,b2\n3,b3\n');
      const p1 = await openPreview(a);
      const p2 = await openPreview(b);

      await p2.send({ type: 'sort', columnIndex: 0, direction: 'desc' });
      await p1.send({ type: 'deleteRow', rowid: 0 });

      expect(await p2.fetchRows()).toEqual([['3', 'b3'], ['2', 'b2'], ['1', 'b1']]);
      expect(await p1.fetchRows()).toEqual([['2', 'a2'], ['3', 'a3']]);
    });

    it('editing a cell in one preview does not touch the sorted view of another', async () => {
      const a = file('a.csv', 'id,v\n1,a1\n');
      const b = file('b.csv', 'id,v\n1,b1\n');
      const p1 = await openPreview(a);
      const p2 = await openPreview(b);

      await p2.send({ type: 'sort', columnIndex: 0, direction: 'asc' });
      await editCell(p1, 0, 1, 'a-edited');

      expect(await p2.fetchRows()).toEqual([['1', 'b1']]);
    });

    it('inline queries started in the same millisecond in two panels do not clash', async () => {
      const a = file('a.csv', 'id,v\n1,a\n');
      const b = file('b.csv', 'id,v\n1,b\n');
      const p1 = await openPreview(a);
      const p2 = await openPreview(b);
      const t1 = tableNameOf(p1);
      const t2 = tableNameOf(p2);

      const now = Date.now();
      const spy = vi.spyOn(Date, 'now').mockReturnValue(now);
      try {
        await p1.send({ type: 'executeQuery', sql: `SELECT * FROM "${t1}"`, mode: 'inline' });
        await p2.send({ type: 'executeQuery', sql: `SELECT * FROM "${t2}"`, mode: 'inline' });
        // Sorting forces a materialized view per panel (also named from Date.now)
        await p1.send({ type: 'sort', columnIndex: 0, direction: 'asc' });
        await p2.send({ type: 'sort', columnIndex: 0, direction: 'asc' });
      } finally {
        spy.mockRestore();
      }

      expect(p1.last('queryError')).toBeUndefined();
      expect(p2.last('queryError')).toBeUndefined();
      expect(await p1.fetchRows()).toEqual([['1', 'a']]);
      expect(await p2.fetchRows()).toEqual([['1', 'b']]);
    });
  });
});
