/**
 * The changes view of a Parquet file: its columns (added, removed, type
 * changed, cells changed; only those, and the first, on demand), the cells
 * that differ between two rows, a row's cells (NULL, cut, not read yet).
 */

import { describe, it, expect } from 'vitest';
import { tableColumns, sameColumns, changedCells, rowCells, headerCells, NULL_CELL } from '../../media/src/changes/changes-table.js';

const table = {
  columns: {
    a: [{ name: 'id', type: 'BIGINT' }, { name: 'name', type: 'VARCHAR' }, { name: 'age', type: 'INTEGER' }, { name: 'old', type: 'VARCHAR' }, { name: 'city', type: 'VARCHAR' }],
    b: [{ name: 'id', type: 'BIGINT' }, { name: 'name', type: 'VARCHAR' }, { name: 'age', type: 'VARCHAR' }, { name: 'city', type: 'VARCHAR' }, { name: 'new', type: 'DOUBLE' }],
  },
  changedColumns: ['name'],
};

describe('The columns of a Parquet file compared', () => {
  it('side by side, each side its own; unified, the new ones then those removed', () => {
    const { a, b } = tableColumns(table, 'split', false);
    expect(a.map(c => `${c.name}:${c.state}`)).toEqual(['id:', 'name:changed', 'age:retyped', 'old:removed', 'city:']);
    expect(b.map(c => `${c.name}:${c.state}`)).toEqual(['id:', 'name:changed', 'age:retyped', 'city:', 'new:added']);
    expect(b[2]).toMatchObject({ was: 'INTEGER', now: 'VARCHAR' });
    expect(tableColumns(table, 'unified', false).all.map(c => c.name)).toEqual(['id', 'name', 'age', 'city', 'new', 'old']);
  });

  it('only those changed (and the first, to tell rows apart); all, when it is not known which', () => {
    expect(tableColumns(table, 'unified', true).all.map(c => c.name)).toEqual(['id', 'name', 'age', 'new', 'old']);
    expect(tableColumns({ ...table, changedColumns: undefined }, 'unified', true).all).toHaveLength(6);
  });

  it('the same columns: a row the same read once', () => {
    expect(sameColumns(table)).toBe(false);
    expect(sameColumns({ columns: { a: table.columns.a, b: table.columns.a } })).toBe(true);
  });

  it('a header cell says what happened to its column', () => {
    const html = headerCells(tableColumns(table, 'split', false).b);
    expect(html).toContain('title="Type changed: INTEGER → VARCHAR"');
    expect(html).toContain('cv-col-added');
    expect(html).toContain('title="Cells changed in this column"');
  });
});

describe('The cells of a row', () => {
  it('those that differ from the row facing it, by column name', () => {
    expect([...changedCells(['1', 'Ann', '30', 'x', 'Rome'], table.columns.a, ['1', 'Anna', '30', 'Rome', '1.5'], table.columns.b)]).toEqual(['name']);
  });

  it('a NULL, a text cut, a column not in its file, a row not read yet', () => {
    const columns = tableColumns(table, 'unified', false).all;
    const html = rowCells(columns, ['1', NULL_CELL, 'x'.repeat(501), 'Rome', '2.5'], table.columns.b, new Set(['name']));
    expect(html).toContain('<mark><span class="cv-null">NULL</span></mark>');
    expect(html).toContain('x'.repeat(500) + '…');
    // "old" is not a column of the new file
    expect(html).toContain('cv-cell-none');
    expect(rowCells(columns, undefined, table.columns.b, null)).toContain('cv-waiting');
  });
});
