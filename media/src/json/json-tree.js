/**
 * A JSON file's tree (JSON preview), next to the table of one of its lists.
 *
 * The extension reads the file (src/json/JsonDocument.ts) and sends the
 * items of a list or object a page at a time; only the rows on screen are
 * drawn. From the tree a list becomes the table ("Table", "Table of all"),
 * and the table's list is shown again in the tree ("Show in tree").
 */

import { sendMessage } from '../core/messaging.js';
import { escapeHtml } from '../core/utils.js';

/** A row's height in px (.json-row). */
export const ROW_HEIGHT = 22;
/** Items asked for at a time. */
export const PAGE = 200;
/** Items kept of one list or object; beyond, those at the far end are let go. */
const MAX_ITEMS = 5000;
const NOTICE_MS = 10_000;

const el = {};
/** The root's entry; an entry per value shown: its node, path, and the items read of it. */
let root = null;
let selected = null;
/** The rows of the tree as drawn: values, and "show more" / "loading" rows. */
let rows = [];
let fileName = '';
/** The path of the list shown as the table (null: none). */
let tablePath = null;
let view = null;
let lastRequest = 0;
const waiting = new Map();
let searchRun = 0;
let searchTimer;
let noticeTimer;

// ─── Paths ──────────────────────────────────────────────────────────────────

/** `$.orders[12].customer["first name"]` (as JsonDocument's pathText). */
export function pathText(path) {
  return '$' + path.map(p => (p === '*' ? '[*]' : typeof p === 'number' ? `[${p}]` : /^[A-Za-z_][A-Za-z0-9_]*$/.test(p) ? `.${p}` : `[${JSON.stringify(p)}]`)).join('');
}

/**
 * The lists like the one at `path` in every item of the list around it:
 * `$.orders[3].lines` → `$.orders[*].lines`. Null when not inside a list.
 */
export function everyItemPath(path) {
  for (let i = path.length - 1; i >= 0; i--) {
    if (typeof path[i] === 'number') {
      return i < path.length - 1 ? [...path.slice(0, i), '*', ...path.slice(i + 1)] : null;
    }
  }
  return null;
}

// ─── Entries ────────────────────────────────────────────────────────────────

function isContainer(node) {
  return node.kind === 'object' || node.kind === 'array';
}

function makeEntry(node, path, parent) {
  return { node, path, parent, open: false, from: 0, items: null, count: node.count ?? 0, kids: new Map(), loading: false };
}

/** The entry of an item of `entry` (kept while the item is let go and read again). */
function kid(entry, node) {
  let k = entry.kids.get(node.key);
  if (!k) {
    k = makeEntry(node, [...entry.path, node.key], entry);
    entry.kids.set(node.key, k);
  } else {
    k.node = node;
    k.count = node.count ?? 0;
  }
  return k;
}

function request(message, onReply) {
  const requestId = ++lastRequest;
  waiting.set(requestId, onReply);
  sendMessage({ ...message, requestId });
}

/** Read items of `entry`: in place of those read ('replace'), after them ('append') or before ('prepend'). */
function load(entry, from, limit, mode) {
  if (entry.loading || limit <= 0) { return; }
  entry.loading = true;
  request({ type: 'jsonChildren', path: entry.path, from, limit }, reply => {
    entry.loading = false;
    if (reply.error) { showNotice(reply.error); refresh(); return; }
    entry.count = reply.count;
    if (mode === 'append' && entry.items) {
      entry.items = entry.items.concat(reply.nodes);
      const extra = entry.items.length - MAX_ITEMS;
      if (extra > 0) { entry.items = entry.items.slice(extra); entry.from += extra; }
    } else if (mode === 'prepend' && entry.items) {
      entry.items = reply.nodes.concat(entry.items).slice(0, MAX_ITEMS);
      entry.from = from;
    } else {
      entry.items = reply.nodes;
      entry.from = from;
    }
    refresh();
  });
}

function setOpen(entry, open) {
  if (!isContainer(entry.node)) { return; }
  entry.open = open;
  if (open && !entry.items) { load(entry, 0, PAGE, 'replace'); }
  refresh();
}

