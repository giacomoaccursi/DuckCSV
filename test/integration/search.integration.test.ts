/**
 * Integration tests: the toolbar search and the filter-dropdown value search.
 *
 *  - case-insensitive substring match over every column (numbers and dates
 *    as displayed), also for non-ASCII letters
 *  - % and _ in the term are plain characters, not wildcards
 *  - differential check: on random data and random terms, the search returns
 *    exactly the rows of the reference definition
 *      CAST(col AS VARCHAR) ILIKE '%<escaped term>%' ESCAPE '\'
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine } from '../helpers/realEngine';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { TableManager } from '../../src/services/TableManager';
import { SqlBuilder } from '../../src/services/SqlBuilder';

// Large generated data: slower than 5 s when the machine is busy
vi.setConfig({ testTimeout: 30_000 });

describe('Search', () => {
  let engine: DuckDbEngine;
  let tm: TableManager;
  let tmp: string;

  beforeAll(async () => {
    engine = createRealEngine();
    tm = new TableManager(engine);
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-search-'));
    const path = join(tmp, 'people.csv');
    writeFileSync(path, [
      'id,name,city,amount,born',
      '1,Alice,Rome,10.5,1990-01-02',
      '2,ÉCOLE Bob,Milan,20.0,1985-12-31',
      '3,Carol 100%,Straße,30.25,2001-07-04',
      '4,dan_the_man,İstanbul,,1979-03-15',
      '5,Eve,,-7.0,',
    ].join('\n') + '\n');
    await tm.loadTable(vscode.Uri.file(path) as any, 'people');
  }, 30_000);

  afterAll(() => {
    engine.dispose();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  const ids = async (term: string) => (await tm.getDataPage('people', {
    filters: {}, sort: { columnIndex: -1, direction: 'none' }, searchTerm: term, offset: 0, limit: 100,
  })).rows.map(r => r[0]);

  it('is case-insensitive', async () => {
    expect(await ids('alice')).toEqual(['1']);
    expect(await ids('MILAN')).toEqual(['2']);
  });

  it('is case-insensitive for non-ASCII letters', async () => {
    expect(await ids('école')).toEqual(['2']);
    expect(await ids('STRASSE')).toEqual([]); // ß is not "ss" (same as before)
    expect(await ids('straße')).toEqual(['3']);
  });

  it('matches numbers and dates as they are displayed', async () => {
    expect(await ids('30.25')).toEqual(['3']);
    expect(await ids('-7')).toEqual(['5']);
    expect(await ids('1985-12')).toEqual(['2']);
  });

  it('treats % and _ as plain characters', async () => {
    expect(await ids('100%')).toEqual(['3']);
    expect(await ids('_the_')).toEqual(['4']);
    expect(await ids('%')).toEqual(['3']);
    expect(await ids('a_e')).toEqual([]); // would match "Alice"/"Carol" ... if _ were a wildcard
  });

  it('quotes and backslashes in the term are safe', async () => {
    expect(await ids("O'Brien")).toEqual([]);
    expect(await ids('\\')).toEqual([]);
  });

  it('filter dropdown value search uses the same rules', async () => {
    expect(await tm.searchUniqueValues('people', 1, 'école')).toEqual(['ÉCOLE Bob']);
    expect(await tm.searchUniqueValues('people', 1, '_the_')).toEqual(['dan_the_man']);
    expect(await tm.searchUniqueValues('people', 1, '%')).toEqual(['Carol 100%']);
  });

  describe('columns whose text can never contain the term are skipped', () => {
    /** Every type that can be skipped, with its extreme / special values. */
    const SCHEMA = 'CREATE OR REPLACE TABLE typed (k BIGINT, i BIGINT, ti TINYINT, ui UTINYINT, h HUGEINT, u UBIGINT, dec DECIMAL(18,3), ' +
      'd DOUBLE, f FLOAT, dt DATE, ts TIMESTAMP, tm TIME, b BOOLEAN, tz TIMESTAMPTZ, iv INTERVAL, s VARCHAR)';
    const TYPED = `INSERT INTO typed SELECT * FROM (
      SELECT k,
        (k * 7919 - 400000)::BIGINT AS i, (k % 100 - 50)::TINYINT AS ti, (k % 200)::UTINYINT AS ui,
        (k::HUGEINT * 123456789012345678901) AS h, (k * 99991)::UBIGINT AS u,
        (k * 1.25 - 37)::DECIMAL(18,3) AS dec, (k * 0.37 - 20) ** 3 AS d, (k / 7.0)::FLOAT AS f,
        DATE '1990-01-01' + (k * 37)::INT AS dt, TIMESTAMP '2001-02-03 04:05:06.789' + to_seconds(k * 3700) AS ts,
        TIME '00:00:00' + to_seconds(k * 61) AS tm, k % 3 = 0 AS b,
        (TIMESTAMP '2020-01-01 12:00:00' + to_seconds(k * 999))::TIMESTAMPTZ AS tz, to_days(k) + to_minutes(k) AS iv,
        'Txt ' || k || CASE WHEN k % 4 = 0 THEN ' e-nan' ELSE '' END AS s
      FROM range(1, 200) r(k)
      UNION ALL SELECT 0,
        -9223372036854775807 - 1, -128, 255, (-170141183460469231731687303715884105727)::HUGEINT - 1, 18446744073709551615,
        -999999999999999.999, 'nan'::DOUBLE, 'inf'::FLOAT, 'infinity'::DATE, 'infinity'::TIMESTAMP,
        TIME '23:59:59.999999', false, 'infinity'::TIMESTAMPTZ, INTERVAL '1 year 2 months', NULL
      UNION ALL SELECT 1000,
        9223372036854775807, 127, 0, 170141183460469231731687303715884105727, 0,
        0.001, '-inf'::DOUBLE, 3.4e38::FLOAT, '-infinity'::DATE, TIMESTAMP '0001-01-01 00:00:00' - INTERVAL 10 YEAR,
        TIME '24:00:00', true, TIMESTAMPTZ '1999-12-31 23:59:59+00', -INTERVAL '5 days', 'İstanbul'
      UNION ALL SELECT 1001,
        0, 0, 1, 0, 1, -0.5, 1e300, 1e-45::FLOAT, (DATE '0044-03-15' - INTERVAL 100 YEAR)::DATE, TIMESTAMP '2020-01-01',
        TIME '12:00:00', NULL, NULL, NULL, 'KELVIN'
      UNION ALL SELECT 1002,
        1, 1, 2, 1, 2, 1, 1e-300, -0.0::FLOAT, DATE '2024-02-29', NULL, NULL, NULL, NULL, NULL, '1e+300'
    )`;
    const COLUMNS = ['k', 'i', 'ti', 'ui', 'h', 'u', 'dec', 'd', 'f', 'dt', 'ts', 'tm', 'b', 'tz', 'iv', 's'];

    const keysOf = async (table: string, term: string) => (await tm.getDataPage(table, {
      filters: {}, sort: { columnIndex: -1, direction: 'none' }, searchTerm: term, offset: 0, limit: 1000,
    })).rows.map(r => r[0]);

    // Every special text form, so each character of each type is exercised
    const FIXED = ['1E-3', 'e+30', 'e-45', 'e+38', '-INF', 'nan', 'Inf', 'infinity', '-infinity', '(bc)', ' (', 'BC)',
      '24:00', ':59.9', '.999', '-0.0', '-128', '255', '-9223', '1701', 'true', 'FALSE', 'als', '-5 days', '+00',
      '0.001', '-0.50', '-999999999999999.9', '-.', '2-29', 'kelvin', 'İst', 'ı', 'K'];
    const lit = (term: string) => `'${term.replace(/'/g, "''")}'`;
    /** Keys of the rows the search must find: any column's text contains the term (nothing skipped). */
    const unskipped = (term: string) => `SELECT CAST(k AS VARCHAR) AS k FROM typed WHERE ` +
      COLUMNS.map(c => `contains(lower(CAST(${c} AS VARCHAR)), lower(${lit(term)}))`).join(' OR ');

    it('the grid shows exactly the rows of the unskipped search, for every special text form', async () => {
      await engine.query(SCHEMA);
      await engine.query(TYPED);
      for (const term of FIXED) {
        const reference = await engine.query(`${unskipped(term)} ORDER BY rowid`);
        expect(await keysOf('typed', term), `term ${JSON.stringify(term)}`).toEqual(reference.rows.map(r => r[0]));
      }
    });

    it('the search condition matches exactly the rows of the unskipped search (random terms)', async () => {
      await engine.query(SCHEMA);
      await engine.query(TYPED);
      const texts = (await engine.query(`SELECT ${COLUMNS.map(c => `CAST(${c} AS VARCHAR)`).join(', ')} FROM typed`))
        .rows.flat().filter((v): v is string => v !== null);
      let seed = 11;
      const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
      const pick = <T>(xs: T[]) => xs[Math.floor(rand() * xs.length)];
      const alphabet = [...'0123456789-+.:() eEiInNfFaAtTyYbBcCrRuUlLsSxXmhd', 'İ', 'K', 'ı', 'é'];
      const randomCase = (s: string) => [...s].map(ch => (rand() < 0.5 ? ch.toUpperCase() : ch)).join('');
      const terms = [...FIXED];
      while (terms.length < FIXED.length + 400) {
        if (rand() < 0.6) { // a piece of a real cell, sometimes with another character around it
          const text = pick(texts);
          const from = Math.floor(rand() * text.length);
          let term = randomCase(text.slice(from, from + 1 + Math.floor(rand() * 6)));
          if (rand() < 0.3) { term = rand() < 0.5 ? pick(alphabet) + term : term + pick(alphabet); }
          terms.push(term);
        } else {
          terms.push(Array.from({ length: 1 + Math.floor(rand() * 3) }, () => pick(alphabet)).join(''));
        }
      }

      // The condition the grid uses (columns skipped by their current type), all terms in one query
      const types = (await engine.query(
        `SELECT data_type FROM information_schema.columns WHERE table_name = 'typed' ORDER BY ordinal_position`
      )).rows.map(r => r[0]);
      const skipped = terms.filter(t => COLUMNS.some((_, i) => !SqlBuilder.canContain(types[i], t))).length;
      expect(skipped, 'most terms skip some column').toBeGreaterThan(terms.length / 2);
      const actual = await engine.query(terms.map((term, n) =>
        `SELECT ${n} AS n, CAST(k AS VARCHAR) AS k FROM typed ${SqlBuilder.buildWhere({}, term, COLUMNS, types)}`
      ).join(' UNION ALL '));
      const reference = await engine.query(terms.map((term, n) =>
        `SELECT ${n} AS n, k FROM (${unskipped(term)})`
      ).join(' UNION ALL '));

      const byTerm = (rows: string[][]) => terms.map((_, n) => rows.filter(r => r[0] === String(n)).map(r => r[1]).sort());
      const got = byTerm(actual.rows);
      const want = byTerm(reference.rows);
      terms.forEach((term, n) => expect(got[n], `term ${JSON.stringify(term)}`).toEqual(want[n]));
    });

    it('a numeric column that became text after an edit is searched', async () => {
      const path = join(tmp, 'widen.csv');
      writeFileSync(path, 'id,amount\n1,10\n2,20\n');
      const meta = await tm.loadTable(vscode.Uri.file(path) as any, 'widen');
      const page = await tm.getDataPage('widen', { filters: {}, sort: { columnIndex: -1, direction: 'none' }, searchTerm: '', offset: 0, limit: 10 });
      await tm.updateCell('widen', page.rowids[1], 1, 'n/a');
      expect(await keysOf('widen', 'N/A')).toEqual(['2']);
      // ...also if the recorded types were out of date: the real types are used
      meta.columnTypes[1] = 'BIGINT';
      expect(await keysOf('widen', 'n/a')).toEqual(['2']);
      expect(await tm.searchUniqueValues('widen', 1, 'n/a')).toEqual(['n/a']);
    });

    it('filter dropdown value search on a column that cannot contain the term', async () => {
      expect(await tm.searchUniqueValues('people', 3, 'x')).toEqual([]);
      expect(await tm.searchUniqueValues('people', 3, '.2')).toEqual(['30.25']);
      expect(await tm.searchUniqueValues('people', 4, '12-3')).toEqual(['1985-12-31']);
    });

    it('performance contract: skipped columns are not converted to text', async () => {
      const spy = vi.spyOn(engine, 'query');
      await ids('Alice x');
      await ids('10.5');
      const where = spy.mock.calls.map(c => String(c[0])).filter(q => /contains\(/.test(q));
      const converts = (q: string, col: string) => q.includes(`contains(lower(CAST("${col}" AS VARCHAR))`);
      const letters = where.find(q => q.includes("'Alice x'"))!;
      const digits = where.find(q => q.includes("'10.5'"))!;
      expect(['id', 'amount', 'born'].map(c => converts(letters, c))).toEqual([false, false, false]);
      expect(['name', 'city'].map(c => converts(letters, c))).toEqual([true, true]);
      // a date never has a '.', an integer neither
      expect(['id', 'amount', 'born', 'name'].map(c => converts(digits, c))).toEqual([false, true, false, true]);
      spy.mockRestore();
    });
  });

  it('returns exactly the rows of the reference definition (random data and terms)', async () => {
    let seed = 7;
    const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const alphabet = ['a', 'B', 'é', 'É', 'ß', '_', '%', '1', '0', '.', '-', ' ', 'x', 'İ', 'i'];
    const word = (n: number) => Array.from({ length: n }, () => alphabet[Math.floor(rand() * alphabet.length)]).join('');
    const rows = Array.from({ length: 300 }, (_, i) => [i, `"${word(1 + Math.floor(rand() * 6))}"`, (rand() * 1000 - 500).toFixed(2), `200${i % 10}-0${1 + (i % 9)}-1${i % 10}`]);
    const path = join(tmp, 'random.csv');
    writeFileSync(path, 'id,txt,num,day\n' + rows.map(r => r.join(',')).join('\n') + '\n');
    const meta = await tm.loadTable(vscode.Uri.file(path) as any, 'random');

    for (let k = 0; k < 150; k++) {
      const term = word(1 + Math.floor(rand() * 3));
      const escaped = term.replace(/'/g, "''").replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
      // In the text shown: the file's own where kept ("-123.10", which DuckDB writes -123.1)
      const shown = (i: number) => tm.shownTextOf(meta)?.(i, '') ?? `CAST("${meta.headers[i]}" AS VARCHAR)`;
      const reference = await engine.query(
        `SELECT CAST(id AS VARCHAR) FROM random WHERE ${meta.headers.map((_, i) => `${shown(i)} ILIKE '%${escaped}%' ESCAPE '\\'`).join(' OR ')} ORDER BY "__duckcsv_row_pos"`
      );
      const actual = (await tm.getDataPage('random', {
        filters: {}, sort: { columnIndex: -1, direction: 'none' }, searchTerm: term, offset: 0, limit: 1000,
      })).rows.map(r => r[0]);
      expect(actual, `term ${JSON.stringify(term)}`).toEqual(reference.rows.map(r => r[0]));
    }
  });
});
