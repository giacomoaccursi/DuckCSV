/**
 * The rows of the changes view (see changes-main.js), from the lines that
 * changed: each change with a few lines around it, the lines between
 * folded into one row (opened with a click). Side by side, a change's
 * lines removed and added face each other; unified, the removed come first.
 * Nothing here reads a line's text: rows say which lines they show.
 */

/** Lines shown around a change. */
export const CONTEXT = 3;

/**
 * The view's parts, in order:
 * - `{ kind: 'fold', a, b, count }`: `count` lines the same, folded (a, b: their first line in each file)
 * - `{ kind: 'same', a, b, count }`
 * - `{ kind: 'change', a, aCount, b, bCount, index }`
 * @param {number[][]} changes - [aStart, aEnd, bStart, bEnd] each, in order
 * @param {{ a: number, b: number }} lines - each file's number of lines
 * @param {Set<number>} opened - folds opened, by their first line in the first file
 */
export function buildSegments(changes, lines, opened = new Set()) {
  const segments = [];
  const same = (a, b, count) => {
    if (count <= 0) { return; }
    const last = segments[segments.length - 1];
    if (last && last.kind === 'same' && last.a + last.count === a) { last.count += count; return; }
    segments.push({ kind: 'same', a, b, count });
  };
  /** Lines [a, a + count) the same: `before` shown at its start, `after` at its end, the rest folded. */
  const between = (a, b, count, before, after) => {
    const hidden = count - before - after;
    // A fold of one line hides nothing worth a row
    if (hidden < 2 || opened.has(a + before)) { same(a, b, count); return; }
    same(a, b, before);
    segments.push({ kind: 'fold', a: a + before, b: b + before, count: hidden });
    same(a + before + hidden, b + before + hidden, after);
  };
  let a = 0;
  let b = 0;
  changes.forEach(([a0, a1, b0, b1], index) => {
    between(a, b, a0 - a, index === 0 ? 0 : CONTEXT, CONTEXT);
    segments.push({ kind: 'change', a: a0, aCount: a1 - a0, b: b0, bCount: b1 - b0, index });
    a = a1;
    b = b1;
  });
  between(a, b, lines.a - a, changes.length === 0 ? 0 : CONTEXT, 0);
  return segments;
}

/** Rows of a part: one for a fold; side by side, a change's lines face each other. */
export function rowsOf(segment, mode) {
  if (segment.kind === 'fold') { return 1; }
  if (segment.kind === 'same') { return segment.count; }
  return mode === 'split' ? Math.max(segment.aCount, segment.bCount) : segment.aCount + segment.bCount;
}

/** Where each part's rows start; the last number: all the rows. */
export function rowStarts(segments, mode) {
  const starts = new Array(segments.length + 1);
  starts[0] = 0;
  for (let i = 0; i < segments.length; i++) { starts[i + 1] = starts[i] + rowsOf(segments[i], mode); }
  return starts;
}

/** The part row `row` is in (its index). */
export function segmentAt(starts, row) {
  let low = 0;
  let high = starts.length - 2;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (starts[middle] <= row) { low = middle; } else { high = middle - 1; }
  }
  return low;
}

/**
 * What row `row` shows:
 * - `{ kind: 'fold', segment }`
 * - `{ kind: 'same', a, b }`
 * - side by side, `{ kind: 'change', a, b, index }` (a or b undefined past a side's lines)
 * - unified, `{ kind: 'removed', a, pair, index }` or `{ kind: 'added', b, pair, index }` (pair: the line it faces)
 */
export function rowAt(segments, starts, mode, row) {
  const i = segmentAt(starts, row);
  const segment = segments[i];
  const offset = row - starts[i];
  if (segment.kind === 'fold') { return { kind: 'fold', segment }; }
  if (segment.kind === 'same') { return { kind: 'same', a: segment.a + offset, b: segment.b + offset }; }
  const { a, aCount, b, bCount, index } = segment;
  if (mode === 'split') {
    return { kind: 'change', a: offset < aCount ? a + offset : undefined, b: offset < bCount ? b + offset : undefined, index };
  }
  if (offset < aCount) { return { kind: 'removed', a: a + offset, pair: offset < bCount ? b + offset : undefined, index }; }
  const added = offset - aCount;
  return { kind: 'added', b: b + added, pair: added < aCount ? a + added : undefined, index };
}

