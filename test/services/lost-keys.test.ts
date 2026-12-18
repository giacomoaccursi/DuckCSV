/**
 * The keys of a nested value typed as JSON that its column would drop
 * (DuckDB reads JSON into a STRUCT ignoring the keys it hasn't got).
 */

import { describe, it, expect } from 'vitest';
import { lostKeys } from '../../src/services/TableManager';

describe('Keys a column would drop', () => {
  it('deep in objects and lists, as paths; matched ignoring case', () => {
    expect(lostKeys({ name: 'Ann', vip: true }, { name: 'Ann' })).toEqual(['vip']);
    expect(lostKeys({ a: { b: 1, c: 2 }, rows: [{ x: 1, y: 2 }] }, { a: { b: 1 }, rows: [{ x: 1 }] })).toEqual(['a.c', 'rows[0].y']);
    expect(lostKeys({ Name: 'Ann' }, { name: 'Ann' })).toEqual([]);
  });

  it('none: the same keys, fewer, or not objects', () => {
    expect(lostKeys({ a: 1 }, { a: 1, b: null })).toEqual([]);
    expect(lostKeys([1, 2], [1, 2])).toEqual([]);
    expect(lostKeys('text', 'text')).toEqual([]);
  });
});
