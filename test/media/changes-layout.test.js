/**
 * The rows of the changes view: each change with 3 lines around it, the
 * lines between folded (opened on demand); side by side its lines face
 * each other, unified the removed come first; what changed in a line.
 */

import { describe, it, expect } from 'vitest';
import {
  buildSegments, rowStarts, rowAt, changeRow, changeAtOrAfter, countLines, differences,
} from '../../media/src/changes/changes-layout.js';

describe('The rows of the changes view', () => {
  // Line 20 changed, 40-41 became one line, 100 added before line 100 of 200
  const changes = [[20, 21, 20, 21], [40, 42, 40, 41], [100, 100, 99, 100]];
  const lines = { a: 200, b: 200 };

  it('each change with 3 lines around it, the rest folded', () => {
    expect(buildSegments(changes, lines)).toEqual([
      { kind: 'fold', a: 0, b: 0, count: 17 },
      { kind: 'same', a: 17, b: 17, count: 3 },
      { kind: 'change', a: 20, aCount: 1, b: 20, bCount: 1, index: 0 },
      { kind: 'same', a: 21, b: 21, count: 3 },
      { kind: 'fold', a: 24, b: 24, count: 13 },
      { kind: 'same', a: 37, b: 37, count: 3 },
      { kind: 'change', a: 40, aCount: 2, b: 40, bCount: 1, index: 1 },
      { kind: 'same', a: 42, b: 41, count: 3 },
      { kind: 'fold', a: 45, b: 44, count: 52 },
      { kind: 'same', a: 97, b: 96, count: 3 },
      { kind: 'change', a: 100, aCount: 0, b: 99, bCount: 1, index: 2 },
      { kind: 'same', a: 100, b: 100, count: 3 },
      { kind: 'fold', a: 103, b: 103, count: 97 },
    ]);
  });

  it('a fold opened: its lines shown; too few lines to fold: shown', () => {
    const segments = buildSegments(changes, lines, new Set([24]));
    expect(segments.slice(3, 6)).toEqual([
      { kind: 'same', a: 21, b: 21, count: 19 },
      { kind: 'change', a: 40, aCount: 2, b: 40, bCount: 1, index: 1 },
      { kind: 'same', a: 42, b: 41, count: 3 },
    ]);
    // 7 lines between two changes: 3 + 1 + 3, nothing worth folding
    expect(buildSegments([[0, 1, 0, 1], [8, 9, 8, 9]], { a: 9, b: 9 })).toEqual([
      { kind: 'change', a: 0, aCount: 1, b: 0, bCount: 1, index: 0 },
      { kind: 'same', a: 1, b: 1, count: 7 },
      { kind: 'change', a: 8, aCount: 1, b: 8, bCount: 1, index: 1 },
    ]);
  });

  it('side by side: removed and added face each other; unified: removed first, each with the line it faces', () => {
    const segments = buildSegments(changes, lines);
    const split = rowStarts(segments, 'split');
    const unified = rowStarts(segments, 'unified');
    expect(split[split.length - 1]).toBe(1 + 3 + 1 + 3 + 1 + 3 + 2 + 3 + 1 + 3 + 1 + 3 + 1);
    expect(unified[unified.length - 1]).toBe(split[split.length - 1] + 1 + 1);
    const at = (starts, mode, row) => rowAt(segments, starts, mode, row);
    expect(at(split, 'split', 0)).toEqual({ kind: 'fold', segment: segments[0] });
    expect(at(split, 'split', 1)).toEqual({ kind: 'same', a: 17, b: 17 });
    expect(at(split, 'split', 4)).toEqual({ kind: 'change', a: 20, b: 20, index: 0 });
    const second = changeRow(segments, split, 1);
    expect(at(split, 'split', second)).toEqual({ kind: 'change', a: 40, b: 40, index: 1 });
    expect(at(split, 'split', second + 1)).toEqual({ kind: 'change', a: 41, b: undefined, index: 1 });
    const unifiedSecond = changeRow(segments, unified, 1);
    expect(at(unified, 'unified', unifiedSecond)).toEqual({ kind: 'removed', a: 40, pair: 40, index: 1 });
    expect(at(unified, 'unified', unifiedSecond + 1)).toEqual({ kind: 'removed', a: 41, pair: undefined, index: 1 });
    expect(at(unified, 'unified', unifiedSecond + 2)).toEqual({ kind: 'added', b: 40, pair: 40, index: 1 });
    const third = changeRow(segments, unified, 2);
    expect(at(unified, 'unified', third)).toEqual({ kind: 'added', b: 99, pair: undefined, index: 2 });
  });

  it('the change at or after a row (the last past the end); lines changed, added and removed', () => {
    const segments = buildSegments(changes, lines);
    const starts = rowStarts(segments, 'split');
    expect(changeAtOrAfter(segments, starts, 0)).toBe(0);
    expect(changeAtOrAfter(segments, starts, changeRow(segments, starts, 1) + 1)).toBe(1);
    expect(changeAtOrAfter(segments, starts, starts[starts.length - 1] - 1)).toBe(2);
    expect(changeAtOrAfter([{ kind: 'fold', a: 0, b: 0, count: 5 }], [0, 1], 0)).toBe(-1);
    expect(countLines(changes)).toEqual({ changed: 2, added: 1, removed: 1 });
  });

  it('no changes: the file folded', () => {
    expect(buildSegments([], { a: 5, b: 5 })).toEqual([{ kind: 'fold', a: 0, b: 0, count: 5 }]);
  });
});

describe('What changed in a line', () => {
  it('the cells changed, not the whole line', () => {
    expect(differences('1,Ann,Rome,12', '1,Anna,Rome,15')).toEqual({ x: [[2, 5], [11, 13]], y: [[2, 6], [12, 14]] });
  });

  it('two words changed: one change with the space between them', () => {
    const x = '7,North Billport,India';
    const y = '7,"Nowhere, really",India';
    expect(differences(x, y)).toEqual({ x: [[2, 16]], y: [[2, 19]] });
  });

  it('the same line: nothing; a line too long to compare word by word: between its same start and end', () => {
    expect(differences('a,b', 'a,b')).toEqual({ x: [], y: [] });
    const long = (middle) => `${'w '.repeat(600)}${middle}${' z'.repeat(600)}`;
    const found = differences(long('old'), long('new'));
    expect(found.x).toEqual([[1200, 1203]]);
    expect(found.y).toEqual([[1200, 1203]]);
  });
});
