/**
 * The changes view (see ChangesPanel): the file on disk next to what Save
 * would write — a large text file's lines, a Parquet file's rows of cells.
 * Only the rows in sight are drawn (a table's: only its columns in sight),
 * and only what they show asked for: a file of millions of lines, of a few
 * very long ones, or of hundreds of columns opens at once. F7 / Shift+F7
 * go from change to change (and to what changed in it, far across); a
 * folded run of lines the same opens with a click.
 */

import {
  buildSegments, rowStarts, rowAt, segmentAt, changeRow, changeAtOrAfter, countLines, differences,
} from './changes-layout.js';
import { tableColumns, sameColumns, headerCells, rowCells, changedCells, offsetsOf, columnRange } from './changes-table.js';

const vscode = acquireVsCodeApi();
const ROW = 20;
/** Highest the scrolled area is made (webviews cut taller elements): past it, rows are placed by proportion. */
const MAX_HEIGHT = 15_000_000;
/** Lines kept read; past it, those out of sight are let go. */
const KEPT = 20_000;

const saved = vscode.getState() || {};
const view = {
  diff: undefined,
  mode: saved.mode === 'unified' ? 'unified' : 'split',
  /** A table's: only the columns changed shown. */
  onlyChanged: !!saved.onlyChanged,
  /** A table's columns shown (see changes-table.tableColumns). */
  columns: undefined,
  opened: new Set(),
  segments: [],
  starts: [0],
  current: -1,
  /** Line texts read, by "a:12" / "b:40"; a table's rows, their cells read (by column) */
  texts: new Map(),
  asked: new Set(),
  /** A table's cells asked for, by row ("a:12"): their columns */
  askedCells: new Map(),
  /** A table's columns drawn in each pane ('a', 'b'; unified 'all'): [first, end) */
  ranges: {},
  requestId: 0,
  /** What changed in a pair of lines, by "12:40". */
  marks: new Map(),
  drawing: false,
  /** Gone to a change: bring what changed in it into sight across, once drawn. */
  reveal: false,
  /** The notice shown (why what is shown is out of date), and its message. */
  notice: undefined,
  noticeMessage: undefined,
  /** Its preview is open: it can compare again. */
  previewOpen: true,
  /** A change being put back (until compared again). */
  reverting: false,
};

const el = {
  file: document.getElementById('cvFile'),
  stats: document.getElementById('cvStats'),
  at: document.getElementById('cvAt'),
  prev: document.getElementById('cvPrev'),
  next: document.getElementById('cvNext'),
  split: document.getElementById('cvSplit'),
  unified: document.getElementById('cvUnified'),
  refresh: document.getElementById('cvRefresh'),
  discard: document.getElementById('cvDiscard'),
  revert: document.getElementById('cvRevert'),
  only: document.getElementById('cvOnly'),
  notice: document.getElementById('cvNotice'),
  body: document.getElementById('cvBody'),
  sizer: document.querySelector('#cvBody .cv-sizer'),
  view: document.querySelector('#cvBody .cv-view'),
  loading: document.getElementById('cvLoading'),
};

// ─── Messages ────────────────────────────────────────────────────────────────

window.addEventListener('message', (event) => {
  const message = event.data;
  switch (message.type) {
    case 'diff': show(message); break;
    case 'lines': received(message); break;
    case 'stale':
      notice(message.reason);
      // Nothing put back until compared again
      showCurrent();
      draw();
      break;
    case 'previewClosed':
      view.previewOpen = false;
      el.refresh.disabled = true;
      el.discard.disabled = true;
      // Said what is out of date: said again, without comparing again
      notice(message.unsaved ? 'closed' : view.notice);
      showCurrent();
      draw();
      break;
    case 'failed':
      el.loading.classList.add('hidden');
      notice('failed', message.message);
      break;
    case 'revertFailed':
      view.reverting = false;
      notice('revert', message.message);
      // Its » buttons back
      showCurrent();
      draw();
      break;
  }
});

