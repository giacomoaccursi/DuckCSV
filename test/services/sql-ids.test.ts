/**
 * SqlBuilder.idsIn: a set of row ids as an SQL condition — runs of
 * consecutive ids as ranges (an IN list of 500,000 ids took DuckDB seconds
 * to read), the others in one IN list; many of them (rows selected under a
 * sort) in a list unnested: an IN list of 40,000 ids took DuckDB 20 s. Ids
 * spread over the table also make many short runs: only the longest stay
 * ranges (thousands of them OR'ed took 30 s a query).
 */

import { describe, it, expect } from 'vitest';
import { IN_LIST_MAX, RANGES_MAX, SqlBuilder } from '../../src/services/SqlBuilder';

describe('SqlBuilder.idsIn', () => {
  it('a block of ids is one range, whatever its size', () => {
    expect(SqlBuilder.idsIn('id', Array.from({ length: 500_000 }, (_, i) => i))).toBe('id BETWEEN 0 AND 499999');
  });

  it('blocks and single ids; order and duplicates do not matter', () => {
    expect(SqlBuilder.idsIn('"id"', [42, 10, 11, 12, 13, 7, 12, 99, 100])).toBe('("id" BETWEEN 10 AND 13 OR "id" IN (7, 42, 99, 100))');
  });

  it('short runs (1-2 ids) stay in the list', () => {
    expect(SqlBuilder.idsIn('id', [1, 2, 5])).toBe('id IN (1, 2, 5)');
    expect(SqlBuilder.idsIn('id', [3])).toBe('id IN (3)');
  });

  it('many single ids: a list unnested, not an IN list', () => {
    const evens = Array.from({ length: IN_LIST_MAX + 1 }, (_, i) => 2 * i);
    expect(SqlBuilder.idsIn('id', evens)).toBe(`id IN (SELECT unnest([${evens.join(', ')}]::BIGINT[]))`);
    expect(SqlBuilder.idsIn('id', [...evens, 5001, 5002, 5003])).toBe(`(id BETWEEN 5001 AND 5003 OR id IN (SELECT unnest([${evens.join(', ')}]::BIGINT[])))`);
    expect(SqlBuilder.idsIn('id', evens.slice(0, IN_LIST_MAX))).toBe(`id IN (${evens.slice(0, IN_LIST_MAX).join(', ')})`);
  });

  it('many ranges: the longest stay ranges, the ids of the others join the list', () => {
    const runs = Array.from({ length: RANGES_MAX + 6 }, (_, k) => [10 * k, 10 * k + 1, 10 * k + 2]).flat();
    const long = Array.from({ length: 5000 }, (_, i) => 100_000 + i);
    const sql = SqlBuilder.idsIn('id', [...runs, ...long, 99_999_999]);
    expect(sql.match(/ BETWEEN /g)!.length).toBe(RANGES_MAX);
    expect(sql).toContain('id BETWEEN 100000 AND 104999');
    // The runs left out (the last ones, as long as those kept), id by id, with the single id
    const left = runs.slice(3 * (RANGES_MAX - 1));
    expect(sql).toContain(`id IN (${[...left, 99_999_999].join(', ')})`);
  });

  it('no ids: nothing matches', () => {
    expect(SqlBuilder.idsIn('id', [])).toBe('false');
    expect(SqlBuilder.idsIn('id', [NaN])).toBe('false');
  });
});