// ─── Drawing ────────────────────────────────────────────────────────────────

function flatten() {
  rows = [];
  const walk = (entry, depth) => {
    rows.push({ kind: 'node', entry, depth });
    if (!entry.open || !isContainer(entry.node)) { return; }
    if (!entry.items) { rows.push({ kind: 'loading', entry, depth: depth + 1 }); return; }
    if (entry.from > 0) { rows.push({ kind: 'before', entry, depth: depth + 1 }); }
    for (const node of entry.items) { walk(kid(entry, node), depth + 1); }
    if (entry.from + entry.items.length < entry.count) { rows.push({ kind: 'after', entry, depth: depth + 1 }); }
  };
  if (root) { walk(root, 0); }
}

function refresh() {
  flatten();
  render();
}

const count = n => n.toLocaleString('en-US');

function summary(node) {
  if (node.kind !== 'object' || !node.keys?.length) { return ''; }
  return `{${node.keys.join(', ')}${node.count > node.keys.length ? ', …' : ''}}`;
}

function badge(node) {
  if (node.kind === 'array') { return node.count === 1 ? '1 item' : `${count(node.count)} items`; }
  return node.count === 1 ? '1 key' : `${count(node.count)} keys`;
}

function valueHtml(node) {
  const cut = node.bytes ? '…' : '';
  const title = node.bytes ? ` title="${count(node.bytes)} bytes: shown in part. Copy the value to see it all."` : '';
  switch (node.kind) {
    case 'string': return `<span class="json-str"${title}>"${escapeHtml(node.value)}${cut}"</span>`;
    case 'number': return `<span class="json-num"${title}>${escapeHtml(node.value)}${cut}</span>`;
    case 'boolean': return `<span class="json-bool">${node.value}</span>`;
    default: return '<span class="json-null">null</span>';
  }
}

/** A non-empty list: it can be the table. */
function isTableable(entry) {
  return entry.node.kind === 'array' && entry.count > 0;
}

function rowHtml(row, index) {
  const pad = 6 + row.depth * 16;
  if (row.kind === 'loading') {
    return `<div class="json-row json-more" style="padding-left:${pad + 16}px">Loading…</div>`;
  }
  if (row.kind === 'before') {
    const n = Math.min(PAGE, row.entry.from);
    return `<div class="json-row json-more" data-row="${index}" style="padding-left:${pad + 16}px"><button class="json-link" data-act="before">… ${count(row.entry.from)} before: show ${count(n)} more</button></div>`;
  }
  if (row.kind === 'after') {
    const left = row.entry.count - row.entry.from - row.entry.items.length;
    return `<div class="json-row json-more" data-row="${index}" style="padding-left:${pad + 16}px"><button class="json-link" data-act="after">… ${count(left)} more: show ${count(Math.min(PAGE, left))}</button></div>`;
  }
  const { entry } = row;
  const node = entry.node;
  const container = isContainer(node);
  const twisty = container ? (entry.open ? '▾' : '▸') : '';
  const key = entry === root
    ? `<span class="json-key json-root">${escapeHtml(fileName)}</span>`
    : typeof node.key === 'number' ? `<span class="json-index">${node.key}</span>` : `<span class="json-key">${escapeHtml(node.key)}</span>`;
  let value;
  if (container) {
    value = (entry.open ? '' : `<span class="json-summary">${escapeHtml(summary(node))}</span>`) + `<span class="json-badge">${badge({ ...node, count: entry.count })}</span>`;
    if (isTableable(entry)) { value += '<button class="json-row-btn" data-act="table" title="Show this list as a table">Table</button>'; }
  } else {
    value = valueHtml(node);
  }
  const expanded = container ? ` aria-expanded="${entry.open}"` : '';
  return `<div class="json-row${entry === selected ? ' selected' : ''}" data-row="${index}" role="treeitem" aria-level="${row.depth + 1}"${expanded} style="padding-left:${pad}px">` +
    `<span class="json-twisty">${twisty}</span>${key}<span class="json-colon">:</span>${value}</div>`;
}

