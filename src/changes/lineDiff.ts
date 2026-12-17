/**
 * Which lines of two files differ, from their indexes (see lineIndex) — or
 * which rows of two tables, from their rows' hashes (see tableDiff).
 *
 * Lines found once in each file and in the same order are matched first
 * (patience diff), which splits a large file into small gaps; each gap is
 * then diffed exactly (Myers) within a budget, and past it shown as its
 * lines replaced. Lines the same at both ends are never looked at twice:
 * a few cells changed in a million lines is a few small gaps.
 */

/** What is compared: a hash of 64 bits of each line (or row), in two halves. */
export interface Hashes {
  readonly count: number;
  readonly h1: Uint32Array;
  readonly h2: Uint32Array;
}

/** Lines [aStart, aEnd) of the first file became [bStart, bEnd) of the second; the lines between changes are the same. */
export type LineChange = [aStart: number, aEnd: number, bStart: number, bEnd: number];

/** Steps of an exact diff of one gap before it is given up (its lines shown replaced instead). */
const MYERS_BUDGET = 4_000_000;

export function diffLines(a: Hashes, b: Hashes): LineChange[] {
  // A line's hashes mix in its length (see lineIndex)
  const same = (i: number, j: number) => a.h1[i] === b.h1[j] && a.h2[i] === b.h2[j];
  const changes: LineChange[] = [];
  const gaps: LineChange[] = [[0, a.count, 0, b.count]];
  while (gaps.length > 0) {
    let [a0, a1, b0, b1] = gaps.pop()!;
    while (a0 < a1 && b0 < b1 && same(a0, b0)) { a0++; b0++; }
    while (a1 > a0 && b1 > b0 && same(a1 - 1, b1 - 1)) { a1--; b1--; }
    if (a0 === a1 && b0 === b1) { continue; }
    if (a0 === a1 || b0 === b1) { changes.push([a0, a1, b0, b1]); continue; }
    const anchors = uniqueAnchors(a, b, a0, a1, b0, b1, same);
    if (anchors.length > 0) {
      let i = a0;
      let j = b0;
      for (let k = 0; k < anchors.length; k += 2) {
        gaps.push([i, anchors[k], j, anchors[k + 1]]);
        i = anchors[k] + 1;
        j = anchors[k + 1] + 1;
      }
      gaps.push([i, a1, j, b1]);
      continue;
    }
    if (!myers(a0, a1, b0, b1, same, changes)) { changes.push([a0, a1, b0, b1]); }
  }
  changes.sort((x, y) => x[0] - y[0] || x[2] - y[2]);
  // Changes that touch are one
  const joined: LineChange[] = [];
  for (const change of changes) {
    const last = joined[joined.length - 1];
    if (last && last[1] === change[0] && last[3] === change[2]) {
      last[1] = change[1];
      last[3] = change[3];
    } else {
      joined.push([...change]);
    }
  }
  return joined;
}

/** A line's hashes as one number (53 bits) to look it up by. */
function keyOf(index: Hashes, i: number): number {
  return index.h1[i] * 0x200000 + (index.h2[i] & 0x1fffff);
}

/**
 * Lines found once in each range, matched (the longest run of them in the
 * same order in both): [a, b, a, b, …], in order.
 */
function uniqueAnchors(
  a: Hashes, b: Hashes, a0: number, a1: number, b0: number, b1: number,
  same: (i: number, j: number) => boolean
): number[] {
  // Each line's key → its line, or -1 if found more than once
  const inA = new Map<number, number>();
  for (let i = a0; i < a1; i++) {
    const key = keyOf(a, i);
    inA.set(key, inA.has(key) ? -1 : i);
  }
  const inB = new Map<number, number>();
  for (let j = b0; j < b1; j++) {
    const key = keyOf(b, j);
    if (inA.has(key)) { inB.set(key, inB.has(key) ? -1 : j); }
  }
  // The pairs, in the second file's order
  const pairsA: number[] = [];
  const pairsB: number[] = [];
  for (let j = b0; j < b1; j++) {
    const key = keyOf(b, j);
    const i = inA.get(key);
    if (i === undefined || i < 0 || inB.get(key) !== j || !same(i, j)) { continue; }
    pairsA.push(i);
    pairsB.push(j);
  }
  if (pairsA.length === 0) { return []; }
  // Longest increasing run of their lines in the first file (patience sorting)
  const tails: number[] = [];
  const previous = new Int32Array(pairsA.length);
  for (let k = 0; k < pairsA.length; k++) {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (pairsA[tails[middle]] < pairsA[k]) { low = middle + 1; } else { high = middle; }
    }
    previous[k] = low > 0 ? tails[low - 1] : -1;
    tails[low] = k;
  }
  const run: number[] = new Array(tails.length * 2);
  for (let k = tails[tails.length - 1], n = tails.length - 1; k >= 0; k = previous[k], n--) {
    run[n * 2] = pairsA[k];
    run[n * 2 + 1] = pairsB[k];
  }
  return run;
}

/**
 * Myers' diff of lines [a0, a1) and [b0, b1), its changes added to
 * `changes`; false (none added) past the budget.
 */
function myers(
  a0: number, a1: number, b0: number, b1: number,
  same: (i: number, j: number) => boolean, changes: LineChange[]
): boolean {
  const n = a1 - a0;
  const m = b1 - b0;
  const max = n + m;
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let steps = 0;
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice(offset - d - 1, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && same(a0 + x, b0 + y)) { x++; y++; steps++; }
      v[offset + k] = x;
      steps++;
      if (x >= n && y >= m) { found = d; break; }
    }
    if (steps > MYERS_BUDGET) { return false; }
  }
  // Back from the end: each step down or right is a line added or removed
  const edits: [number, number, number, number][] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const row = trace[d];
    // row holds v[-d-1 .. d+1] as it was before step d
    const at = (k: number) => row[k + d + 1];
    const k = x - y;
    const fromDown = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const previousK = fromDown ? k + 1 : k - 1;
    const previousX = at(previousK);
    const previousY = previousX - previousK;
    // The diagonal walked after the step
    while (x > previousX + (fromDown ? 0 : 1) && y > previousY + (fromDown ? 1 : 0)) { x--; y--; }
    if (fromDown) { edits.push([x, x, y - 1, y]); } else { edits.push([x - 1, x, y, y]); }
    x = previousX;
    y = previousY;
  }
  for (const [ea0, ea1, eb0, eb1] of edits.reverse()) {
    changes.push([a0 + ea0, a0 + ea1, b0 + eb0, b0 + eb1]);
  }
  return true;
}
