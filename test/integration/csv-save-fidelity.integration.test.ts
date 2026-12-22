/**
 * Integration tests: saving a CSV after one edit changes that cell only — the
 * rest of the file is written as it was: how its values are quoted and
 * escaped, its blank lines. One case per way a file is written; each edits a
 * cell of its last row and says the file it expects.
 *
 * Real CsvPreviewPanel (fake webview) + real DuckDB, both writers (COPY, and
 * the JavaScript one a few files need).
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
import { TableExporter } from '../../src/services/TableExporter';
import { encodeCp1252 } from '../../src/shared/textEncoding';

const utf16le = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
const extUri = vscode.Uri.file('/fake-extension');

/**
 * `file`: the CSV; the cell of its last row (`column`) is set to `value` (or the row `deleteRow` is deleted);
 * `saved`: the file Save writes.
 */
interface Case { label: string; name?: string; file: string | Buffer; column?: number; value?: string; deleteRow?: number; saved: string | Buffer }

/** `count` records "i,ni" from `from`, one per line. */
const body = (count: number, delimiter = ',', from = 0) => Array.from({ length: count }, (_, i) => `${from + i}${delimiter}n${from + i}`).join('\n');

const CASES: Case[] = [
  {
    label: 'quotes escaped with a backslash (\\") stay so, and a backslash inside quotes is written twice as DuckDB reads it',
    file: 'id,txt\n1,"say \\"hi, you\\""\n2,"two\nlines \\" here"\n3,z\n',
    value: 'Z',
    saved: 'id,txt\n1,"say \\"hi, you\\""\n2,"two\nlines \\" here"\n3,z\n'.replace('3,z', 'Z,z'),
  },
  {
    label: 'the same through the JavaScript writer (a value starting with #)',
    file: 'id,txt\n1,"say \\"hi, you\\""\n2,#tag\n3,"c:\\\\dir, x"\n',
    value: 'Z',
    saved: 'id,txt\n1,"say \\"hi, you\\""\n2,#tag\nZ,"c:\\\\dir, x"\n',
  },
  {
    label: "a file quoted with ' (not \"): written so",
    file: "id;name\n1;'a;b'\n2;'it''s'\n3;c\n",
    value: 'Z',
    saved: "id;name\n1;'a;b'\n2;'it''s'\nZ;c\n",
  },
  {
    label: 'a blank line between two records stays; so do those before the first and after the last',
    file: 'id,name\n\n1,Ann\n\n\n2,Bob\n3,Cy\n\n',
    value: 'Z',
    saved: 'id,name\n\n1,Ann\n\n\n2,Bob\nZ,Cy\n\n',
  },
  {
    label: 'blank lines in a file with CRLF line breaks',
    file: 'id,name\r\n\r\n1,Ann\r\n\r\n2,Bob\r\n',
    value: 'Z',
    saved: 'id,name\r\n\r\n1,Ann\r\n\r\nZ,Bob\r\n',
  },
  {
    label: 'a blank line in a file without a final line break',
    file: 'id,name\n1,Ann\n\n2,Bob',
    value: 'Z',
    saved: 'id,name\n1,Ann\n\nZ,Bob',
  },
  {
    label: 'blank lines in a file with a line before its table',
    file: 'Report of sales;;\nid;name;x\n1;a;q\n\n2;b;q\n3;c;q\n',
    value: 'Z',
    saved: 'Report of sales;;\nid;name;x\n1;a;q\n\n2;b;q\nZ;c;q\n',
  },
  {
    label: 'a blank line inside a quoted value is no blank line',
    file: 'id,t\n1,"a\n\nb"\n2,x\n',
    value: 'Z',
    saved: 'id,t\n1,"a\n\nb"\nZ,x\n',
  },
  {
    label: 'a row deleted takes the blank lines before it along',
    file: 'id,name\n1,Ann\n\n\n2,Bob\n\n3,Cy\n',
    deleteRow: 1,
    saved: 'id,name\n1,Ann\n\n3,Cy\n',
  },
  {
    label: 'an empty "" field stays "", where the others of its column are empty and unquoted',
    file: 'id,name,note\n1,Ann,\n2,Bob,""\n3,Cy,x\n',
    value: 'Z',
    saved: 'id,name,note\n1,Ann,\n2,Bob,""\nZ,Cy,x\n',
  },
  {
    label: 'one value quoted among unquoted ones stays quoted; one that needs its quotes, too',
    file: 'id,name\n1,"Ann"\n2,Bob\n3,"Cy, Jr"\n4,"say ""hi"""\n',
    value: 'Z',
    saved: 'id,name\n1,"Ann"\n2,Bob\n3,"Cy, Jr"\nZ,"say ""hi"""\n',
  },
  {
    label: 'a quoted value edited stays quoted',
    file: 'id,name\n1,Ann\n2,"Bob"\n',
    column: 1,
    value: 'Robert',
    saved: 'id,name\n1,Ann\n2,"Robert"\n',
  },
  {
    label: 'a column quoted by the file: its unquoted values and empty fields stay unquoted',
    file: '"id","name","note"\n"1","Ann",""\n"2",Bob,\n"3","Cy","x"\n',
    value: 'Z',
    saved: '"id","name","note"\n"1","Ann",""\n"2",Bob,\n"Z","Cy","x"\n',
  },
  {
    label: 'quoting unlike its column together with blank lines and a backslash escape',
    file: 'id,txt\n1,"a \\"q\\""\n\n2,"plain"\n3,x\n',
    value: 'Z',
    saved: 'id,txt\n1,"a \\"q\\""\n\n2,"plain"\nZ,x\n',
  },
  {
    label: 'a Windows-1252 file: its blank lines and quoting stay, in its encoding',
    file: encodeCp1252('id;nome;note\n1;"Nicolò";\n\n2;Forlì;""\n3;x;y\n'),
    value: 'Z',
    saved: encodeCp1252('id;nome;note\n1;"Nicolò";\n\n2;Forlì;""\nZ;x;y\n'),
  },
  {
    label: 'a UTF-16 file: the same',
    file: utf16le('id,name\r\n1,"Nicolò"\r\n\r\n2,x\r\n3,y\r\n'),
    value: 'Z',
    saved: utf16le('id,name\r\n1,"Nicolò"\r\n\r\n2,x\r\nZ,y\r\n'),
  },
  {
    label: 'a comment line at the top stays (it has as many fields as the table: DuckDB drops it silently)',
    file: `# made by a tool, with notes\nid,name\n${body(40)}\n`,
    value: 'Z',
    saved: `# made by a tool, with notes\nid,name\n${body(40).replace(/\n39,n39$/, '\nZ,n39')}\n`,
  },
  {
    label: 'comment lines at the top of a file of semicolons, and a blank line after them',
    file: `# exported;by x\n# second;line\n\nid;name\n${body(25, ';')}\n`,
    value: 'Z',
    saved: `# exported;by x\n# second;line\n\nid;name\n${body(25, ';').replace(/\n24;n24$/, '\nZ;n24')}\n`,
  },
  {
    label: 'comment lines at the top, over a header they are not: the header is the one under them',
    file: `# made by a tool\n# second line\nid,name,amount\n${body(30, ',').replace(/(\d+),(n\d+)/g, '$1,$2,$1')}\n`,
    value: 'Z',
    saved: `# made by a tool\n# second line\nid,name,amount\n${body(30, ',').replace(/(\d+),(n\d+)/g, '$1,$2,$1').replace(/\n29,n29,29$/, '\nZ,n29,29')}\n`,
  },
  {
    label: 'comment lines at the top of a file of semicolons',
    file: `# made by a tool\n# second line\nid;name;amount\n${body(30, ';').replace(/(\d+);(n\d+)/g, '$1;$2;$1')}\n`,
    value: 'Z',
    saved: `# made by a tool\n# second line\nid;name;amount\n${body(30, ';').replace(/(\d+);(n\d+)/g, '$1;$2;$1').replace(/\n29;n29;29$/, '\nZ;n29;29')}\n`,
  },
  {
    label: 'a field with a quote in it, unquoted (5" pipe), is written as it is; edited to start with a quote, it is quoted',
    file: 'id,size\n1,5" pipe\n2,x\n',
    value: 'Z',
    saved: 'id,size\n1,5" pipe\nZ,x\n',
  },
  {
    label: 'a field unquoted with a quote in it, edited: still as it is',
    file: 'id,size\n1,x\n2,5" pipe\n',
    column: 1,
    value: '6" pipe',
    saved: 'id,size\n1,x\n2,6" pipe\n',
  },
  {
    label: 'the same edited to start with a quote: quoted, or it could not be read back',
    file: 'id,size\n1,x\n2,5" pipe\n',
    column: 1,
    value: '"6" pipe',
    saved: 'id,size\n1,x\n2,"""6"" pipe"\n',
  },
  {
    label: 'a blank line before the header stays',
    file: '\nid,name\n1,Ann\n2,Bob\n',
    value: 'Z',
    saved: '\nid,name\n1,Ann\nZ,Bob\n',
  },
  {
    label: 'a backslash where nothing is escaped is left alone',
    file: 'id,path\n1,c:\\dir\\file\n2,plain\n',
    value: 'X',
    saved: 'id,path\n1,c:\\dir\\file\nX,plain\n',
  },
];