let frame = 0;
function render() {
  if (!el.tree) { return; }
  const height = el.tree.clientHeight || 800;
  const top = el.tree.scrollTop;
  const first = Math.max(0, Math.floor(top / ROW_HEIGHT) - 20);
  const last = Math.min(rows.length, Math.ceil((top + height) / ROW_HEIGHT) + 20);
  el.sizer.style.height = `${rows.length * ROW_HEIGHT}px`;
  el.rows.style.transform = `translateY(${first * ROW_HEIGHT}px)`;
  let html = '';
  for (let i = first; i < last; i++) { html += rowHtml(rows[i], i); }
  el.rows.innerHTML = html;
}

function scrollToEntry(entry) {
  const index = rows.findIndex(r => r.kind === 'node' && r.entry === entry);
  if (index < 0) { return; }
  const top = index * ROW_HEIGHT;
  const height = el.tree.clientHeight || 800;
  if (top < el.tree.scrollTop) { el.tree.scrollTop = top; } else if (top + ROW_HEIGHT > el.tree.scrollTop + height) { el.tree.scrollTop = top + ROW_HEIGHT - height; }
  render();
}

// ─── The bar: path and actions ──────────────────────────────────────────────

function button(act, label, title) {
  return `<button class="btn" data-act="${act}" title="${escapeHtml(title)}">${escapeHtml(label)}</button>`;
}

function renderBar() {
  if (!el.path) { return; }
  if (view === 'table' && tablePath) {
    el.path.innerHTML = `Table of <span class="json-code">${escapeHtml(pathText(tablePath))}</span>`;
    el.actions.innerHTML = button('showInTree', 'Show in tree', 'Show this list in the tree');
    return;
  }
  const entry = selected ?? root;
  if (!entry) { el.path.innerHTML = ''; el.actions.innerHTML = ''; return; }
  const crumbs = ['<span class="json-crumb" data-depth="0">$</span>'];
  entry.path.forEach((p, i) => {
    crumbs.push(`<span class="json-crumb" data-depth="${i + 1}">${escapeHtml(pathText([p]).slice(1))}</span>`);
  });
  el.path.innerHTML = `<span class="json-code">${crumbs.join('')}</span>`;
  let actions = button('copyPath', 'Copy path', 'Copy this path') + button('copyValue', 'Copy value', 'Copy this value as JSON');
  if (isTableable(entry)) {
    actions += button('table', 'Show as table', 'Show this list as a table: filter, sort, query it with SQL, save it as CSV or Parquet');
    const every = everyItemPath(entry.path);
    if (every) { actions += button('tableAll', `Table of all: ${pathText(every)}`, 'One table of these lists in every item, each row with the index of its item (parent_index)'); }
  }
  el.actions.innerHTML = actions;
}

function select(entry) {
  selected = entry;
  renderBar();
  render();
}

function entryAtDepth(depth) {
  let entry = selected;
  while (entry && entry.path.length > depth) { entry = entry.parent; }
  return entry;
}

// ─── Views ──────────────────────────────────────────────────────────────────

function setView(next) {
  view = next;
  document.body.dataset.jsonView = next;
  el.treeBtn?.classList.toggle('btn-active', next === 'tree');
  el.tableBtn?.classList.toggle('btn-active', next === 'table');
  renderBar();
  if (next === 'tree') { requestAnimationFrame(render); }
}

function showAsTable(path) {
  // The loading screen in place of the tree; the extension answers with the table (or back to the tree)
  setView('table');
  sendMessage({ type: 'jsonShowTable', path });
}

/** Open the tree down to `path` and select it. */
function reveal(path) {
  request({ type: 'jsonReveal', path }, reply => {
    if (reply.error) { showNotice(reply.error); return; }
    let entry = root;
    for (let i = 0; i < reply.levels.length && entry; i++) {
      const level = reply.levels[i];
      entry.open = true;
      entry.count = level.count;
      entry.items = level.nodes;
      entry.from = level.from;
      const node = level.nodes.find(n => n.key === path[i]);
      entry = node ? kid(entry, node) : null;
    }
    flatten();
    if (entry) { select(entry); scrollToEntry(entry); }
    el.tree.focus({ preventScroll: true });
  });
}

