/**
 * Integration tests: editing cells of typed (non-text) columns.
 *
 *  - text typed into a numeric / date column widens it to text; when every
 *    value fits the original type again, it goes back to it
 *  - an empty cell is NULL in any column: clearing a cell (also by undo)
 *    never changes the column's type, nor rewrites the column
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { createRealEngine } from '../helpers/realEngine';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { TableManager, TableMeta } from '../../src/services/TableManager';
import { CommandHistory, EditCellCommand } from '../../src/services/CommandHistory';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

describe('Editing cells of typed columns', () => {
  let engine: DuckDbEngine;
  let tm: TableManager;
  let tmp: string;
  let meta: TableMeta;
  let rowids: number[];

  beforeEach(async () => {
    engine = createRealEngine();
    tm = new TableManager(engine);
    tmp = mkdtempSync(join(tmpdir(), 'duckcsv-types-'));
    const path = join(tmp, 'typed.csv');
    writeFileSync(path, 'id,amount,day,name\n1,10.5,2024-01-02,Ann\n2,,2024-02-03,Bob\n3,30,,Cy\n');
    meta = await tm.loadTable(vscode.Uri.file(path) as any, 'typed');
    rowids = (await tm.getDataPage('typed', { filters: {}, sort: { columnIndex: -1, direction: 'none' }, searchTerm: '', offset: 0, limit: 10 })).rowids;
  }, 30_000);

  afterEach(() => {
    vi.restoreAllMocks();
    engine.dispose();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10 });
  });

  const types = async () => (await engine.query(
    `SELECT data_type FROM information_schema.columns WHERE table_name = 'typed' AND column_name IN ('amount', 'day') ORDER BY ordinal_position`
  )).rows.map(r => r[0]);
  /** Cell text, or null for SQL NULL. */
  const cell = async (row: number, column: string) => {
    const [text, isNull] = (await engine.query(
      `SELECT CAST("${column}" AS VARCHAR), "${column}" IS NULL FROM typed WHERE "__duckcsv_row_id" = ${rowids[row]}`
    )).rows[0];
    return isNull === 'true' ? null : text;
  };

  /** Run `edit` and return the ALTER statements it issued. */
  async function alters(edit: () => Promise<unknown>): Promise<string[]> {
    const spy = vi.spyOn(engine, 'query');
    await edit();
    const sql = spy.mock.calls.map(c => String(c[0])).filter(q => /^ALTER TABLE/.test(q));
    spy.mockRestore();
    return sql;
  }

  it('clearing a numeric or date cell makes it NULL without touching the column type', async () => {
    expect(await alters(() => tm.updateCell('typed', rowids[0], 1, ''))).toEqual([]);
    expect(await alters(() => tm.updateCell('typed', rowids[1], 2, ''))).toEqual([]);
    expect(await cell(0, 'amount')).toBeNull();
    expect(await cell(1, 'day')).toBeNull();
    expect(await types()).toEqual(['DOUBLE', 'DATE']);
    expect(meta.columnTypes.slice(1, 3)).toEqual(['DOUBLE', 'DATE']);
  });

  it('undo of filling an empty numeric cell empties it again without rewriting the column', async () => {
    const history = new CommandHistory();
    const cmd = new EditCellCommand(tm, 'typed', rowids[1], 1, '42');
    cmd.setPreviousValue(await tm.getCellText('typed', rowids[1], 1)); // '' (NULL)
    await history.execute(cmd);
    expect(await cell(1, 'amount')).toBe('42.0');

    expect(await alters(() => history.undo())).toEqual([]);
    expect(await cell(1, 'amount')).toBeNull();
    expect(await alters(() => history.redo())).toEqual([]);
    expect(await cell(1, 'amount')).toBe('42.0');
    expect(await types()).toEqual(['DOUBLE', 'DATE']);
  });

  it('clearing the only text value of a widened column brings the type back', async () => {
    await tm.updateCell('typed', rowids[0], 1, 'n/a');
    expect(await types()).toEqual(['VARCHAR', 'DATE']);
    expect(meta.columnTypes[1]).toBe('VARCHAR');

    await tm.updateCell('typed', rowids[0], 1, '');
    expect(await types()).toEqual(['DOUBLE', 'DATE']);
    expect(meta.columnTypes[1]).toBe('DOUBLE');
    expect(await cell(0, 'amount')).toBeNull();
    expect(await cell(2, 'amount')).toBe('30.0');
  });

  it('clearing a cell of a widened column that still holds text keeps it text', async () => {
    await tm.updateCell('typed', rowids[0], 1, 'n/a');
    await tm.updateCell('typed', rowids[2], 1, '');
    expect(await types()).toEqual(['VARCHAR', 'DATE']);
    expect(await cell(0, 'amount')).toBe('n/a');
  });

  describe('a number is never rounded to fit the column', () => {
    async function withIntegerColumn() {
      const path = join(tmp, 'ints.csv');
      writeFileSync(path, 'id,qty\n1,10\n2,20\n3,30\n');
      const m = await tm.loadTable(vscode.Uri.file(path) as any, 'ints');
      const ids = (await tm.getDataPage('ints', { filters: {}, sort: { columnIndex: -1, direction: 'none' }, searchTerm: '', offset: 0, limit: 10 })).rowids;
      const value = async (row: number) => (await engine.query(`SELECT CAST(qty AS VARCHAR) FROM ints WHERE "__duckcsv_row_id" = ${ids[row]}`)).rows[0][0];
      const type = async () => (await engine.query(`SELECT data_type FROM information_schema.columns WHERE table_name = 'ints' AND column_name = 'qty'`)).rows[0][0];
      return { m, ids, value, type };
    }

    it('3.5 typed into an integer column is kept as 3.5 (the column becomes text)', async () => {
      const { ids, value, type } = await withIntegerColumn();
      expect(await type()).toBe('BIGINT');
      await tm.updateCell('ints', ids[0], 1, '3.5');
      expect(await value(0)).toBe('3.5');
      expect(await type()).toBe('VARCHAR');
      await tm.updateCell('ints', ids[1], 1, '-0.5');
      expect(await value(1)).toBe('-0.5');
    });

    it('integers written differently still fit (and keep the column numeric)', async () => {
      const { ids, value, type } = await withIntegerColumn();
      for (const v of ['42', '-7', '1.0', '9007199254740993']) {
        await tm.updateCell('ints', ids[0], 1, v);
        expect(await type(), v).toBe('BIGINT');
      }
      expect(await value(0)).toBe('9007199254740993');
    });

    it('the column does not go back to integers while it holds 3.5', async () => {
      const { m, ids, value, type } = await withIntegerColumn();
      await tm.updateCell('ints', ids[0], 1, 'n/a'); // text: the column becomes VARCHAR
      await tm.updateCell('ints', ids[1], 1, '3.5');
      await tm.updateCell('ints', ids[0], 1, '11'); // every value numeric again... but 3.5 isn't an integer
      expect(await type()).toBe('VARCHAR');
      expect(m.columnTypes[1]).toBe('VARCHAR');
      expect(await value(1)).toBe('3.5');
      await tm.updateCell('ints', ids[1], 1, '21'); // now they all are
      expect(await type()).toBe('BIGINT');
      expect([await value(0), await value(1), await value(2)]).toEqual(['11', '21', '30']);
    });

    it('a floating-point column keeps every digit typed (9007199254740993 is not ...992)', async () => {
      await tm.updateCell('typed', rowids[0], 1, '0.1');
      expect(await types()).toEqual(['DOUBLE', 'DATE']);
      await tm.updateCell('typed', rowids[0], 1, '1e300');
      expect(await types()).toEqual(['DOUBLE', 'DATE']);
      await tm.updateCell('typed', rowids[0], 1, '9007199254740993');
      expect(await cell(0, 'amount')).toBe('9007199254740993');
      expect(await types()).toEqual(['VARCHAR', 'DATE']);
    });

    it('a decimal column keeps every digit typed (3.555 is not 3.56)', async () => {
      await engine.query(`ALTER TABLE typed ALTER COLUMN amount TYPE DECIMAL(18,2)`);
      meta.columnTypes[1] = 'DECIMAL(18,2)';
      meta.originalTypes[1] = 'DECIMAL(18,2)';
      await tm.updateCell('typed', rowids[0], 1, '3.55');
      expect(await cell(0, 'amount')).toBe('3.55');
      await tm.updateCell('typed', rowids[0], 1, '3.555');
      expect(await cell(0, 'amount')).toBe('3.555');
    });
  });

  it('a text column keeps an empty string as typed', async () => {
    await tm.updateCell('typed', rowids[0], 3, '');
    expect(await cell(0, 'name')).toBe('');
  });
});
