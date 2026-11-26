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
    rmSync(tmp, { recursive: true, force: true });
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
      const reference = await engine.query(
        `SELECT CAST(id AS VARCHAR) FROM random WHERE ${meta.headers.map(h => `CAST("${h}" AS VARCHAR) ILIKE '%${escaped}%' ESCAPE '\\'`).join(' OR ')} ORDER BY "__duckcsv_row_pos"`
      );
      const actual = (await tm.getDataPage('random', {
        filters: {}, sort: { columnIndex: -1, direction: 'none' }, searchTerm: term, offset: 0, limit: 1000,
      })).rows.map(r => r[0]);
      expect(actual, `term ${JSON.stringify(term)}`).toEqual(reference.rows.map(r => r[0]));
    }
  });
});