function showNotice(message) {
  if (!el.notice) { return; }
  el.notice.textContent = message;
  el.notice.classList.remove('hidden');
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => el.notice.classList.add('hidden'), NOTICE_MS);
}

// ─── Search ─────────────────────────────────────────────────────────────────

function runSearch(query) {
  const run = ++searchRun;
  if (!query.trim()) {
    sendMessage({ type: 'jsonSearch', requestId: 0, query: '' });
    el.results.classList.add('hidden');
    return;
  }
  el.results.innerHTML = '<div class="json-results-head">Searching…</div>';
  el.results.classList.remove('hidden');
  request({ type: 'jsonSearch', query: query.trim() }, reply => {
    if (run !== searchRun) { return; }
    if (reply.error) { el.results.innerHTML = `<div class="json-results-head">${escapeHtml(reply.error)}</div>`; return; }
    const { matches, more } = reply;
    const head = matches.length === 0 ? 'No matches' : more ? `First ${count(matches.length)} matches` : matches.length === 1 ? '1 match' : `${count(matches.length)} matches`;
    el.results.innerHTML = `<div class="json-results-head">${head}</div>` + matches.map((m, i) =>
      `<div class="json-result" data-match="${i}"><span class="json-result-path">${escapeHtml(pathText(m.path))}</span>` +
      `<span class="json-result-text">${m.inKey ? '(key)' : escapeHtml(m.text)}</span></div>`).join('');
    el.results.matches = matches;
  });
}

// ─── Messages from the extension ────────────────────────────────────────────

/** Handle a message for the tree; false: not one. */
export function handleJsonMessage(message) {
  switch (message.type) {
    case 'jsonView': onView(message); return true;
    case 'jsonChildren':
    case 'jsonRevealed':
    case 'jsonSearchResult': {
      const reply = waiting.get(message.requestId);
      waiting.delete(message.requestId);
      reply?.(message);
      return true;
    }
    case 'jsonFailed': {
      const reply = message.requestId !== undefined ? waiting.get(message.requestId) : undefined;
      if (reply) { waiting.delete(message.requestId); reply({ error: message.message }); } else { showNotice(message.message); }
      return true;
    }
    default:
      return false;
  }
}

function onView(message) {
  fileName = message.fileName;
  tablePath = message.table;
  if (message.reset || !root) {
    root = makeEntry(message.root, [], null);
    selected = root;
    if (isContainer(message.root)) { root.open = true; load(root, 0, PAGE, 'replace'); }
  }
  if (el.tableBtn) {
    el.tableBtn.disabled = tablePath === null;
    el.tableBtn.dataset.tooltip = tablePath === null ? 'Choose a list in the tree (Table) to show it as a table' : 'Show the table of the list chosen';
  }
  setView(message.view ?? view ?? 'tree');
  refresh();
}

// ─── Events ─────────────────────────────────────────────────────────────────

function visibleNodeRows() {
  return rows.map((r, i) => ({ r, i })).filter(x => x.r.kind === 'node');
}

function onKey(e) {
  if (!selected) { return; }
  const nodes = visibleNodeRows();
  const at = nodes.findIndex(x => x.r.entry === selected);
  const move = (to) => {
    const target = nodes[Math.max(0, Math.min(nodes.length - 1, to))];
    if (target) { select(target.r.entry); scrollToEntry(target.r.entry); }
  };
  const page = Math.max(1, Math.floor((el.tree.clientHeight || 400) / ROW_HEIGHT) - 1);
  switch (e.key) {
    case 'ArrowDown': move(at + 1); break;
    case 'ArrowUp': move(at - 1); break;
    case 'PageDown': move(at + page); break;
    case 'PageUp': move(at - page); break;
    case 'Home': move(0); break;
    case 'End': move(nodes.length - 1); break;
    case 'ArrowRight':
      if (isContainer(selected.node) && !selected.open) { setOpen(selected, true); } else if (selected.open) { move(at + 1); }
      break;
    case 'ArrowLeft':
      if (selected.open) { setOpen(selected, false); } else if (selected.parent) { select(selected.parent); scrollToEntry(selected); }
      break;
    case 'Enter':
    case ' ':
      setOpen(selected, !selected.open);
      break;
    case 'c':
      if (!(e.metaKey || e.ctrlKey)) { return; }
      sendMessage({ type: 'jsonCopyValue', path: selected.path });
      break;
    default:
      return;
  }
  // Not for the table (hidden) as well
  e.preventDefault();
  e.stopPropagation();
}

