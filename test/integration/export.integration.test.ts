/**
 * Integration tests: CSV export (Save) through DuckDB's COPY TO.
 *
 * Differential: the file must be byte-for-byte what the previous JavaScript
 * writer produced (values as CAST(... AS VARCHAR), RFC 4180 quoting only when
 * needed, "\n" line ends, NULL and '' both as an empty field) — for many data
 * types, delimiters, awkward header names and random strings.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine } from '../helpers/realEngine';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { TableManager, TableMeta } from '../../src/services/TableManager';
import { TableExporter } from '../../src/services/TableExporter';
import { quoteCsvField } from '../../src/shared/csvUtils';

// Large generated data: slower than 5 s when the machine is busy
vi.setConfig({ testTimeout: 30_000 });

describe('CSV export', () => {
  let engine: DuckDbEngine;
  let tm: TableManager;
  let exporter: TableExporter;
  let tmp: string;

  beforeAll(() => {
    engine = createRealEngine();
    tm = new TableManager(engine);
    exporter = new TableExporter(engine, tm);
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-export-test-'));
  });
  afterAll(() => {
    engine.dispose();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  /** The previous writer, kept as the reference definition of the output. */
  async function reference(meta: TableMeta, delimiter: string): Promise<string> {
    const cols = meta.headers.map(h => `CAST("${h.replace(/"/g, '""')}" AS VARCHAR)`).join(', ');
    const order = meta.rowPosColumn ? ` ORDER BY "${meta.rowPosColumn}"` : '';
    const r = await engine.query(`SELECT ${cols} FROM "${meta.name}"${order}`);
    const lines = [meta.headers.map(h => quoteCsvField(h, delimiter)).join(delimiter)];
    for (const row of r.rows) { lines.push(row.map(c => quoteCsvField(c, delimiter)).join(delimiter)); }
    return lines.join('\n') + '\n';
  }

  async function expectSameAsReference(meta: TableMeta, delimiter = meta.delimiterChar) {
    const out = join(tmp, `${meta.name}-${delimiter.charCodeAt(0)}.csv`);
    await exporter.exportTable(meta.name, out, { delimiter });
    const actual = readFileSync(out, 'utf8');
    const expected = await reference(meta, delimiter);
    if (actual !== expected) {
      const a = actual.split('\n'), e = expected.split('\n');
      const i = a.findIndex((l, k) => l !== e[k]);
      expect(a[i], `first different line (${i})`).toBe(e[i]);
    }
    expect(actual).toBe(expected);
  }

  /** A table created by SQL, registered like a query result (no row position). */
  async function sqlTable(name: string, select: string): Promise<TableMeta> {
    await engine.query(`CREATE OR REPLACE TABLE "${name}" AS ${select}`);
    const schema = await engine.query(`SELECT column_name, data_type FROM information_schema.columns WHERE table_name = '${name}' ORDER BY ordinal_position`);
    const meta: TableMeta = {
      name, filePath: '', delimiter: 'Comma', delimiterChar: ',',
      headers: schema.rows.map(r => r[0]), columnTypes: schema.rows.map(r => r[1]), originalTypes: schema.rows.map(r => r[1]), rowCount: 0,
    };
    tm.registerTable(meta);
    return meta;
  }

  it('many data types, with every delimiter', async () => {
    const meta = await sqlTable('types', `SELECT * FROM (VALUES
      (1::BIGINT, 1.5::DOUBLE, 12.345::DECIMAL(10,3), 170141183460469231731687303715884105727::HUGEINT, DATE '2024-02-29', TIMESTAMP '2024-01-01 10:20:30.123456',
       TIMESTAMPTZ '2024-07-01 10:00:00+02', TIME '23:59:59', INTERVAL 3 DAY, true, [1, 2, 3], {'a': 1, 'b': 'x,y'}, 'uuid'::VARCHAR, 'plain'),
      ((-9223372036854775807 - 1)::BIGINT, 'NaN'::DOUBLE, -0.001::DECIMAL(10,3), -1::HUGEINT, DATE '1900-01-01', TIMESTAMP '1969-12-31 23:59:59',
       NULL, NULL, INTERVAL '1 year 2 months', false, [], {'a': NULL, 'b': ''}, NULL, ''),
      (0::BIGINT, 'inf'::DOUBLE, NULL, 0::HUGEINT, NULL, NULL, TIMESTAMPTZ '2024-01-01 00:00:00-05', TIME '00:00:00', NULL, NULL, NULL, NULL, '', NULL),
      (42::BIGINT, -0.0::DOUBLE, 1e10::DECIMAL(18,2), 5::HUGEINT, DATE '2000-01-01', TIMESTAMP '2000-01-01', NULL, NULL, NULL, true, [NULL], NULL, 'x', 'z')
    ) v(big, dbl, dec, huge, d, ts, tstz, t, iv, b, lst, st, maybe_empty, txt)`);
    for (const delimiter of [',', ';', '\t', '|']) { await expectSameAsReference(meta, delimiter); }
  });

  it('awkward text: delimiters, quotes, line breaks, spaces, unicode', async () => {
    const meta = await sqlTable('text', `SELECT * FROM (VALUES
      ('a,b'), ('a;b'), ('a\tb'), ('a|b'), ('say "hi"'), ('"'), ('""'), ('line1' || chr(10) || 'line2'), ('cr' || chr(13) || 'lf'),
      (' leading'), ('trailing '), ('  '), (''), (NULL), ('ünïcödé ✓ 🦆'), ('\\back\\slash'), ('a''quote'), ('#hash'), ('NULL'), ('=1+1')
    ) v(value)`);
    for (const delimiter of [',', ';', '\t', '|']) { await expectSameAsReference(meta, delimiter); }
  });

  it('awkward header names', async () => {
    const meta = await sqlTable('headers', `SELECT 1 AS "a,b", 2 AS "say ""hi""", 3 AS "with space", 4 AS "ünï", 5 AS "semi;colon", 6 AS "tab\tname"`);
    for (const delimiter of [',', ';', '\t']) { await expectSameAsReference(meta, delimiter); }
  });

  it('random strings full of special characters', async () => {
    let seed = 99;
    const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const alphabet = [',', ';', '"', '\n', '\r', ' ', '\t', '|', 'é', 'a', 'Z', '1', "'", '\\'];
    const values = Array.from({ length: 400 }, () => Array.from({ length: Math.floor(rand() * 8) }, () => alphabet[Math.floor(rand() * alphabet.length)]).join(''));
    const meta = await sqlTable('random', `SELECT * FROM (VALUES ${values.map(v => `('${v.replace(/'/g, "''")}', ${Math.floor(rand() * 1000)})`).join(', ')}) v(s, n)`);
    for (const delimiter of [',', ';', '\t']) { await expectSameAsReference(meta, delimiter); }
  });

  it('a table loaded from a file keeps the displayed order after inserts and deletes', async () => {
    const path = join(tmp, 'ordered.csv');
    writeFileSync(path, 'id,name\n' + Array.from({ length: 50 }, (_, i) => `${i},n${i}`).join('\n') + '\n');
    const meta = await tm.loadTable(vscode.Uri.file(path) as any, 'ordered');
    await tm.addRowAt('ordered', 10, 'above');
    await tm.addRowAt('ordered', 40, 'below');
    await tm.deleteRows('ordered', [3, 25]);
    expect(meta.inOrder).toBe(false);
    await expectSameAsReference(meta);
  });

  it('normal data is written by DuckDB (fast path), "#" values by the JavaScript writer', async () => {
    const spy = vi.spyOn(engine, 'query');
    const plain = await sqlTable('plain_path', `SELECT * FROM (VALUES ('a'), ('b')) v(s)`);
    await exporter.exportTable(plain.name, join(tmp, 'plain_path.csv'));
    expect(spy.mock.calls.some(c => /^COPY \(/.test(String(c[0])))).toBe(true);

    spy.mockClear();
    const hash = await sqlTable('hash_path', `SELECT * FROM (VALUES ('a'), ('#b')) v(s)`);
    await exporter.exportTable(hash.name, join(tmp, 'hash_path.csv'));
    expect(spy.mock.calls.some(c => /^COPY \(/.test(String(c[0])))).toBe(false);
    expect(readFileSync(join(tmp, 'hash_path.csv'), 'utf8')).toBe('s\na\n#b\n');
    spy.mockRestore();
  });

  it('an empty table writes only the header', async () => {
    const meta = await sqlTable('empty', `SELECT 1 AS a, 'x' AS b WHERE false`);
    await expectSameAsReference(meta);
    expect(readFileSync(join(tmp, 'empty-44.csv'), 'utf8')).toBe('a,b\n');
  });
});