function show(diff) {
  const keepRow = view.diff && view.diff.fileName === diff.fileName ? firstRow() : 0;
  view.diff = diff;
  view.opened = new Set();
  view.texts.clear();
  view.asked.clear();
  view.askedCells.clear();
  view.marks.clear();
  if (diff.header) {
    view.texts.set('a:0', diff.header.a);
    view.texts.set('b:0', diff.header.b);
  }
  el.loading.classList.add('hidden');
  el.body.classList.remove('hidden');
  view.previewOpen = true;
  view.reverting = false;
  el.refresh.disabled = false;
  el.discard.disabled = false;
  notice(undefined);
  el.file.textContent = diff.fileName;
  el.file.title = `As of ${new Date(diff.time).toLocaleTimeString()}`;
  const counted = (counts) => Object.entries(counts).filter(([, n]) => n > 0).map(([what, n]) => `${n.toLocaleString('en-US')} ${what}`).join(', ');
  const lines = counted(countLines(diff.changes));
  const stats = [];
  if (lines) { stats.push(`${diff.table ? 'Rows' : 'Lines'}: ${lines}`); }
  if (diff.table) {
    const { a, b } = diff.table.columns;
    const before = new Map(a.map(c => [c.name, c.type]));
    const after = new Set(b.map(c => c.name));
    const columns = counted({
      added: b.filter(c => !before.has(c.name)).length,
      removed: a.filter(c => !after.has(c.name)).length,
      'with a new type': b.filter(c => before.has(c.name) && before.get(c.name) !== c.type).length,
    });
    // Only their order changed: Save writes them so
    const moved = !columns && !sameColumns(diff.table);
    if (columns || moved) { stats.push(`Columns: ${columns || 'moved'}`); }
  }
  el.stats.textContent = stats.length === 0 ? 'No differences' : stats.join(' · ');
  el.only.classList.toggle('hidden', !diff.table);
  el.only.disabled = !!diff.table && !diff.table.changedColumns;
  el.only.title = el.only.disabled ? 'Too many rows changed to tell which columns' : '';
  layout();
  view.current = -1;
  scrollToRow(keepRow);
  if (keepRow === 0 && diff.changes.length > 0) { go(0); }
  el.body.focus();
}

function received({ got }) {
  for (const [side, from, lines, columns] of got) {
    lines.forEach((line, i) => {
      const key = `${side}:${from + i}`;
      if (!columns) { view.texts.set(key, line); return; }
      // A table's row: the cells read added to those it had
      const row = view.texts.get(key) || [];
      columns.forEach((column, k) => { row[column] = line[k]; });
      view.texts.set(key, row);
    });
  }
  draw();
}

/** A line of a side to show; asked for if not read yet. */
function text(side, line, wanted) {
  const key = `${side}:${line}`;
  const known = view.texts.get(key);
  if (known === undefined && !view.asked.has(key)) { wanted.push([side, line]); }
  return known;
}

function ask(wanted) {
  if (wanted.length === 0) { return; }
  if (view.texts.size > KEPT) { view.texts.clear(); view.asked.clear(); view.marks.clear(); }
  // Runs of lines next to each other, one request for all
  wanted.sort((x, y) => (x[0] === y[0] ? x[1] - y[1] : x[0] < y[0] ? -1 : 1));
  const want = [];
  for (const [side, line] of wanted) {
    view.asked.add(`${side}:${line}`);
    const last = want[want.length - 1];
    if (last && last[0] === side && last[2] === line) { last[2] = line + 1; } else { want.push([side, line, line + 1]); }
  }
  vscode.postMessage({ type: 'lines', requestId: ++view.requestId, want });
}

// ─── Layout and scrolling ────────────────────────────────────────────────────

function layout() {
  const diff = view.diff;
  view.segments = buildSegments(diff.changes, diff.lines, view.opened);
  view.starts = rowStarts(view.segments, view.mode);
  el.split.classList.toggle('active', view.mode === 'split');
  el.unified.classList.toggle('active', view.mode === 'unified');
  el.split.setAttribute('aria-pressed', String(view.mode === 'split'));
  el.unified.setAttribute('aria-pressed', String(view.mode === 'unified'));
  el.view.className = `cv-view cv-${view.mode}${diff.table ? ' cv-table' : ''}`;
  view.columns = diff.table ? tableColumns(diff.table, view.mode, view.onlyChanged) : undefined;
  el.only.classList.toggle('active', view.onlyChanged);
  el.view.classList.toggle('cv-revertable', !!diff.revertable);
  el.revert.classList.toggle('hidden', !diff.revertable);
  el.only.setAttribute('aria-pressed', String(view.onlyChanged));
  // Line numbers as wide as the largest
  el.view.style.setProperty('--num', `${Math.max(diff.lines.a, diff.lines.b, 1).toLocaleString('en-US').length}ch`);
  el.view.innerHTML = view.mode === 'split'
    ? '<div class="cv-pane" data-side="a"><div class="cv-head"></div><div class="cv-rows"></div></div>' +
      '<div class="cv-pane" data-side="b"><div class="cv-head"></div><div class="cv-rows"></div></div>'
    : '<div class="cv-pane"><div class="cv-head"></div><div class="cv-rows"></div></div>';
  // No first line to keep in sight (a JSON file)
  if (!diff.header && !diff.table) { for (const head of el.view.querySelectorAll('.cv-head')) { head.remove(); } }
  // Side by side, both sides scroll across together
  const panes = [...el.view.querySelectorAll('.cv-pane')];
  for (const pane of panes) {
    pane.addEventListener('scroll', () => {
      for (const other of panes) { if (other !== pane && other.scrollLeft !== pane.scrollLeft) { other.scrollLeft = pane.scrollLeft; } }
      // A table's columns: those come into sight drawn
      if (view.diff && view.diff.table) { draw(); }
    });
  }
  sizeRows();
}