/** The first row of change `index`. */
export function changeRow(segments, starts, index) {
  const i = segments.findIndex(s => s.kind === 'change' && s.index === index);
  return i < 0 ? 0 : starts[i];
}

/** The change shown at or after row `row` (the last one past the end); -1 if none. */
export function changeAtOrAfter(segments, starts, row) {
  for (let i = segmentAt(starts, row); i < segments.length; i++) {
    if (segments[i].kind === 'change') { return segments[i].index; }
  }
  for (let i = segments.length - 1; i >= 0; i--) {
    if (segments[i].kind === 'change') { return segments[i].index; }
  }
  return -1;
}

/** Lines changed (removed and added facing each other), added and removed. */
export function countLines(changes) {
  let changed = 0;
  let added = 0;
  let removed = 0;
  for (const [a0, a1, b0, b1] of changes) {
    const both = Math.min(a1 - a0, b1 - b0);
    changed += both;
    removed += a1 - a0 - both;
    added += b1 - b0 - both;
  }
  return { changed, added, removed };
}

// ─── What changed in a line ─────────────────────────────────────────────────

/** Most tokens compared exactly (their counts multiplied); past it, the line's ends only. */
const TOKEN_PAIRS = 250_000;

/**
 * Where two lines differ, as character ranges [start, end) of each: the
 * words and separators not in both (in the same order); of lines too long
 * for that, what is between their same start and end.
 */
export function differences(x, y) {
  if (x === y) { return { x: [], y: [] }; }
  const tx = tokens(x);
  const ty = tokens(y);
  if (tx.length * ty.length > TOKEN_PAIRS) { return ends(x, y); }
  // Longest common run of tokens (dynamic programming, from the end)
  const n = tx.length;
  const m = ty.length;
  const table = new Int32Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * (m + 1) + j] = tx[i] === ty[j]
        ? table[(i + 1) * (m + 1) + j + 1] + 1
        : Math.max(table[(i + 1) * (m + 1) + j], table[i * (m + 1) + j + 1]);
    }
  }
  // Each token kept: the one it is matched with (+1; 0: not kept)
  const keptX = new Int32Array(n);
  const keptY = new Int32Array(m);
  for (let i = 0, j = 0; i < n && j < m;) {
    if (tx[i] === ty[j]) { keptX[i] = j + 1; keptY[j] = i + 1; i++; j++; }
    else if (table[(i + 1) * (m + 1) + j] >= table[i * (m + 1) + j + 1]) { i++; }
    else { j++; }
  }
  // A lone space or comma between two words changed is part of the change ("North Billport")
  joinAcross(tx, keptX, keptY);
  joinAcross(ty, keptY, keptX);
  return { x: ranges(tx, keptX), y: ranges(ty, keptY) };
}

function joinAcross(list, kept, other) {
  for (let i = 1; i < list.length - 1; i++) {
    if (kept[i] && !kept[i - 1] && !kept[i + 1] && list[i].length === 1 && !/[\p{L}\p{N}_]/u.test(list[i])) {
      other[kept[i] - 1] = 0;
      kept[i] = 0;
    }
  }
}

/** Words (letters, digits), and every other character on its own. */
function tokens(text) {
  return text.match(/[\p{L}\p{N}_]+|[\s\S]/gu) || [];
}

/** The character ranges of the tokens not kept, those next to each other joined. */
function ranges(list, kept) {
  const out = [];
  let at = 0;
  for (let i = 0; i < list.length; i++) {
    const end = at + list[i].length;
    if (!kept[i]) {
      const last = out[out.length - 1];
      if (last && last[1] === at) { last[1] = end; } else { out.push([at, end]); }
    }
    at = end;
  }
  return out;
}

/** What is between two texts' same start and same end. */
function ends(x, y) {
  let start = 0;
  const shorter = Math.min(x.length, y.length);
  while (start < shorter && x[start] === y[start]) { start++; }
  let end = 0;
  while (end < shorter - start && x[x.length - 1 - end] === y[y.length - 1 - end]) { end++; }
  const range = (text) => start < text.length - end ? [[start, text.length - end]] : [];
  return { x: range(x), y: range(y) };
}
