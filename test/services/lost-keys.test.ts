/**
 * The keys of a nested value typed as JSON that its column would drop
 * (DuckDB reads JSON into a STRUCT ignoring the keys it hasn't got).
 */

import { describe, it, expect } from 'vitest';
import { lostKeys, lostValues } from '../../src/services/TableManager';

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

describe('Values a reading would leave NULL', () => {
  it('a value become NULL, an item missing, deep in objects and lists; keys matched ignoring case', () => {
    expect(lostValues({ m: { a: 1 }, n: 1 }, { m: null, n: 1 })).toEqual(['m']);
    expect(lostValues({ rows: [{ x: 1 }, { x: 2 }] }, { rows: [{ x: null }] })).toEqual(['rows[0].x', 'rows[1]']);
    expect(lostValues({ Code: '1' }, { code: null })).toEqual(['Code']);
    expect(lostValues({ a: 1 }, null)).toEqual(['$']);
  });

  it('none: nulls typed, values kept (written otherwise), keys missing (lostKeys\'s)', () => {
    expect(lostValues({ a: null, b: [null] }, { a: null, b: [null] })).toEqual([]);
    expect(lostValues({ n: 1.5, d: '2024-01-02' }, { n: 1.50, d: '2024-01-02' })).toEqual([]);
    expect(lostValues({ extra: 1 }, {})).toEqual([]);
  });
});