describe('Saving a CSV changes only what was edited', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];
  let tmp: string;

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-savefid-'));
    vi.spyOn(vscode.window as any, 'showWarningMessage').mockImplementation(async () => undefined);
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  async function open(path: string): Promise<FakeWebviewPanel> {
    CsvPreviewPanel.createOrShow(extUri, { engine, queryHistory: new QueryHistoryService(fakeMemento()) } as any, vscode.Uri.file(path) as any, 1 as any);
    const panel = created[created.length - 1];
    await panel.send({ type: 'ready' });
    expect(panel.last('error')).toBeUndefined();
    return panel;
  }

  it('the cells follow their column when another is deleted before it', async () => {
    const path = join(tmp, 'cols.csv');
    writeFileSync(path, 'id,name,city\n1,Ann,Rome\n2,"Bob",Bari\n');
    const panel = await open(path);
    await panel.send({ type: 'columnAction', action: 'delete', columnIndex: 0 });
    await panel.send({ type: 'save' });
    expect(panel.last('error')).toBeUndefined();
    expect(readFileSync(path, 'utf8')).toBe('name,city\nAnn,Rome\n"Bob",Bari\n');
  });

  it('a row added has no quoting of its own; a row deleted and brought back by undo keeps its own', async () => {
    const path = join(tmp, 'rows.csv');
    writeFileSync(path, 'id,name\n1,Ann\n\n2,"Bob"\n3,Cy\n');
    const panel = await open(path);
    const page = (await panel.fetchPage(0, 10))!;
    await panel.send({ type: 'deleteRow', rowid: page.rowids[1] });
    await panel.send({ type: 'undo' });
    await panel.send({ type: 'addRow' });
    await panel.send({ type: 'save' });
    expect(readFileSync(path, 'utf8')).toBe('id,name\n1,Ann\n\n2,"Bob"\n3,Cy\n,\n');
  });

  describe('which writer: COPY between the few rows that differ, or all by JavaScript', () => {
    /** Save `text` after editing its last row; which writers ran, and the file. */
    async function saveAndSee(text: string): Promise<{ hybrid: number; js: number; copy: number; out: string }> {
      const path = join(tmp, 'many.csv');
      writeFileSync(path, text);
      const hybrid = vi.spyOn(TableExporter.prototype as any, 'writeWithCopyAndRows');
      const js = vi.spyOn(TableExporter.prototype as any, 'writeWithJs');
      const copy = vi.spyOn(TableExporter.prototype as any, 'writeWithCopy');
      const panel = await open(path);
      const page = (await panel.fetchPage(0, 1000))!;
      await panel.send({ type: 'editCell', rowid: page.rowids[page.rowids.length - 1], columnIndex: 0, value: 'Z' });
      await panel.send({ type: 'save' });
      expect(panel.last('error')).toBeUndefined();
      return { hybrid: hybrid.mock.calls.length, js: js.mock.calls.length, copy: copy.mock.calls.length, out: readFileSync(path, 'utf8') };
    }

    it('nothing to keep: COPY alone', async () => {
      const seen = await saveAndSee('id,name\n1,Ann\n2,Bob\n');
      expect([seen.copy, seen.hybrid, seen.js]).toEqual([1, 0, 0]);
    });

    it('a few rows: COPY and our own rows, the same file as the JavaScript writer would write', async () => {
      const rows = Array.from({ length: 400 }, (_, i) => (i === 100 ? `${i},"quoted"` : i === 250 ? `\n${i},n` : `${i},n${i}`));
      const text = `id,name\n${rows.join('\n')}\n\n`;
      const seen = await saveAndSee(text);
      expect([seen.copy, seen.hybrid, seen.js]).toEqual([0, 1, 0]);
      expect(seen.out).toBe(text.replace('\n399,n399', '\nZ,n399'));
    });

    it('many rows (over 200): all by JavaScript, the same file', async () => {
      const rows = Array.from({ length: 600 }, (_, i) => (i % 2 === 0 ? `${i},"q${i}"` : `${i},n${i}`));
      const text = `id,name\n${rows.join('\n')}\n`;
      const seen = await saveAndSee(text);
      expect([seen.copy, seen.hybrid, seen.js]).toEqual([0, 0, 1]);
      expect(seen.out).toBe(text.replace('\n599,n599', '\nZ,n599'));
    });

    it('a row sorted or inserted before ours: the rows not in order take the JavaScript writer, the same file', async () => {
      const path = join(tmp, 'ins.csv');
      writeFileSync(path, 'id,name\n1,Ann\n\n2,Bob\n3,"Cy"\n');
      const panel = await open(path);
      const page = (await panel.fetchPage(0, 10))!;
      await panel.send({ type: 'addRowAt', rowid: page.rowids[0], position: 'above' });
      await panel.send({ type: 'save' });
      expect(readFileSync(path, 'utf8')).toBe('id,name\n,\n1,Ann\n\n2,Bob\n3,"Cy"\n');
    });
  });

  for (const c of CASES) {
    it(c.label, async () => {
      const path = join(tmp, c.name ?? 'data.csv');
      writeFileSync(path, c.file);
      const panel = await open(path);
      const page = (await panel.fetchPage(0, 100))!;
      if (c.deleteRow !== undefined) {
        await panel.send({ type: 'deleteRow', rowid: page.rowids[c.deleteRow] });
      } else {
        await panel.send({ type: 'editCell', rowid: page.rowids[page.rowids.length - 1], columnIndex: c.column ?? 0, value: c.value ?? 'EDITED' });
      }
      await panel.send({ type: 'save' });
      expect(panel.last('error')).toBeUndefined();
      if (typeof c.saved === 'string') { expect(readFileSync(path, 'utf8')).toBe(c.saved); } else { expect(readFileSync(path)).toEqual(c.saved); }
    });
  }
});
