/**
 * SqlBuilder.idsIn: a set of row ids as an SQL condition — runs of
 * consecutive ids as ranges (an IN list of 500,000 ids took DuckDB seconds
 * to read), the others in one IN list.
 */

import { describe, it, expect } from 'vitest';
import { SqlBuilder } from '../../src/services/SqlBuilder';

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

  it('no ids: nothing matches', () => {
    expect(SqlBuilder.idsIn('id', [])).toBe('false');
    expect(SqlBuilder.idsIn('id', [NaN])).toBe('false');
  });
});
