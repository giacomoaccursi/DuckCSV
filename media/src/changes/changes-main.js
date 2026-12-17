/**
 * The changes view of a large text file (see ChangesPanel): the file on
 * disk next to what Save would write. Only the rows in sight are drawn,
 * and only their lines' texts asked for: a file of millions of lines, or
 * of a few very long ones, opens at once. F7 / Shift+F7 go from change to
 * change; a folded run of lines the same opens with a click.
 */

import {
  buildSegments, rowStarts, rowAt, changeRow, changeAtOrAfter, countLines, differences,
} from './changes-layout.js';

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
  opened: new Set(),
  segments: [],
  starts: [0],
  current: -1,
  /** Line texts read, by "a:12" / "b:40". */
  texts: new Map(),
  asked: new Set(),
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
    case 'stale': notice(message.reason); break;
    case 'previewClosed':
      view.previewOpen = false;
      el.refresh.disabled = true;
      // Said what is out of date: said again, without comparing again
      notice(message.unsaved ? 'closed' : view.notice);
      break;
    case 'failed':
      el.loading.classList.add('hidden');
      notice('failed', message.message);
      break;
  }
});

function show(diff) {
  const keepRow = view.diff && view.diff.fileName === diff.fileName ? firstRow() : 0;
  view.diff = diff;
  view.opened = new Set();
  view.texts.clear();
  view.asked.clear();
  view.marks.clear();
  if (diff.header) {
    view.texts.set('a:0', diff.header.a);
    view.texts.set('b:0', diff.header.b);
  }
  el.loading.classList.add('hidden');
  el.body.classList.remove('hidden');
  view.previewOpen = true;
  el.refresh.disabled = false;
  notice(undefined);
  el.file.textContent = diff.fileName;
  el.file.title = `As of ${new Date(diff.time).toLocaleTimeString()}`;
  const { changed, added, removed } = countLines(diff.changes);
  const parts = [];
  if (changed) { parts.push(`${changed.toLocaleString('en-US')} changed`); }
  if (added) { parts.push(`${added.toLocaleString('en-US')} added`); }
  if (removed) { parts.push(`${removed.toLocaleString('en-US')} removed`); }
  el.stats.textContent = diff.changes.length === 0 ? 'No differences' : `Lines: ${parts.join(', ')}`;
  layout();
  view.current = -1;
  scrollToRow(keepRow);
  if (keepRow === 0 && diff.changes.length > 0) { go(0); }
  el.body.focus();
}

function received({ got }) {
  for (const [side, from, texts] of got) {
    texts.forEach((text, i) => view.texts.set(`${side}:${from + i}`, text));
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
  el.view.className = `cv-view cv-${view.mode}`;
  // Line numbers as wide as the largest
  el.view.style.setProperty('--num', `${Math.max(diff.lines.a, diff.lines.b, 1).toLocaleString('en-US').length}ch`);
  el.view.innerHTML = view.mode === 'split'
    ? '<div class="cv-pane" data-side="a"><div class="cv-head"></div><div class="cv-rows"></div></div>' +
      '<div class="cv-pane" data-side="b"><div class="cv-head"></div><div class="cv-rows"></div></div>'
    : '<div class="cv-pane"><div class="cv-head"></div><div class="cv-rows"></div></div>';
  // No first line to keep in sight (a JSON file)
  if (!diff.header) { for (const head of el.view.querySelectorAll('.cv-head')) { head.remove(); } }
  // Side by side, both sides scroll across together
  const panes = [...el.view.querySelectorAll('.cv-pane')];
  for (const pane of panes) {
    pane.addEventListener('scroll', () => {
      for (const other of panes) { if (other !== pane && other.scrollLeft !== pane.scrollLeft) { other.scrollLeft = pane.scrollLeft; } }
    });
  }
  sizeRows();
}

const totalRows = () => view.starts[view.starts.length - 1];
const headerHeight = () => (view.diff && view.diff.header ? ROW : 0);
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
  const wanted = [];
  const rows = [];
  for (let r = first; r < last; r++) { rows.push(rowAt(view.segments, view.starts, view.mode, r)); }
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
 * The next place changed in the current change's lines (`by` < 0: the one
 * before) out of sight across, brought into sight; false if none.
 */
function revealNext(by) {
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
  if (row.kind === 'fold') { return; }
  if (row.kind === 'same') { text('b', row.b, wanted); return; }
  if (row.a !== undefined) { text('a', row.a, wanted); }
  if (row.b !== undefined) { text('b', row.b, wanted); }
  if (row.pair !== undefined) { text(row.kind === 'removed' ? 'b' : 'a', row.pair, wanted); }
}

/** The pinned first line (a CSV file's column names), unless line 1 is in sight. */
function header(side, lineZero) {
  const diff = view.diff;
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
    `<span class="cv-fold-text">⋯ ${count.toLocaleString('en-US')} unchanged line${count === 1 ? '' : 's'} ⋯</span></div>`;
}

const number = (line) => `<span class="cv-num">${line === undefined ? '' : (line + 1).toLocaleString('en-US')}</span>`;

function splitRow(row, side, wanted) {
  if (row.kind === 'fold') { return foldRow(row); }
  if (row.kind === 'same') {
    const value = text('b', row.b, wanted);
    return `<div class="cv-row">${number(side === 'a' ? row.a : row.b)}${lineHtml(value, [])}</div>`;
  }
  const line = side === 'a' ? row.a : row.b;
  if (line === undefined) { return `<div class="cv-row cv-change cv-empty" data-change="${row.index}"><span class="cv-num"></span><span class="cv-text"></span></div>`; }
  const value = text(side, line, wanted);
  const other = side === 'a' ? row.b : row.a;
  const otherValue = other === undefined ? undefined : text(side === 'a' ? 'b' : 'a', other, wanted);
  const marks = other === undefined || value === undefined || otherValue === undefined
    ? [] : marksOf(side === 'a' ? [line, other, value, otherValue] : [other, line, otherValue, value])[side];
  const kind = side === 'a' ? 'cv-removed' : 'cv-added';
  return `<div class="cv-row cv-change ${kind}" data-change="${row.index}">${number(line)}${lineHtml(value, other === undefined ? null : marks)}</div>`;
}

function unifiedRow(row, wanted) {
  if (row.kind === 'fold') { return foldRow(row); }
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
    `${number(removed ? line : undefined)}${number(removed ? undefined : line)}<span class="cv-sign">${removed ? '−' : '+'}</span>` +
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
  for (const node of el.view.querySelectorAll('.cv-change')) {
    node.classList.toggle('cv-current', Number(node.dataset.change) === view.current);
  }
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
  el.notice.textContent = reason === 'failed' ? `Could not compare: ${message}` : NOTICES[reason];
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
el.view.addEventListener('click', (event) => {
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
