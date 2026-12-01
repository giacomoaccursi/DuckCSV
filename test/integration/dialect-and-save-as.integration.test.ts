/**
 * Integration tests:
 *  - Save As: the preview becomes the new file (like any editor), the original
 *    file is left as it was and no unsaved work is reported as saved.
 *  - CSV dialect: quoted fields round-trip; when the quoting of a file can't be
 *    read reliably (e.g. an unterminated quote), the user is told on load and
 *    asked before the source file is overwritten; the delimiter is detected
 *    with quotes taken into account.
 *
 * Real CsvPreviewPanel (fake webview) + real DuckDB worker + real files.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, fakeMemento, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryHistoryService } from '../../src/services/QueryHistoryService';
import { CsvPreviewPanel } from '../../src/panels/CsvPreviewPanel';
import { sqlPath } from '../helpers/sqlPath';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const extUri = vscode.Uri.file('/fake-extension');

describe('Save As and CSV dialect', () => {
  let engine: DuckDbEngine;
  let services: any;
  let created: FakeWebviewPanel[];
  let tmp: string;
  let warn: ReturnType<typeof vi.fn>;
  let answers: (string | undefined)[];

  beforeEach(() => {
    engine = createRealEngine();
    services = { engine, queryHistory: new QueryHistoryService(fakeMemento()) };
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-dialect-'));
    answers = [];
    warn = vi.fn(async (_m: string, ...rest: unknown[]) => ((rest[0] as any)?.modal ? answers.shift() : undefined));
    vi.spyOn(vscode.window as any, 'showWarningMessage').mockImplementation(warn as any);
    vi.spyOn(vscode.window as any, 'showErrorMessage').mockImplementation(async () => undefined);
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  // ─── Helpers ─────────────────────────────────────────────────────────────

  function file(name: string, content: string): string {
    const p = join(tmp, name);
    writeFileSync(p, content);
    return p;
  }

  async function open(path: string): Promise<FakeWebviewPanel> {
    const before = created.length;
    CsvPreviewPanel.createOrShow(extUri, services, vscode.Uri.file(path) as any, 1 as any);
    if (created.length === before) { return undefined as any; } // revealed an existing panel
    const p = created[created.length - 1];
    await p.send({ type: 'ready' });
    return p;
  }

  async function edit(p: FakeWebviewPanel, row: number, col: number, value: string) {
    const page = (await p.fetchPage(0, 50))!;
    await p.send({ type: 'editCell', rowid: page.rowids[row], columnIndex: col, value });
    expect(p.last('error')).toBeUndefined();
  }

  function chooseSaveAs(target: string, format: 'csv' | 'parquet' = 'csv') {
    vi.spyOn(vscode.window as any, 'showQuickPick').mockResolvedValue({ label: format, detail: format });
    vi.spyOn(vscode.window as any, 'showSaveDialog').mockResolvedValue(vscode.Uri.file(target));
  }

  const warnings = () => warn.mock.calls.map(c => String(c[0]));
  const modals = () => warn.mock.calls.filter(c => (c[1] as any)?.modal).map(c => String(c[0]));

  // ─── Save As ─────────────────────────────────────────────────────────────

  describe('Save As', () => {
    const ORIGINAL = 'id,name\n1,Alice\n2,Bob\n';

    it('the preview becomes the new file; later saves go there, the original is untouched', async () => {
      const path = file('people.csv', ORIGINAL);
      const copy = join(tmp, 'copy.csv');
      const p = await open(path);
      await edit(p, 0, 1, 'Zara');
      chooseSaveAs(copy);
      await p.send({ type: 'saveAs' });

      expect(p.title).toBe('copy.csv');
      expect(readFileSync(copy, 'utf8')).toBe('id,name\n1,Zara\n2,Bob\n');
      expect(readFileSync(path, 'utf8')).toBe(ORIGINAL);

      await edit(p, 1, 1, 'Ben');
      await p.send({ type: 'save' });
      expect(readFileSync(copy, 'utf8')).toBe('id,name\n1,Zara\n2,Ben\n');
      expect(readFileSync(path, 'utf8')).toBe(ORIGINAL);
    });

    it('opening the new file reveals the same preview; the original opens on its own', async () => {
      const path = file('people.csv', ORIGINAL);
      const copy = join(tmp, 'copy.csv');
      const p = await open(path);
      await edit(p, 0, 1, 'Zara');
      chooseSaveAs(copy);
      await p.send({ type: 'saveAs' });

      expect(await open(copy)).toBeUndefined(); // revealed, not created
      const original = await open(path);
      expect(original).toBeDefined();
      expect((await original.fetchPage(0, 10))!.rows).toEqual([['1', 'Alice'], ['2', 'Bob']]);
    });

    it('closing after Save As (no further edits) reports no lost changes', async () => {
      const path = file('people.csv', ORIGINAL);
      const p = await open(path);
      await edit(p, 0, 1, 'Zara');
      chooseSaveAs(join(tmp, 'copy.csv'));
      await p.send({ type: 'saveAs' });
      warn.mockClear();

      p.dispose();

      expect(warnings().filter(w => /unsaved/i.test(w))).toEqual([]);
    });

    it('changes on disk are now tracked on the new file', async () => {
      const path = file('people.csv', ORIGINAL);
      const copy = join(tmp, 'copy.csv');
      const p = await open(path);
      chooseSaveAs(copy);
      await p.send({ type: 'saveAs' });

      writeFileSync(copy, 'id,name\n1,Ann\n');
      const later = new Date(Date.now() + 60_000);
      utimesSync(copy, later, later);
      await p.setVisible(true);

      expect((await p.fetchPage(0, 10))!.rows).toEqual([['1', 'Ann']]);
    });

    it('Save As Parquet: the preview becomes the Parquet file and Save writes Parquet', async () => {
      const path = file('people.csv', ORIGINAL);
      const out = join(tmp, 'people.parquet');
      const p = await open(path);
      chooseSaveAs(out, 'parquet');
      await p.send({ type: 'saveAs' });
      expect(p.title).toBe('people.parquet');

      await edit(p, 0, 1, 'Zara');
      await p.send({ type: 'save' });

      const r = await engine.query(`SELECT CAST(id AS VARCHAR), name FROM read_parquet('${sqlPath(out)}') ORDER BY id`);
      expect(r.rows).toEqual([['1', 'Zara'], ['2', 'Bob']]);
      expect(readFileSync(path, 'utf8')).toBe(ORIGINAL);
    });

    it('to .tsv writes tabs, and later saves keep them', async () => {
      const path = file('people.csv', ORIGINAL);
      const out = join(tmp, 'people.tsv');
      const p = await open(path);
      chooseSaveAs(out);
      await p.send({ type: 'saveAs' });
      expect(readFileSync(out, 'utf8')).toBe('id\tname\n1\tAlice\n2\tBob\n');

      await edit(p, 0, 1, 'Zara');
      await p.send({ type: 'save' });
      expect(readFileSync(out, 'utf8')).toBe('id\tname\n1\tZara\n2\tBob\n');
    });

    it('a TSV saved as .csv writes commas', async () => {
      const path = file('people.tsv', 'id\tname\n1\tAlice\n');
      const out = join(tmp, 'people.csv');
      const p = await open(path);
      chooseSaveAs(out);
      await p.send({ type: 'saveAs' });
      expect(readFileSync(out, 'utf8')).toBe('id,name\n1,Alice\n');
    });

    it('a semicolon CSV saved as another .csv keeps semicolons', async () => {
      const path = file('semi.csv', 'id;name\n1;Alice\n');
      const out = join(tmp, 'copy.csv');
      const p = await open(path);
      chooseSaveAs(out);
      await p.send({ type: 'saveAs' });
      expect(readFileSync(out, 'utf8')).toBe('id;name\n1;Alice\n');
    });

    it('a cancelled Save As changes nothing', async () => {
      const path = file('people.csv', ORIGINAL);
      const p = await open(path);
      await edit(p, 0, 1, 'Zara');
      vi.spyOn(vscode.window as any, 'showQuickPick').mockResolvedValue(undefined);
      await p.send({ type: 'saveAs' });

      expect(p.title).toBe('● people.csv');
      expect(readFileSync(path, 'utf8')).toBe(ORIGINAL);
    });
  });

  // ─── CSV dialect ─────────────────────────────────────────────────────────

  describe('Save writes the file as it was laid out', () => {
    /** Open, write a cell back with the value it has (a real edit + Save), return the saved bytes. */
    async function saveUnchanged(name: string, content: string | Buffer): Promise<Buffer> {
      const path = join(tmp, name);
      writeFileSync(path, content);
      const p = await open(path);
      expect(p.last('error')).toBeUndefined();
      const page = (await p.fetchPage(0, 50))!;
      if (page.rowids.length > 0) { await edit(p, 0, 0, page.rows[0][0]); } else { p.title = '● x'; }
      await p.send({ type: 'save' });
      expect(p.last('error')).toBeUndefined();
      return readFileSync(path);
    }
    const same = async (name: string, content: string | Buffer) =>
      expect((await saveUnchanged(name, content)).toString('binary')).toBe(Buffer.from(content as any).toString('binary'));

    it('Windows line endings (CRLF) are kept', async () => {
      await same('crlf.csv', 'id,name\r\n1,Ann\r\n2,"Bob, jr"\r\n');
    });

    it('CRLF is kept also when the JavaScript writer is used (a value starts with #)', async () => {
      await same('crlf-hash.csv', 'id,name\r\n1,#Ann\r\n2,Bob\r\n');
    });

    it('a line break inside a quoted value stays as it was', async () => {
      await same('crlf-inside.csv', 'id,note\r\n1,"two\nlines"\r\n2,x\r\n');
    });

    it('the UTF-8 BOM is kept (Excel uses it to read accents)', async () => {
      await same('bom.csv', '﻿id,città\n1,Roma\n');
      await same('bom-hash.csv', '﻿id,città\n1,#Roma\n');
    });

    // Saving added one: the file changed ("No newline at end of file" in a diff)
    it('a file without a line break at the end gets none (both writers, CRLF, a header only)', async () => {
      await same('no-final.csv', 'id,name\n1,Ann\n2,Bob');
      await same('no-final-hash.csv', 'id,name\n1,#Ann\n2,Bob');
      await same('no-final-crlf.csv', 'id,name\r\n1,Ann\r\n2,"Bob\r\njr"');
      await same('no-final-empty-field.csv', 'id,name\n1,Ann\n2,');
      await same('no-final-header.csv', 'id,name');
    });

    it('a file ending with a line break still does', async () => {
      await same('final.csv', 'id,name\n1,Ann\n');
      await same('final-hash.csv', 'id,name\n1,#Ann\n');
    });

    it('an Excel-style file (BOM, CRLF, semicolons) is written back byte for byte', async () => {
      await same('excel.csv', '﻿id;città;importo\r\n1;Roma;10,5\r\n2;"Milano; centro";3\r\n');
    });

    it('duplicate and empty column names are written as in the file', async () => {
      const path = join(tmp, 'names.csv');
      writeFileSync(path, 'a,a,,b\n1,2,3,4\n');
      const p = await open(path);
      expect(p.last('dataPage').data.headers).toEqual(['a', 'a_1', 'column2', 'b']); // unique names for SQL
      await edit(p, 0, 3, '40');
      await p.send({ type: 'save' });
      expect(readFileSync(path, 'utf8')).toBe('a,a,,b\n1,2,3,40\n');
    });

    it('column names that need quotes are quoted like in a CSV', async () => {
      await same('quoted-names.csv', 'x,"x,y",x\n1,2,3\n');
    });

    it('a file without a header row does not get one', async () => {
      const path = join(tmp, 'noheader.csv');
      writeFileSync(path, '1,2\n3,4\n');
      const p = await open(path);
      await edit(p, 0, 1, '20');
      await p.send({ type: 'save' });
      expect(readFileSync(path, 'utf8')).toBe('1,20\n3,4\n');
    });

    it('an empty file stays empty', async () => {
      expect((await saveUnchanged('empty.csv', '')).length).toBe(0);
    });

    it('a failing save of a BOM file leaves it intact and no temporary files', async () => {
      const content = '\ufeffid,name\r\n1,Ann\r\n';
      const path = join(tmp, 'bom-fail.csv');
      writeFileSync(path, content);
      const p = await open(path);
      await edit(p, 0, 1, 'Zoe');
      const query = engine.query.bind(engine);
      vi.spyOn(engine, 'query').mockImplementation(async (sql: string) => {
        if (/^COPY \(/.test(sql)) { await query(sql); throw new Error('disk full'); } // after writing the rows
        return query(sql);
      });
      await p.send({ type: 'save' });
      expect(readFileSync(path, 'utf8')).toBe(content);
      expect(readdirSync(tmp).filter(f => f !== 'bom-fail.csv')).toEqual([]);
      expect(p.title.startsWith('●')).toBe(true);
    });

    it('Save As keeps the layout too', async () => {
      const path = join(tmp, 'win.csv');
      writeFileSync(path, '﻿a,a\r\n1,2\r\n');
      const p = await open(path);
      const target = join(tmp, 'copy.tsv');
      chooseSaveAs(target);
      await p.send({ type: 'saveAs' });
      expect(readFileSync(target, 'utf8')).toBe('﻿a\ta\r\n1\t2\r\n');
    });
  });

  describe('CSV dialect', () => {
    it('quoted fields (delimiter, quotes, newline inside) round-trip unchanged', async () => {
      const content = 'id,name,note\n1,"Rossi, Mario","say ""hi"""\n2,Bob,"line one\nline two"\n';
      const path = file('quoted.csv', content);
      const p = await open(path);
      expect((await p.fetchPage(0, 10))!.rows).toEqual([['1', 'Rossi, Mario', 'say "hi"'], ['2', 'Bob', 'line one\nline two']]);
      expect(warnings()).toEqual([]);

      await edit(p, 1, 1, 'Ben');
      await p.send({ type: 'save' });
      expect(readFileSync(path, 'utf8')).toBe('id,name,note\n1,"Rossi, Mario","say ""hi"""\n2,Ben,"line one\nline two"\n');
    });

    it('quotes inside unquoted fields are plain characters (no warning)', async () => {
      const content = 'id,item,size\n1,TV,55" screen\n2,"Desk, large",120cm\n';
      const path = file('inches.csv', content);
      const p = await open(path);
      expect((await p.fetchPage(0, 10))!.rows).toEqual([['1', 'TV', '55" screen'], ['2', 'Desk, large', '120cm']]);
      expect(warnings()).toEqual([]);
    });

    it('an unterminated quote: warned on load, with the line', async () => {
      const content = 'id,name,note\n1,Ann,ok\n2,Bob,"say ""hi"""\n3,"Carol,unterminated\n4,Dan,fine\n';
      await open(file('broken.csv', content));
      const w = warnings().find(m => /quot/i.test(m));
      expect(w).toBeDefined();
      expect(w).toMatch(/broken\.csv/);
      expect(w).toMatch(/line 4/);
    });

    it('an unterminated quote: "Show Line" opens the file at that line', async () => {
      const content = 'id,name,note\n1,Ann,ok\n2,Bob,"say ""hi"""\n3,"Carol,unterminated\n4,Dan,fine\n';
      const path = file('broken.csv', content);
      warn.mockImplementation(async (_m: string, ...rest: unknown[]) => ((rest[0] as any)?.modal ? undefined : 'Show Line'));
      const openDoc = vi.spyOn(vscode.workspace as any, 'openTextDocument');
      const showDoc = vi.spyOn(vscode.window as any, 'showTextDocument');

      await open(path);
      await vi.waitFor(() => expect(showDoc).toHaveBeenCalled());

      expect((openDoc.mock.calls[0][0] as any).fsPath).toBe(path);
      const options = showDoc.mock.calls[0][1] as any;
      expect(options.selection.start.line).toBe(3); // 0-based: line 4 of the file
      expect(options.preview).toBe(false);
    });

    it('the quote warning offers "Show Line" only when the line is known', async () => {
      await open(file('broken.csv', 'id,name,note\n1,Ann,ok\n2,Bob,"say ""hi"""\n3,"Carol,unterminated\n4,Dan,fine\n'));
      const call = warn.mock.calls.find(c => /quot/i.test(String(c[0])))!;
      expect(call.slice(1)).toEqual(['Show Line']);
    });

    it('an unterminated quote: saving over the file asks first; Cancel leaves it byte-identical', async () => {
      const content = 'id,name,note\n1,Ann,ok\n2,Bob,"say ""hi"""\n3,"Carol,unterminated\n4,Dan,fine\n';
      const path = file('broken.csv', content);
      const p = await open(path);
      await edit(p, 0, 1, 'Anna');
      answers.push('Cancel');

      await p.send({ type: 'save' });

      expect(modals().some(m => /quot/i.test(m))).toBe(true);
      expect(readFileSync(path, 'utf8')).toBe(content);
      expect(p.title.startsWith('●')).toBe(true);
    });

    it('an unterminated quote: "Save Anyway" saves', async () => {
      const content = 'id,name,note\n1,Ann,ok\n2,Bob,"say ""hi"""\n3,"Carol,unterminated\n4,Dan,fine\n';
      const path = file('broken.csv', content);
      const p = await open(path);
      await edit(p, 0, 1, 'Anna');
      answers.push('Save Anyway');

      await p.send({ type: 'save' });

      expect(readFileSync(path, 'utf8')).not.toBe(content);
      expect(readFileSync(path, 'utf8')).toMatch(/Anna/);
    });

    it('the delimiter is detected taking quotes into account', async () => {
      // The first line has more commas than semicolons, but inside quotes
      const path = file('semi.csv', '"a,b,c";"d"\n1;2\n3;4\n');
      const p = await open(path);
      expect(p.last('dataPage').data.headers).toEqual(['a,b,c', 'd']);
      await edit(p, 0, 1, '9');
      await p.send({ type: 'save' });
      expect(readFileSync(path, 'utf8')).toBe('a,b,c;d\n1;9\n3;4\n');
    });

    it('tab-separated files keep tabs', async () => {
      const path = file('data.tsv', 'id\tname\n1\t"Rossi\tMario"\n2\tBob\n');
      const p = await open(path);
      await edit(p, 1, 1, 'Ben');
      await p.send({ type: 'save' });
      expect(readFileSync(path, 'utf8')).toBe('id\tname\n1\t"Rossi\tMario"\n2\tBen\n');
    });
  });
});