function onTreeClick(e) {
  const rowEl = e.target.closest('.json-row[data-row]');
  const row = rowEl && rows[Number(rowEl.dataset.row)];
  if (!row) { return; }
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (act === 'before') {
    const from = Math.max(0, row.entry.from - PAGE);
    load(row.entry, from, row.entry.from - from, 'prepend');
    return;
  }
  if (act === 'after') {
    load(row.entry, row.entry.from + row.entry.items.length, PAGE, 'append');
    return;
  }
  if (row.kind !== 'node') { return; }
  if (act === 'table') { showAsTable(row.entry.path); return; }
  select(row.entry);
  setOpen(row.entry, !row.entry.open);
}

function onBarClick(e) {
  const crumb = e.target.closest('.json-crumb');
  if (crumb) {
    const entry = entryAtDepth(Number(crumb.dataset.depth));
    if (entry) { select(entry); scrollToEntry(entry); }
    return;
  }
  const act = e.target.closest('[data-act]')?.dataset.act;
  const entry = selected ?? root;
  switch (act) {
    case 'copyPath': sendMessage({ type: 'copyToClipboard', text: pathText(entry.path) }); break;
    case 'copyValue': sendMessage({ type: 'jsonCopyValue', path: entry.path }); break;
    case 'table': showAsTable(entry.path); break;
    case 'tableAll': showAsTable(everyItemPath(entry.path)); break;
    case 'showInTree': {
      const path = tablePath;
      setView('tree');
      const star = path.indexOf('*');
      const shown = star < 0 ? path : path.slice(0, star);
      if (shown.length > 0) { reveal(shown); } else { select(root); scrollToEntry(root); }
      break;
    }
  }
}

export function initJsonTree() {
  el.tree = document.getElementById('jsonTree');
  if (!el.tree) { return false; }
  el.sizer = el.tree.querySelector('.json-tree-sizer');
  el.rows = el.tree.querySelector('.json-tree-rows');
  el.bar = document.getElementById('jsonBar');
  el.path = document.getElementById('jsonPath');
  el.actions = document.getElementById('jsonActions');
  el.search = document.getElementById('jsonSearch');
  el.results = document.getElementById('jsonResults');
  el.notice = document.getElementById('jsonNotice');
  el.treeBtn = document.getElementById('jsonTreeBtn');
  el.tableBtn = document.getElementById('jsonTableBtn');

  el.tree.addEventListener('scroll', () => {
    if (frame) { return; }
    frame = requestAnimationFrame(() => { frame = 0; render(); });
  });
  el.tree.addEventListener('click', onTreeClick);
  el.tree.addEventListener('keydown', onKey);
  el.bar.addEventListener('click', onBarClick);
  el.notice.addEventListener('click', () => el.notice.classList.add('hidden'));
  el.treeBtn.addEventListener('click', () => setView('tree'));
  el.tableBtn.addEventListener('click', () => { if (tablePath) { setView('table'); } });
  el.search.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => runSearch(el.search.value), 400);
  });
  el.search.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { clearTimeout(searchTimer); runSearch(el.search.value); e.preventDefault(); }
    if (e.key === 'Escape') { el.search.value = ''; clearTimeout(searchTimer); runSearch(''); e.preventDefault(); }
  });
  el.results.addEventListener('click', (e) => {
    const item = e.target.closest('.json-result');
    if (!item) { return; }
    el.results.querySelectorAll('.json-result.active').forEach(r => r.classList.remove('active'));
    item.classList.add('active');
    reveal(el.results.matches[Number(item.dataset.match)].path);
  });
  window.addEventListener('resize', () => render());
  return true;
}