const totalRows = () => view.starts[view.starts.length - 1];
const headerHeight = () => (view.diff && (view.diff.header || view.diff.table) ? ROW : 0);
const rowsInSight = () => Math.max(1, Math.floor((el.body.clientHeight - headerHeight()) / ROW));

function sizeRows() {
  el.sizer.style.height = `${Math.min(totalRows() * ROW, MAX_HEIGHT) + headerHeight()}px`;
  el.view.style.height = `${el.body.clientHeight}px`;
  draw();
}

/** The first row in sight, and how much of it is scrolled out of sight (px). */
function scrollPosition() {
  const total = totalRows();
  const top = el.body.scrollTop;
  if (total * ROW <= MAX_HEIGHT) {
    const first = Math.floor(top / ROW);
    return { first, shift: top - first * ROW };
  }
  const range = el.body.scrollHeight - el.body.clientHeight;
  const exact = range > 0 ? (top / range) * Math.max(0, total - rowsInSight()) : 0;
  const first = Math.floor(exact);
  return { first, shift: (exact - first) * ROW };
}

const firstRow = () => scrollPosition().first;

function scrollToRow(row) {
  const total = totalRows();
  if (total * ROW <= MAX_HEIGHT) {
    el.body.scrollTop = row * ROW;
  } else {
    const range = el.body.scrollHeight - el.body.clientHeight;
    el.body.scrollTop = (row / Math.max(1, total - rowsInSight())) * range;
  }
  draw();
}

// ─── Drawing ─────────────────────────────────────────────────────────────────

function draw() {
  if (view.drawing || !view.diff) { return; }
  view.drawing = true;
  requestAnimationFrame(() => {
    view.drawing = false;
    drawNow();
  });
}

function drawNow() {
  const { first, shift } = scrollPosition();
  const total = totalRows();
  const last = Math.min(total, first + rowsInSight() + 2);
  if (view.diff.table) { drawTable(first, last, shift); return; }
  const wanted = [];
  const rows = [];
  for (let r = first; r < last; r++) { rows.push(rowOf(r)); }
  // Read ahead a screen each way
  const ahead = rowsInSight();
  for (let r = Math.max(0, first - ahead); r < Math.min(total, last + ahead); r++) {
    if (r >= first && r < last) { continue; }
    want(rowAt(view.segments, view.starts, view.mode, r), wanted);
  }
  const panes = [...el.view.querySelectorAll('.cv-pane')];
  const lineZero = rows.some(row => row.a === 0 || row.b === 0);
  if (view.mode === 'split') {
    for (const pane of panes) {
      const side = pane.dataset.side;
      const head = pane.querySelector('.cv-head');
      if (head) { head.innerHTML = header(side, lineZero); }
      const html = rows.map(row => splitRow(row, side, wanted)).join('');
      const box = pane.querySelector('.cv-rows');
      box.innerHTML = html;
      box.style.transform = `translateY(${-shift}px)`;
    }
  } else {
    const pane = panes[0];
    const head = pane.querySelector('.cv-head');
    if (head) { head.innerHTML = header('b', lineZero); }
    const box = pane.querySelector('.cv-rows');
    box.innerHTML = rows.map(row => unifiedRow(row, wanted)).join('');
    box.style.transform = `translateY(${-shift}px)`;
  }
  ask(wanted);
  showCurrent();
  if (view.reveal) { revealMark(); }
}

/**
 * A table's rows [first, last) drawn, with only the columns in sight across
 * (and half a screen each way); their cells (and a screen of rows each way)
 * read if they were not.
 */
