/**
 * Integration tests: saving never corrupts or silently loses data.
 *
 *  7. Save is atomic: a failure (query error, read-only file, unwritable
 *     folder) leaves the original file byte-for-byte intact, is reported, and
 *     leaves no temporary file. Permissions and symlinks are preserved.
 *  6. External changes: unsaved edits are never discarded without asking, a
 *     Save over a file changed on disk asks first, and undo after a reload
 *     can't touch the reloaded data.
 *  8. Rows that can't be read are reported on load, and saving over the
 *     source file (which would remove them) asks first.
 *
 * Real CsvPreviewPanel (fake webview) + real DuckDB worker + real files.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync,
  symlinkSync, utimesSync, writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';
import { CsvWorkspacePanel } from '../../src/panels/CsvWorkspacePanel';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const extUri = vscode.Uri.file('/fake-extension');
const CONTENT = 'id,name\n1,Alice\n2,Bob\n';
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
// Windows has no POSIX permissions: only a read-only flag (chmod 0o444), no folder permissions
const isWindows = process.platform === 'win32';

describe('Save safety', () => {
  let engine: DuckDbEngine;
  let services: any;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let warn: ReturnType<typeof vi.fn>;
  let error: ReturnType<typeof vi.fn>;
  /** Answer the next modal warnings with these choices (undefined = dismissed). */
  let answers: (string | undefined)[];

  beforeEach(() => {
    engine = createRealEngine();
    services = { engine, queryHistory: new QueryHistoryService(fakeMemento()) };
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-save-'));
    answers = [];
    warn = vi.fn(async (_msg: string, ...rest: unknown[]) => {
      const modal = typeof rest[0] === 'object' && rest[0] !== null && (rest[0] as any).modal;
      return modal ? answers.shift() : undefined;
    });
    error = vi.fn(async () => undefined);
    vi.spyOn(vscode.window as any, 'showWarningMessage').mockImplementation(warn as any);
    vi.spyOn(vscode.window as any, 'showErrorMessage').mockImplementation(error as any);
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    // Make everything removable again
    for (const f of readdirSync(tmp, { recursive: true }) as string[]) { try { chmodSync(join(tmp, f), 0o755); } catch { /* ignore */ } }
    chmodSync(tmp, 0o755);
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  // ─── Helpers ─────────────────────────────────────────────────────────────

  function file(name: string, content = CONTENT): string {
    const p = join(tmp, name);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, content);
    return p;
  }

  async function open(path: string): Promise<FakeWebviewPanel> {
    CsvPreviewPanel.createOrShow(extUri, services, vscode.Uri.file(path) as any, 1 as any);
    const p = created[created.length - 1];
    await p.send({ type: 'ready' });
    return p;
  }

  async function editFirstName(p: FakeWebviewPanel, value: string) {
    const page = (await p.fetchPage(0, 10))!;
    await p.send({ type: 'editCell', rowid: page.rowids[0], columnIndex: 1, value });
    expect(p.last('error')).toBeUndefined();
  }

  /** Change the file behind the panel's back (with a later mtime). */
  function changeOnDisk(path: string, content: string) {
    writeFileSync(path, content);
    const later = new Date(Date.now() + 60_000);
    utimesSync(path, later, later);
  }

  const leftovers = (dir = tmp) => readdirSync(dir).filter(f => f.includes('duckcsv') || f.endsWith('.tmp'));
  const warnings = () => warn.mock.calls.map(c => String(c[0]));
  const errors = () => [...error.mock.calls.map(c => String(c[0])), ...created.flatMap(p => p.ofType('error').map((m: any) => m.message))];

  // ─── 7. Atomic save ──────────────────────────────────────────────────────

  describe('7. atomic save', () => {
    it('a failure while writing leaves the original file intact and no temp file', async () => {
      const path = file('people.csv');
      const p = await open(path);
      await editFirstName(p, 'Zara');

      // Make the export fail while the file is being written (either writer)
      const original = engine.query.bind(engine);
      vi.spyOn(engine, 'query').mockImplementation(async (sql: string) => {
        if (/^COPY \(/.test(sql) || (/^SELECT CAST\(/.test(sql) && /LIMIT \d+ OFFSET/.test(sql))) { throw new Error('disk exploded'); }
        return original(sql);
      });
      await p.send({ type: 'save' });
      await new Promise(r => setTimeout(r, 200)); // let any pending file stream act

      expect(readFileSync(path, 'utf8')).toBe(CONTENT);
      expect(leftovers()).toEqual([]);
      expect(errors().join('\n')).toMatch(/disk exploded/);
      expect(p.title.startsWith('●')).toBe(true); // still dirty: nothing was saved
    });

    it.skipIf(isRoot)('a read-only file is not overwritten and the error is reported', async () => {
      const path = file('people.csv');
      const p = await open(path);
      await editFirstName(p, 'Zara');
      chmodSync(path, 0o444);

      await p.send({ type: 'save' });

      expect(readFileSync(path, 'utf8')).toBe(CONTENT);
      expect(statSync(path).mode & 0o777).toBe(0o444);
      expect(errors().join('\n')).toMatch(/read-only|permission|EACCES/i);
      expect(leftovers()).toEqual([]);
    });

    it.skipIf(isRoot || isWindows)('an unwritable folder leaves the file intact and the error is reported', async () => {
      const dir = join(tmp, 'locked');
      const path = file('locked/people.csv');
      const p = await open(path);
      await editFirstName(p, 'Zara');
      chmodSync(dir, 0o555);

      await p.send({ type: 'save' });

      chmodSync(dir, 0o755);
      expect(readFileSync(path, 'utf8')).toBe(CONTENT);
      expect(errors().length).toBeGreaterThan(0);
      expect(leftovers(dir)).toEqual([]);
    });

    it.skipIf(isWindows)('keeps the file permissions', async () => {
      const path = file('people.csv');
      chmodSync(path, 0o640);
      const p = await open(path);
      await editFirstName(p, 'Zara');
      await p.send({ type: 'save' });

      expect(readFileSync(path, 'utf8')).toBe('id,name\n1,Zara\n2,Bob\n');
      expect(statSync(path).mode & 0o777).toBe(0o640);
    });

    it('keeps the file owner and group', async () => {
      const path = file('people.csv');
      const before = statSync(path);
      const p = await open(path);
      await editFirstName(p, 'Zara');
      await p.send({ type: 'save' });
      const after = statSync(path);
      expect([after.uid, after.gid]).toEqual([before.uid, before.gid]);
    });

    it('saving through a symlink updates the target and keeps the link', async () => {
      const target = file('data/real.csv');
      const link = join(tmp, 'link.csv');
      symlinkSync(target, link);
      const p = await open(link);
      await editFirstName(p, 'Zara');
      await p.send({ type: 'save' });

      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readFileSync(target, 'utf8')).toBe('id,name\n1,Zara\n2,Bob\n');
      expect(leftovers(join(tmp, 'data'))).toEqual([]);
    });

    it('a successful save leaves no temporary files', async () => {
      const path = file('people.csv');
      const p = await open(path);
      await editFirstName(p, 'Zara');
      await p.send({ type: 'save' });
      expect(readFileSync(path, 'utf8')).toBe('id,name\n1,Zara\n2,Bob\n');
      expect(leftovers()).toEqual([]);
      expect(p.title.startsWith('●')).toBe(false);
    });

    it('nothing is thrown outside the save (no unhandled errors)', async () => {
      const unhandled: unknown[] = [];
      const onErr = (e: unknown) => unhandled.push(e);
      process.on('uncaughtException', onErr);
      process.on('unhandledRejection', onErr);
      try {
        const path = file('people.csv');
        const p = await open(path);
        await editFirstName(p, 'Zara');
        chmodSync(path, 0o444);
        await p.send({ type: 'save' });
        await new Promise(r => setTimeout(r, 100));
      } finally {
        process.off('uncaughtException', onErr);
        process.off('unhandledRejection', onErr);
      }
      expect(unhandled).toEqual([]);
    });
  });

  // ─── 6. External changes ─────────────────────────────────────────────────

  describe('6. file changed on disk', () => {
    it('without unsaved edits it reloads silently', async () => {
      const path = file('people.csv');
      const p = await open(path);
      changeOnDisk(path, 'id,name\n1,Ann\n');
      await p.setVisible(true);

      expect((await p.fetchPage(0, 10))!.rows).toEqual([['1', 'Ann']]);
      expect(warn.mock.calls.filter(c => (c[1] as any)?.modal)).toEqual([]);
    });

    it("with a query's result shown, the reloaded file is shown: the result was of the old data", async () => {
      // Kept, it showed the old rows; an edit through it went to the reloaded
      // row with that id, another one, whenever that cell held the same value
      const path = file('people.csv');
      const p = await open(path);
      const table = p.last('dataPage').data.tableName;
      await p.send({ type: 'executeQuery', sql: `SELECT name FROM "${table}" WHERE id = 2`, mode: 'inline' });
      expect(p.last('dataPage').data.isQueryResult).toBe(true);
      changeOnDisk(path, 'id,name\n7,Bob\n2,Zed\n');
      p.clearMessages();
      await p.setVisible(true);
      expect(p.last('dataPage').data.isQueryResult).toBeFalsy();
      expect((await p.fetchPage(0, 10))!.rows).toEqual([['7', 'Bob'], ['2', 'Zed']]);
    });

    it('with unsaved edits it asks; "Keep My Changes" keeps them', async () => {
      const path = file('people.csv');
      const p = await open(path);
      await editFirstName(p, 'Zara');
      changeOnDisk(path, 'id,name\n1,Ann\n');
      answers.push('Keep My Changes');

      await p.setVisible(true);

      expect(warnings().some(w => /changed on disk/i.test(w))).toBe(true);
      expect((await p.fetchPage(0, 10))!.rows).toEqual([['1', 'Zara'], ['2', 'Bob']]);
      expect(p.title.startsWith('●')).toBe(true);
    });

    it('with unsaved edits, "Reload" discards them and loads the file', async () => {
      const path = file('people.csv');
      const p = await open(path);
      await editFirstName(p, 'Zara');
      changeOnDisk(path, 'id,name\n1,Ann\n');
      answers.push('Reload from Disk');

      await p.setVisible(true);

      expect((await p.fetchPage(0, 10))!.rows).toEqual([['1', 'Ann']]);
      expect(p.title.startsWith('●')).toBe(false);
    });

    it('dismissing the question keeps the edits (never loses data)', async () => {
      const path = file('people.csv');
      const p = await open(path);
      await editFirstName(p, 'Zara');
      changeOnDisk(path, 'id,name\n1,Ann\n');
      answers.push(undefined);

      await p.setVisible(true);

      expect((await p.fetchPage(0, 10))!.rows).toEqual([['1', 'Zara'], ['2', 'Bob']]);
    });

    it('after keeping the edits it does not ask again until the file changes again', async () => {
      const path = file('people.csv');
      const p = await open(path);
      await editFirstName(p, 'Zara');
      changeOnDisk(path, 'id,name\n1,Ann\n');
      answers.push('Keep My Changes');
      await p.setVisible(true);
      const asked = warn.mock.calls.length;

      await p.setVisible(true);
      expect(warn.mock.calls.length).toBe(asked);
    });

    it('showing the tab again while a Save is writing does not take the save for a change on disk', async () => {
      const path = file('people.csv');
      const p = await open(path);
      await editFirstName(p, 'Zara');
      // Hold the save right after the file is written (a big file takes seconds)
      let release!: () => void;
      const held = new Promise<void>(r => { release = r; });
      let written!: () => void;
      const fileWritten = new Promise<void>(r => { written = r; });
      const { TableExporter } = await import('../../src/services/TableExporter');
      const exportAuto = TableExporter.prototype.exportAuto;
      vi.spyOn(TableExporter.prototype, 'exportAuto').mockImplementation(async function (this: any, ...args: any[]) {
        await exportAuto.apply(this, args as any);
        written();
        await held;
      });

      const saving = p.send({ type: 'save' });
      await fileWritten;
      const showing = p.setVisible(true); // the user comes back to the tab meanwhile
      await new Promise(r => setTimeout(r, 50));
      release();
      await Promise.all([saving, showing]);

      expect(warnings().filter(w => /changed on disk/i.test(w))).toEqual([]);
      expect(p.title.startsWith('●')).toBe(false);
      expect(readFileSync(path, 'utf8')).toBe('id,name\n1,Zara\n2,Bob\n');
      // ...and a real change after the save is still noticed
      changeOnDisk(path, 'id,name\n1,Ann\n');
      await p.setVisible(true);
      expect((await p.fetchPage(0, 10))!.rows).toEqual([['1', 'Ann']]);
    });

    it('Save over a file changed on disk asks before overwriting; Cancel keeps the disk version', async () => {
      const path = file('people.csv');
      const p = await open(path);
      await editFirstName(p, 'Zara');
      changeOnDisk(path, 'id,name\n1,Ann\n');
      answers.push('Cancel');

      await p.send({ type: 'save' });

      expect(warnings().some(w => /changed on disk/i.test(w))).toBe(true);
      expect(readFileSync(path, 'utf8')).toBe('id,name\n1,Ann\n');
      expect(p.title.startsWith('●')).toBe(true);
    });

    it('Save over a file changed on disk: "Overwrite" writes my version', async () => {
      const path = file('people.csv');
      const p = await open(path);
      await editFirstName(p, 'Zara');
      changeOnDisk(path, 'id,name\n1,Ann\n');
      answers.push('Overwrite');

      await p.send({ type: 'save' });

      expect(readFileSync(path, 'utf8')).toBe('id,name\n1,Zara\n2,Bob\n');
    });

    it('after a reload, undo cannot change the reloaded data', async () => {
      const path = file('people.csv');
      const p = await open(path);
      await editFirstName(p, 'Zara');
      await p.send({ type: 'save' });
      changeOnDisk(path, 'id,name\n1,Ann\n2,Ben\n');
      await p.setVisible(true); // not dirty → silent reload

      await p.send({ type: 'undo' });
      await p.send({ type: 'save' });

      expect(readFileSync(path, 'utf8')).toBe('id,name\n1,Ann\n2,Ben\n');
    });

    it('a normal Save does not ask (the file did not change on disk)', async () => {
      const path = file('people.csv');
      const p = await open(path);
      await editFirstName(p, 'Zara');
      await p.send({ type: 'save' });
      await editFirstName(p, 'Zoe');
      await p.send({ type: 'save' });

      expect(warn.mock.calls.filter(c => (c[1] as any)?.modal)).toEqual([]);
      expect(readFileSync(path, 'utf8')).toBe('id,name\n1,Zoe\n2,Bob\n');
    });
  });

  // ─── Save As ─────────────────────────────────────────────────────────────

  describe('Save As', () => {
    function chooseSaveAs(target: string, format: 'csv' | 'parquet' = 'csv') {
      vi.spyOn(vscode.window as any, 'showQuickPick').mockImplementation(async (items: any) => (items.some((i: any) => i.codec) ? items[0] : { label: format, detail: format }));
      vi.spyOn(vscode.window as any, 'showSaveDialog').mockResolvedValue(vscode.Uri.file(target));
    }

    it('to another file never asks and leaves the source untouched', async () => {
      const BAD = 'id,name\n1,Alice\n2,Bob,extra\n';
      const path = file('bad.csv', BAD);
      const p = await open(path);
      await editFirstName(p, 'Alicia');
      changeOnDisk(path, BAD); // also "changed on disk"
      const target = join(tmp, 'copy.csv');
      chooseSaveAs(target);

      await p.send({ type: 'saveAs' });

      expect(warn.mock.calls.filter(c => (c[1] as any)?.modal)).toEqual([]);
      expect(readFileSync(target, 'utf8')).toBe('id,name\n1,Alicia\n');
      expect(readFileSync(path, 'utf8')).toBe(BAD);
    });

    it('to the source file itself asks like Save', async () => {
      const BAD = 'id,name\n1,Alice\n2,Bob,extra\n';
      const path = file('bad.csv', BAD);
      const p = await open(path);
      await editFirstName(p, 'Alicia');
      chooseSaveAs(path);
      answers.push('Cancel');

      await p.send({ type: 'saveAs' });

      expect(warnings().some(m => /remove 1 row/i.test(m))).toBe(true);
      expect(readFileSync(path, 'utf8')).toBe(BAD);
    });

    it('as Parquet over an existing file is atomic too', async () => {
      const path = file('people.csv');
      const target = join(tmp, 'out.parquet');
      writeFileSync(target, 'previous parquet bytes');
      const p = await open(path);
      vi.spyOn(engine, 'writeParquet').mockRejectedValue(new Error('parquet failed'));
      chooseSaveAs(target, 'parquet');

      await p.send({ type: 'saveAs' });

      expect(readFileSync(target, 'utf8')).toBe('previous parquet bytes');
      expect(errors().join('\n')).toMatch(/parquet failed/);
      expect(leftovers()).toEqual([]);
    });

    it.skipIf(isRoot)('as Parquet over a read-only file is refused', async () => {
      const path = file('people.csv');
      const target = join(tmp, 'out.parquet');
      writeFileSync(target, 'previous parquet bytes');
      chmodSync(target, 0o444);
      const p = await open(path);
      chooseSaveAs(target, 'parquet');

      await p.send({ type: 'saveAs' });

      expect(readFileSync(target, 'utf8')).toBe('previous parquet bytes');
      expect(errors().join('\n')).toMatch(/read-only/);
    });
  });

  // ─── 8. Rows that can't be read ──────────────────────────────────────────

  describe('8. unreadable rows', () => {
    const BAD = 'id,name,amount\n1,Alice,10\n2,Bob,20\n3,Dan,40,extra\n4,Eve,50\n';

    it('are reported when the file is opened (count and line)', async () => {
      await open(file('bad.csv', BAD));
      const w = warnings().find(m => /could not be read/i.test(m));
      expect(w).toMatch(/1 row/);
      expect(w).toMatch(/line 4/);
      expect(w).toMatch(/bad\.csv/);
    });

    it('"Show Line" opens the file at the first unreadable line', async () => {
      const path = file('bad.csv', BAD);
      warn.mockImplementation(async (_m: string, ...rest: unknown[]) => ((rest[0] as any)?.modal ? undefined : 'Show Line'));
      const showDoc = vi.spyOn(vscode.window as any, 'showTextDocument');

      await open(path);
      await vi.waitFor(() => expect(showDoc).toHaveBeenCalled());

      expect((showDoc.mock.calls[0][1] as any).selection.start.line).toBe(3); // line 4
    });

    it('a clean file reports nothing', async () => {
      await open(file('good.csv'));
      expect(warnings().filter(m => /could not be read/i.test(m))).toEqual([]);
    });

    it('saving over the source asks first; Cancel leaves the file untouched', async () => {
      const path = file('bad.csv', BAD);
      const p = await open(path);
      await editFirstName(p, 'Alicia');
      answers.push('Cancel');

      await p.send({ type: 'save' });

      expect(warnings().some(m => /remove 1 row/i.test(m))).toBe(true);
      expect(readFileSync(path, 'utf8')).toBe(BAD);
      expect(p.title.startsWith('●')).toBe(true);
    });

    it('"Save Anyway" saves without the unreadable rows', async () => {
      const path = file('bad.csv', BAD);
      const p = await open(path);
      await editFirstName(p, 'Alicia');
      answers.push('Save Anyway');

      await p.send({ type: 'save' });

      expect(readFileSync(path, 'utf8')).toBe('id,name,amount\n1,Alicia,10\n2,Bob,20\n4,Eve,50\n');
    });

    it('after saving anyway, the next save does not ask again', async () => {
      const path = file('bad.csv', BAD);
      const p = await open(path);
      await editFirstName(p, 'Alicia');
      answers.push('Save Anyway');
      await p.send({ type: 'save' });
      const asked = warn.mock.calls.filter(c => (c[1] as any)?.modal).length;

      await editFirstName(p, 'Ali');
      await p.send({ type: 'save' });

      expect(warn.mock.calls.filter(c => (c[1] as any)?.modal).length).toBe(asked);
      expect(readFileSync(path, 'utf8')).toBe('id,name,amount\n1,Ali,10\n2,Bob,20\n4,Eve,50\n');
    });

    it('after the file is fixed on disk, nothing is reported and Save does not ask', async () => {
      const path = file('bad.csv', BAD);
      const p = await open(path);
      warn.mockClear();
      changeOnDisk(path, 'id,name,amount\n1,Alice,10\n');
      await p.setVisible(true); // not dirty → reload

      expect(warnings().filter(m => /could not be read/i.test(m))).toEqual([]);
      await editFirstName(p, 'Alicia');
      await p.send({ type: 'save' });
      expect(warn.mock.calls.filter(c => (c[1] as any)?.modal)).toEqual([]);
      expect(readFileSync(path, 'utf8')).toBe('id,name,amount\n1,Alicia,10\n');
    });

    it('the workspace reports them too', async () => {
      const path = file('bad.csv', BAD);
      CsvWorkspacePanel.createOrShow(extUri, services, vscode.Uri.file(path) as any);
      await created[created.length - 1].send({ type: 'ready' });
      expect(warnings().some(m => /could not be read/i.test(m) && /bad\.csv/.test(m))).toBe(true);
    });

    it('many unreadable rows: the message stays short', async () => {
      const lines = ['id,name', ...Array.from({ length: 50 }, (_, i) => (i % 2 ? `${i},ok` : `${i},bad,extra`))];
      await open(file('many.csv', lines.join('\n') + '\n'));
      const w = warnings().find(m => /could not be read/i.test(m))!;
      expect(w).toMatch(/25 rows/);
      expect(w.length).toBeLessThan(400);
    });
  });
});
