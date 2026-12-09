/**
 * Integration tests: SqlBuilder.idsIn's conditions pick exactly the rows
 * given, on DuckDB itself — ranges, an IN list and a list unnested (many
 * single ids, many short runs: see test/services/sql-ids.test.ts), alone
 * and together.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRealEngine } from '../helpers/realEngine';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { IN_LIST_MAX, SqlBuilder } from '../../src/services/SqlBuilder';

describe('Conditions on row ids, on DuckDB', () => {
  let engine: DuckDbEngine;

  beforeAll(async () => {
    engine = createRealEngine();
    await engine.query('CREATE TABLE t AS SELECT i AS id FROM range(100000) r(i)');
  });

  afterAll(() => engine.dispose());

  const picked = async (ids: number[]) =>
    (await engine.query(`SELECT id FROM t WHERE ${SqlBuilder.idsIn('id', ids)} ORDER BY id`)).rows.map(r => Number(r[0]));

  it('few single ids, many, with runs among them: exactly those rows', async () => {
    const scattered = Array.from({ length: 3 * IN_LIST_MAX }, (_, i) => (i * 7919) % 100000);
    const runs = [500, 501, 502, 503, 90000, 90001, 90002];
    // Many short runs (ids spread over the table): only the longest stay ranges
    const manyRuns = Array.from({ length: 500 }, (_, k) => [100 * k, 100 * k + 1, 100 * k + 2, ...(k % 7 === 0 ? [100 * k + 3] : [])]).flat();
    for (const ids of [scattered.slice(0, 10), scattered, [...scattered, ...runs], runs, manyRuns, [...manyRuns, ...scattered]]) {
      expect(await picked(ids)).toEqual([...new Set(ids)].sort((a, b) => a - b));
    }
  });
});