function drawTable(first, last, shift) {
  const table = view.diff.table;
  const total = totalRows();
  const panes = [...el.view.querySelectorAll('.cv-pane')];
  // The columns drawn in each pane, and the cells each side needs for them
  const need = { a: new Set(), b: new Set() };
  for (const pane of panes) {
    const key = pane.dataset.side || 'all';
    const columns = view.columns[key];
    const gutter = gutterOf(pane.querySelector('.cv-header'));
    const margin = pane.clientWidth / 2;
    const range = columnRange(offsetsOf(columns), pane.scrollLeft - margin, pane.clientWidth - gutter + 2 * margin);
    view.ranges[key] = range;
    for (const column of columns.slice(range[0], range[1])) {
      for (const side of key === 'all' ? ['a', 'b'] : [key]) {
        const i = table.columns[side].findIndex(c => c.name === column.name);
        if (i >= 0) { need[side].add(i); }
      }
    }
  }
  const rows = [];
  for (let r = first; r < last; r++) { rows.push(rowOf(r)); }
  for (const pane of panes) {
    const side = pane.dataset.side;
    pane.querySelector('.cv-head').innerHTML = header(side || 'b', false);
    const box = pane.querySelector('.cv-rows');
    box.innerHTML = rows.map(row => side ? splitRow(row, side, []) : unifiedRow(row, [])).join('');
    box.style.transform = `translateY(${-shift}px)`;
  }
  // The cells not read of the rows in sight, and of a screen each way
  const wanted = { a: new Set(), b: new Set() };
  const ahead = rowsInSight();
  for (let r = Math.max(0, first - ahead); r < Math.min(total, last + ahead); r++) {
    for (const [side, line] of linesOf(rowAt(view.segments, view.starts, view.mode, r))) {
      if (missing(side, line, need[side])) { wanted[side].add(line); }
    }
  }
  askCells(need, wanted);
  showCurrent();
  if (view.reveal) { revealMark(); }
}

/** The lines (rows) of each side a row shows. */
function linesOf(row) {
  if (row.kind === 'fold') { return []; }
  if (row.kind === 'same') {
    // A table whose columns changed: its rows the same differ in those
    return view.diff.table && !sameColumns(view.diff.table) ? [['a', row.a], ['b', row.b]] : [['b', row.b]];
  }
  const lines = [];
  if (row.a !== undefined) { lines.push(['a', row.a]); }
  if (row.b !== undefined) { lines.push(['b', row.b]); }
  if (row.pair !== undefined) { lines.push([row.kind === 'removed' ? 'b' : 'a', row.pair]); }
  return lines;
}

/** A table's row lacks cells of these columns, not asked for yet. */
function missing(side, line, columns) {
  const key = `${side}:${line}`;
  const row = view.texts.get(key);
  const asked = view.askedCells.get(key);
  for (const column of columns) {
    if ((!row || row[column] === undefined) && !(asked && asked.has(column))) { return true; }
  }
  return false;
}

/** Ask for the cells of `need`'s columns of the rows `wanted`, one request for both sides. */
function askCells(need, wanted) {
  if (wanted.a.size === 0 && wanted.b.size === 0) { return; }
  if (view.texts.size > KEPT) { view.texts.clear(); view.askedCells.clear(); }
  const want = [];
  for (const side of ['a', 'b']) {
    const columns = [...need[side]].sort((x, y) => x - y);
    if (wanted[side].size === 0 || columns.length === 0) { continue; }
    for (const line of [...wanted[side]].sort((x, y) => x - y)) {
      const key = `${side}:${line}`;
      const asked = view.askedCells.get(key) || new Set();
      columns.forEach(column => asked.add(column));
      view.askedCells.set(key, asked);
      const last = want[want.length - 1];
      if (last && last[0] === side && last[2] === line) { last[2] = line + 1; } else { want.push([side, line, line + 1, columns]); }
    }
  }
  if (want.length > 0) { vscode.postMessage({ type: 'lines', requestId: ++view.requestId, want }); }
}

/**
 * A table's change: the columns changed in it brought into sight across,
 * the next out of sight to the right (`by` < 0: to the left; 0: the first);
 * false if none.
 */
function revealColumn(by) {
  const table = view.diff.table;
  const names = (table.changedIn && table.changedIn[view.current]) || [];
  const pane = el.view.querySelector(view.mode === 'split' ? '.cv-pane[data-side=b]' : '.cv-pane');
  if (!pane || names.length === 0 || pane.clientWidth === 0) { return false; }
  const columns = view.columns[pane.dataset.side || 'all'];
  const offsets = offsetsOf(columns);
  const gutter = gutterOf(pane.querySelector('.cv-header'));
  const left = pane.scrollLeft;
  const right = left + pane.clientWidth - gutter;
  const spans = names.map(name => columns.findIndex(c => c.name === name)).filter(i => i >= 0).map(i => [offsets[i], offsets[i + 1]]);
  const target = by > 0 ? spans.filter(([start]) => start >= right).sort((x, y) => x[0] - y[0])[0]
    : by < 0 ? spans.filter(([, end]) => end <= left).sort((x, y) => y[0] - x[0])[0]
      : (spans.some(([start, end]) => start >= left && end <= right) ? undefined : spans.sort((x, y) => x[0] - y[0])[0]);
  if (!target) { return false; }
  pane.scrollLeft = Math.max(0, target[0] - 40);
  return true;
}

/**
 * The next place changed in the current change's lines (`by` < 0: the one
 * before) out of sight across, brought into sight; false if none.
 */
function revealNext(by) {
  if (view.diff.table) { return revealColumn(by); }
  const pane = el.view.querySelector('.cv-current mark')?.closest('.cv-pane');
  if (!pane) { return false; }
  const box = pane.getBoundingClientRect();
  // Not laid out (hidden): nothing is out of sight
  if (box.width === 0) { return false; }
  const marks = [...pane.querySelectorAll('.cv-current mark')].map(mark => mark.getBoundingClientRect());
  const gutter = gutterOf(pane.querySelector('.cv-current'));
  const next = by > 0
    ? marks.filter(at => at.left >= box.right).sort((x, y) => x.left - y.left)[0]
    : marks.filter(at => at.right <= box.left + gutter).sort((x, y) => y.left - x.left)[0];
  if (!next) { return false; }
  pane.scrollLeft = Math.max(0, pane.scrollLeft + next.left - (box.left + gutter) - 40);
  return true;
}

/** Width of a row's line numbers (and sign), which stay at the left over its text. */
function gutterOf(row) {
  return row ? [...row.querySelectorAll('.cv-num, .cv-sign')].reduce((width, node) => width + node.getBoundingClientRect().width, 0) : 0;
}

/** Gone to a change: what changed in it in sight across (a long line's change may be far to the right). */
function revealMark() {
  if (view.diff.table) {
    view.reveal = false;
    revealColumn(0);
    return;
  }
  const mark = el.view.querySelector('.cv-current mark');
  const waiting = el.view.querySelector('.cv-current .cv-waiting');
  if (!mark) {
    // Its lines not read yet: once they are
    if (!waiting) { view.reveal = false; }
    return;
  }
  view.reveal = false;
  const pane = mark.closest('.cv-pane');
  const gutter = gutterOf(mark.closest('.cv-row'));
  const box = pane.getBoundingClientRect();
  const at = mark.getBoundingClientRect();
  if (at.left < box.left + gutter || at.right > box.right) {
    pane.scrollLeft = Math.max(0, pane.scrollLeft + at.left - (box.left + gutter) - 40);
  }
}

/** The lines a row needs, not read yet, added to `wanted`. */
function want(row, wanted) {
  for (const [side, line] of linesOf(row)) { text(side, line, wanted); }
}

/** The pinned first line (a CSV file's column names), unless line 1 is in sight. */
function header(side, lineZero) {
  const diff = view.diff;
  if (diff.table) {
    const key = view.mode === 'split' ? side : 'all';
    const gutter = view.mode === 'split' ? '<span class="cv-num"></span>' : '<span class="cv-num"></span><span class="cv-num"></span><span class="cv-sign"></span>';
    return `<div class="cv-row cv-header">${gutter}${headerCells(view.columns[key], view.ranges[key])}</div>`;
  }
  if (!diff.header || lineZero) { return ''; }
  const line = (n) => `<span class="cv-num">${n}</span>`;
  const value = side === 'a' ? diff.header.a : diff.header.b;
  if (view.mode === 'split') {
    return `<div class="cv-row cv-header" title="The file's first line">${line(1)}${lineHtml(value, [])}</div>`;
  }
  return `<div class="cv-row cv-header" title="The file's first line">${line(1)}${line(1)}<span class="cv-sign"></span>${lineHtml(value, [])}</div>`;
}

function foldRow(row) {
  const count = row.segment.count;
  return `<div class="cv-row cv-fold" data-fold="${row.segment.a}" role="button" tabindex="-1" title="Show these lines">` +
    `<span class="cv-fold-text">⋯ ${count.toLocaleString('en-US')} unchanged ${view.diff.table ? 'row' : 'line'}${count === 1 ? '' : 's'} ⋯</span></div>`;
}

const number = (line) => `<span class="cv-num">${line === undefined ? '' : (line + 1).toLocaleString('en-US')}</span>`;

/** Row `r`, and whether it is the first of its change (where its » is). */
function rowOf(r) {
  const row = rowAt(view.segments, view.starts, view.mode, r);
  return { ...row, first: view.starts[segmentAt(view.starts, r)] === r };
}

/** The line number of a change's row; on its first row (on the side of what Save would write), the » putting it back. */
function changeNumber(line, row, side) {
  const revert = view.diff.revertable && row.first && side !== 'a'
    ? `<button class="cv-revert" data-revert="${row.index}" tabindex="-1" title="Revert this change: put it back as it is on disk"${canRevert() ? '' : ' disabled'}>»</button>`
    : '';
  return `<span class="cv-num">${revert}${line === undefined ? '' : (line + 1).toLocaleString('en-US')}</span>`;
}

function splitRow(row, side, wanted) {
  if (row.kind === 'fold') { return foldRow(row); }
  if (view.diff.table) { return splitTableRow(row, side, wanted); }
  if (row.kind === 'same') {
    const value = text('b', row.b, wanted);
    return `<div class="cv-row">${number(side === 'a' ? row.a : row.b)}${lineHtml(value, [])}</div>`;
  }
  const line = side === 'a' ? row.a : row.b;
  if (line === undefined) { return `<div class="cv-row cv-change cv-empty" data-change="${row.index}">${changeNumber(undefined, row, side)}<span class="cv-text"></span></div>`; }
  const value = text(side, line, wanted);
  const other = side === 'a' ? row.b : row.a;
  const otherValue = other === undefined ? undefined : text(side === 'a' ? 'b' : 'a', other, wanted);
  const marks = other === undefined || value === undefined || otherValue === undefined
    ? [] : marksOf(side === 'a' ? [line, other, value, otherValue] : [other, line, otherValue, value])[side];
  const kind = side === 'a' ? 'cv-removed' : 'cv-added';
  return `<div class="cv-row cv-change ${kind}" data-change="${row.index}">${changeNumber(line, row, side)}${lineHtml(value, other === undefined ? null : marks)}</div>`;
}

/** A table's row side by side: its cells, those changed from the row facing it marked. */
function splitTableRow(row, side, wanted) {
  const table = view.diff.table;
  const columns = view.columns[side];
  const own = table.columns[side];
  const range = view.ranges[side];
  if (row.kind === 'same') {
    const line = side === 'a' ? row.a : row.b;
    const read = sameColumns(table) ? text('b', row.b, wanted) : text(side, line, wanted);
    return `<div class="cv-row">${number(line)}${rowCells(columns, read, own, null, range)}</div>`;
  }
  const line = side === 'a' ? row.a : row.b;
  if (line === undefined) { return `<div class="cv-row cv-change cv-empty" data-change="${row.index}">${changeNumber(undefined, row, side)}</div>`; }
  const value = text(side, line, wanted);
  const other = side === 'a' ? row.b : row.a;
  const otherValue = other === undefined ? undefined : text(side === 'a' ? 'b' : 'a', other, wanted);
  const marks = value && otherValue ? changedCells(value, own, otherValue, table.columns[side === 'a' ? 'b' : 'a']) : null;
  return `<div class="cv-row cv-change ${side === 'a' ? 'cv-removed' : 'cv-added'}" data-change="${row.index}">${changeNumber(line, row, side)}${rowCells(columns, value, own, marks, range)}</div>`;
}

/** A table's row unified: under all the columns, a row removed then the one added for it. */
function unifiedTableRow(row, wanted) {
  const table = view.diff.table;
  const columns = view.columns.all;
  const range = view.ranges.all;
  if (row.kind === 'same') {
    const value = text('b', row.b, wanted);
    return `<div class="cv-row">${number(row.a)}${number(row.b)}<span class="cv-sign"></span>${rowCells(columns, value, table.columns.b, null, range)}</div>`;
  }
  const removed = row.kind === 'removed';
  const side = removed ? 'a' : 'b';
  const line = removed ? row.a : row.b;
  const value = text(side, line, wanted);
  const otherValue = row.pair === undefined ? undefined : text(removed ? 'b' : 'a', row.pair, wanted);
  const marks = value && otherValue ? changedCells(value, table.columns[side], otherValue, table.columns[removed ? 'b' : 'a']) : null;
  return `<div class="cv-row cv-change ${removed ? 'cv-removed' : 'cv-added'}" data-change="${row.index}">` +
    `${changeNumber(removed ? line : undefined, row)}${number(removed ? undefined : line)}<span class="cv-sign">${removed ? '−' : '+'}</span>` +
    `${rowCells(columns, value, table.columns[side], marks, range)}</div>`;
}

function unifiedRow(row, wanted) {
  if (row.kind === 'fold') { return foldRow(row); }
  if (view.diff.table) { return unifiedTableRow(row, wanted); }
  if (row.kind === 'same') {
    return `<div class="cv-row">${number(row.a)}${number(row.b)}<span class="cv-sign"></span>${lineHtml(text('b', row.b, wanted), [])}</div>`;
  }
  const removed = row.kind === 'removed';
  const side = removed ? 'a' : 'b';
  const line = removed ? row.a : row.b;
  const value = text(side, line, wanted);
  const otherValue = row.pair === undefined ? undefined : text(removed ? 'b' : 'a', row.pair, wanted);
  const marks = row.pair === undefined || value === undefined || otherValue === undefined
    ? [] : marksOf(removed ? [line, row.pair, value, otherValue] : [row.pair, line, otherValue, value])[side];
  return `<div class="cv-row cv-change ${removed ? 'cv-removed' : 'cv-added'}" data-change="${row.index}">` +
    `${changeNumber(removed ? line : undefined, row)}${number(removed ? undefined : line)}<span class="cv-sign">${removed ? '−' : '+'}</span>` +
    `${lineHtml(value, row.pair === undefined ? null : marks)}</div>`;
}

/**
 * What changed between a line removed and the one added facing it (kept):
 * long lines' pieces, each place they differ, compared one with the other.
 */
function marksOf([a, b, x, y]) {
  const key = `${a}:${b}`;
  let marks = view.marks.get(key);
  if (!marks) {
    const xs = pieces(x);
    const ys = pieces(y);
    marks = { a: [], b: [] };
    const pairs = xs.length === ys.length ? xs.map((piece, i) => [piece, ys[i]]) : [[xs.join(''), ys.join('')]];
    let atX = 0;
    let atY = 0;
    for (const [px, py] of pairs) {
      const found = differences(px, py);
      marks.a.push(...found.x.map(([s, e]) => [s + atX, e + atX]));
      marks.b.push(...found.y.map(([s, e]) => [s + atY, e + atY]));
      atX += px.length;
      atY += py.length;
    }
    view.marks.set(key, marks);
  }
  return marks;
}

/** A line's text shown, in pieces (a long line's, without what was left out). */
function pieces(value) {
  return typeof value === 'string' ? [value] : value.filter(p => typeof p === 'string');
}

/**
 * A line's HTML: its text (not read yet: a placeholder), what changed in
 * it marked (`marks` null: the whole line is new or gone).
 */
function lineHtml(value, marks) {
  if (value === undefined) { return '<span class="cv-text cv-waiting"></span>'; }
  const parts = typeof value === 'string' ? [value] : value;
  let html = '';
  let at = 0;
  let m = 0;
  const ranges = marks || [];
  for (const part of parts) {
    if (typeof part === 'number') {
      html += `<span class="cv-cut" title="${part.toLocaleString('en-US')} bytes not shown">⋯ ${size(part)} ⋯</span>`;
      continue;
    }
    // The part's characters, the marked ones in their own spans
    let start = 0;
    while (start < part.length) {
      while (m < ranges.length && ranges[m][1] <= at + start) { m++; }
      const range = ranges[m];
      if (!range || range[0] >= at + part.length) { html += escape(part.slice(start)); break; }
      const from = Math.max(range[0] - at, start);
      const to = Math.min(range[1] - at, part.length);
      html += escape(part.slice(start, from)) + `<mark>${escape(part.slice(from, to))}</mark>`;
      start = to;
    }
    at += part.length;
  }
  return `<span class="cv-text">${html}</span>`;
}

function size(bytes) {
  if (bytes < 1024) { return `${bytes} B`; }
  if (bytes < 1024 * 1024) { return `${(bytes / 1024).toFixed(1)} KB`; }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function escape(text) {
  return text.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}

// ─── Going from change to change ─────────────────────────────────────────────

function go(index) {
  const count = view.diff ? view.diff.changes.length : 0;
  if (count === 0) { return; }
  view.current = Math.max(0, Math.min(count - 1, index));
  view.reveal = true;
  // A few lines above it in sight
  scrollToRow(Math.max(0, changeRow(view.segments, view.starts, view.current) - Math.min(CONTEXT_ABOVE, Math.floor(rowsInSight() / 3))));
}
const CONTEXT_ABOVE = 5;

function step(by) {
  const count = view.diff ? view.diff.changes.length : 0;
  if (count === 0) { return; }
  // A long line: first to the next place in it out of sight across
  if (view.current >= 0 && revealNext(by)) { return; }
  if (view.current < 0) {
    const at = changeAtOrAfter(view.segments, view.starts, firstRow());
    go(by > 0 ? at : at - 1);
    return;
  }
  go((view.current + by + count) % count);
}

function showCurrent() {
  const count = view.diff ? view.diff.changes.length : 0;
  el.at.textContent = count === 0 ? '' : view.current < 0 ? `${count.toLocaleString('en-US')} changes` : `${(view.current + 1).toLocaleString('en-US')} of ${count.toLocaleString('en-US')}`;
  el.prev.disabled = count === 0;
  el.next.disabled = count === 0;
  el.revert.disabled = view.current < 0 || !canRevert();
  for (const node of el.view.querySelectorAll('.cv-change')) {
    node.classList.toggle('cv-current', Number(node.dataset.change) === view.current);
  }
}

// ─── Putting a change back ───────────────────────────────────────────────────

/** A change can be put back now: its preview open, nothing changed since it compared, none being put back. */
function canRevert() {
  return !!view.diff && !!view.diff.revertable && view.previewOpen && !view.reverting &&
    view.notice !== 'changed' && view.notice !== 'saved' && view.notice !== 'closed';
}

/** Put change `index` back (its preview does, then compares again). */
function revert(index) {
  if (!canRevert() || index < 0) { return; }
  view.reverting = true;
  view.current = index;
  showCurrent();
  for (const button of el.view.querySelectorAll('.cv-revert')) { button.disabled = true; }
  vscode.postMessage({ type: 'revert', change: index });
}

// ─── Notices ─────────────────────────────────────────────────────────────────

const NOTICES = {
  changed: 'Changed since: what is shown is out of date.',
  saved: 'Saved since: the file on disk is now what was shown as not saved.',
  closed: 'Its preview was closed: these changes were not saved.',
};

function notice(reason, message = view.noticeMessage) {
  view.notice = reason;
  view.noticeMessage = message;
  if (!reason) { el.notice.classList.add('hidden'); return; }
  el.notice.textContent = reason === 'failed' ? `Could not compare: ${message}`
    : reason === 'revert' ? `Could not revert the change: ${message}` : NOTICES[reason];
  if (view.previewOpen) {
    const again = document.createElement('button');
    again.className = 'btn btn-small';
    again.textContent = 'Compare again';
    again.addEventListener('click', refresh);
    el.notice.append(' ', again);
  }
  el.notice.classList.remove('hidden');
}

function refresh() {
  vscode.postMessage({ type: 'refresh' });
}

// ─── Events ──────────────────────────────────────────────────────────────────

el.body.addEventListener('scroll', draw);
new ResizeObserver(() => { if (view.diff) { sizeRows(); } }).observe(el.body);
el.prev.addEventListener('click', () => step(-1));
el.next.addEventListener('click', () => step(1));
el.refresh.addEventListener('click', refresh);
// Its preview asks first
el.discard.addEventListener('click', () => vscode.postMessage({ type: 'discard' }));
for (const [button, mode] of [[el.split, 'split'], [el.unified, 'unified']]) {
  button.addEventListener('click', () => {
    if (view.mode === mode || !view.diff) { return; }
    const keep = view.current;
    view.mode = mode;
    vscode.setState({ ...(vscode.getState() || {}), mode });
    layout();
    if (keep >= 0) { go(keep); } else { scrollToRow(0); }
  });
}
el.only.addEventListener('click', () => {
  if (!view.diff || !view.diff.table) { return; }
  view.onlyChanged = !view.onlyChanged;
  vscode.setState({ ...(vscode.getState() || {}), onlyChanged: view.onlyChanged });
  const row = firstRow();
  layout();
  scrollToRow(row);
});
el.revert.addEventListener('click', () => revert(view.current));
el.view.addEventListener('click', (event) => {
  const back = event.target.closest('.cv-revert');
  if (back) { revert(Number(back.dataset.revert)); return; }
  // A change clicked: the one gone to (Revert puts it back)
  const change = event.target.closest('.cv-change');
  if (change && !event.target.closest('.cv-fold')) {
    view.current = Number(change.dataset.change);
    showCurrent();
  }
  const fold = event.target.closest('.cv-fold');
  if (!fold) { return; }
  // Opened in place: the rows above stay where they are
  const row = firstRow();
  view.opened.add(Number(fold.dataset.fold));
  view.segments = buildSegments(view.diff.changes, view.diff.lines, view.opened);
  view.starts = rowStarts(view.segments, view.mode);
  el.sizer.style.height = `${Math.min(totalRows() * ROW, MAX_HEIGHT) + headerHeight()}px`;
  scrollToRow(row);
});
document.addEventListener('keydown', (event) => {
  const next = event.key === 'F7' || (event.key === 'F5' && event.altKey);
  if (!next) { return; }
  event.preventDefault();
  step(event.shiftKey ? -1 : 1);
});

vscode.postMessage({ type: 'ready' });
