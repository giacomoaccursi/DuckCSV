/**
 * A JSON file's tree (JSON preview), next to the table of one of its lists
 * and the file as nested tables (the grid, json-grid.js).
 *
 * The extension reads the file (src/json/JsonDocument.ts) and sends the
 * items of a list or object a page at a time; only the rows on screen are
 * drawn. From the tree a list becomes the table ("Table", "Table of all"),
 * and the table's list is shown again in the tree ("Show in tree").
 *
 * The file is changed from the tree: a value or a key edited in place
 * (double-click, F2), any value replaced as JSON, keys and items added,
 * duplicated or deleted (the menu, Delete). The extension changes only those
 * bytes of the file, and saves them with Save (Cmd/Ctrl+S).
 */

import { sendMessage } from '../core/messaging.js';
import { escapeHtml, formatFileSize } from '../core/utils.js';
import { showContextMenu } from '../ui/ui.js';
import { openJsonDialog, closeJsonDialog } from './json-dialog.js';
import * as grid from './json-grid.js';
import { editorText, typedJson, selectForEditing, nodeOfJson } from './json-values.js';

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
let fileSize = 0;
/** The path of the list shown as the table (null: none), and the lists it is in. */
let tablePath = null;
let tableLists = [];
/** The table's nested columns are opened up. */
let tableFlat = false;
let view = null;
let lastRequest = 0;
const waiting = new Map();
let searchRun = 0;
let searchTimer;
let noticeTimer;
/**
 * What is being typed, in its row: { entry, part: 'value' | 'key', text, focus };
 * or a key or item added to the list or object `entry` ('new', its key and
 * value typed in a row of their own, at `index` of a list).
 */
let editing = null;
/** The table shows the file as it was before the tree's changes: read again when shown. */
let tableStale = false;
/** What to select once it is read (after a change). */
let pendingSelect = null;

// ─── Paths ──────────────────────────────────────────────────────────────────

/** `$.orders[12].customer["first name"]` (as JsonDocument's pathText). */
export function pathText(path) {
  return '$' + path.map(p => (p === '*' ? '[*]' : typeof p === 'number' ? `[${p}]` : /^[A-Za-z_][A-Za-z0-9_]*$/.test(p) ? `.${p}` : `[${JSON.stringify(p)}]`)).join('');
}

/**
 * A path as shown: JSONPath, its root by the file's name in place of "$"
 * (`orders.json[*].lines`, `orders.json.results[3]`). "Copy path" copies
 * the standard form, with "$".
 */
export function filePath(path, file = fileName) {
  return file + pathText(path).slice(1);
}

/** What "[*]" means, where it shows. */
const EVERY_ITEM = '[*] = every item, all in one table';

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

/** The reads (jsonChildren) asked for in readsTogether, to send in one request. */
let reads = null;

/** Send a request; `onReply` with its answer. Its id. */
function request(message, onReply) {
  const requestId = ++lastRequest;
  if (message.type === 'jsonChildren' && reads) {
    reads.push({ message, onReply });
    return requestId;
  }
  waiting.set(requestId, onReply);
  sendMessage({ ...message, requestId });
  return requestId;
}

/**
 * Run `ask`: the reads it asks for (a column opened in every row, Expand,
 * what a change is in read again) sent together, one answer for all.
 */
export function readsTogether(ask) {
  if (reads) { return ask(); }
  reads = [];
  try {
    return ask();
  } finally {
    const batch = reads;
    reads = null;
    sendReads(batch);
  }
}

function sendReads(batch) {
  if (batch.length === 0) { return; }
  if (batch.length === 1) { request(batch[0].message, batch[0].onReply); return; }
  const requestId = ++lastRequest;
  waiting.set(requestId, reply => batch.forEach((read, i) => {
    const result = reply.error ? { error: reply.error } : reply.results[i];
    read.onReply(result.error ? { error: result.error } : { type: 'jsonChildren', from: read.message.from, count: result.count, nodes: result.nodes });
  }));
  sendMessage({ type: 'jsonRead', requestId, reads: batch.map(({ message: { path, from, limit, cells } }) => ({ path, from, limit, cells })) });
}

/**
 * Read items of `entry`: in place of those read ('replace'), after them
 * ('append') or before ('prepend'); `then` once they are.
 */
function load(entry, from, limit, mode, then) {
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
    then?.();
  });
}

/** The most lists and objects opened by "Expand" (each one read). */
const EXPAND_MAX = 300;

/** Open `entry` and what is below it, down to a few levels (the first page of each, read together level by level). */
function expandBelow(entry) {
  let left = EXPAND_MAX;
  const open = (e, depth) => {
    if (!isContainer(e.node) || left <= 0 || depth > 8) { return; }
    left--;
    e.open = true;
    const below = () => readsTogether(() => { for (const node of e.items ?? []) { open(kid(e, node), depth + 1); } });
    if (e.items) { below(); } else { load(e, 0, PAGE, 'replace', below); }
  };
  readsTogether(() => open(entry, 0));
  refresh();
}

/** Close every list and object but the root. */
function collapseAll() {
  const close = (e) => { if (e !== root) { e.open = false; } for (const k of e.kids.values()) { close(k); } };
  if (root) { close(root); }
  selected = root;
  el.tree.scrollTop = 0;
  renderBar();
  refresh();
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
    const adding = editing?.part === 'new' && editing.entry === entry ? editing : null;
    for (const node of entry.items) {
      if (adding && adding.index === node.key) { rows.push({ kind: 'new', entry, depth: depth + 1 }); }
      walk(kid(entry, node), depth + 1);
    }
    // (at the end; or past the items read)
    if (adding && !entry.items.some(node => node.key === adding.index)) { rows.push({ kind: 'new', entry, depth: depth + 1 }); }
    if (entry.from + entry.items.length < entry.count) { rows.push({ kind: 'after', entry, depth: depth + 1 }); }
  };
  if (root) { walk(root, 0); }
}

function refresh() {
  flatten();
  render();
  selectPending();
  // A row to type a new key or item in: brought into view once there
  if (editing?.part === 'new' && editing.scroll) {
    const at = rows.findIndex(r => r.kind === 'new');
    if (at >= 0) {
      editing.scroll = false;
      const height = el.tree.clientHeight || 800;
      if (at * ROW_HEIGHT < el.tree.scrollTop || (at + 1) * ROW_HEIGHT > el.tree.scrollTop + height) { el.tree.scrollTop = Math.max(0, (at + 1) * ROW_HEIGHT - height / 2); render(); }
    }
  }
}

const count = n => n.toLocaleString('en-US');

function summary(node) {
  if (node.preview) { return node.preview; }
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
  if (row.kind === 'new') {
    const object = row.entry.node.kind === 'object';
    const key = object
      ? '<input class="json-edit json-edit-key" data-field="key" spellcheck="false" placeholder="key" aria-label="New key" />'
      : `<span class="json-index">${editing.index ?? row.entry.count}</span>`;
    return `<div class="json-row json-new" data-row="${index}" style="padding-left:${pad}px"><span class="json-twisty"></span>${key}<span class="json-colon">:</span>` +
      '<input class="json-edit json-edit-value" data-field="value" spellcheck="false" placeholder="value: text, or JSON (12, true, null, [], {})" aria-label="New value" /></div>';
  }
  const { entry } = row;
  const node = entry.node;
  const container = isContainer(node);
  const twisty = container ? (entry.open ? '▾' : '▸') : '';
  const edit = editing?.entry === entry ? editing.part : null;
  const key = entry === root
    ? `<span class="json-key json-root">${escapeHtml(fileName)}</span>`
    : edit === 'key' ? '<input class="json-edit json-edit-key" spellcheck="false" aria-label="Key" />'
    : typeof node.key === 'number' ? `<span class="json-index">${node.key}</span>` : `<span class="json-key">${escapeHtml(node.key)}</span>`;
  let value;
  if (edit === 'value') {
    value = `<input class="json-edit json-edit-value${node.kind === 'string' ? ' json-edit-string' : ''}" spellcheck="false" aria-label="Value" />`;
  } else if (container) {
    value = (entry.open ? '' : `<span class="json-summary">${escapeHtml(summary(node))}</span>`) + `<span class="json-badge">${badge({ ...node, count: entry.count })}</span>`;
    if (isTableable(entry)) { value += '<button class="json-row-btn" data-act="table" title="Filter, sort and query this list, edit it as a table">Show as table</button>'; }
  } else {
    value = `<span class="json-value"${editable() ? ' title="Double-click to edit · right-click for more"' : ''}>${valueHtml(node)}</span>`;
  }
  const expanded = container ? ` aria-expanded="${entry.open}"` : '';
  // + (a key or an item added to it), − (it deleted): on the row under the mouse
  const acts = !editable() || edit ? '' : (container ? `<button class="json-row-act json-plus" data-act="add" title="${node.kind === 'object' ? 'Add a key to it' : 'Add an item to it'}" tabindex="-1">+</button>` : '') +
    (entry !== root ? '<button class="json-row-act json-del" data-act="remove" title="Delete it (Undo puts it back)" tabindex="-1">−</button>' : '');
  return `<div class="json-row${entry === selected ? ' selected' : ''}" data-row="${index}" role="treeitem" aria-level="${row.depth + 1}"${expanded} style="padding-left:${pad}px">` +
    `<span class="json-twisty">${twisty}</span>${key}<span class="json-colon">:</span>${value}${acts}</div>`;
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
  // The editor typed in, drawn again: the focus and the caret kept
  const active = document.activeElement;
  const typing = editing && active?.classList?.contains('json-edit') ? { field: active.dataset.field, start: active.selectionStart, end: active.selectionEnd } : null;
  el.rows.innerHTML = html;
  // The editors drawn again: each its text; the focus at first, or where it was
  const inputs = editing ? [...el.rows.querySelectorAll('.json-edit')] : [];
  for (const input of inputs) { input.value = editing.part === 'new' && input.dataset.field === 'key' ? editing.key : editing.text; }
  if (inputs.length > 0 && editing.focus) {
    editing.focus = false;
    inputs[0].focus();
    if (editing.part === 'key') { inputs[0].select(); } else { selectForEditing(inputs[0]); }
  } else if (typing) {
    const input = inputs.find(i => i.dataset.field === typing.field) ?? inputs[0];
    input?.focus();
    input?.setSelectionRange(typing.start, typing.end);
  }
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
  if (view === 'grid') {
    grid.renderBar(el.path, el.actions);
    renderInfo();
    return;
  }
  if (view === 'table' && tablePath) {
    // A list put together from every row of another: said whole, with what tells the rows apart
    const every = tablePath.includes('*') ? ` title="${escapeHtml(`${EVERY_ITEM}: parent_index (and parent_id) is the item each row comes from`)}"` : '';
    el.path.innerHTML = `Table <span class="json-code"${every}>${escapeHtml(filePath(tablePath))}</span>`;
    const up = tableLists[tableLists.length - 1];
    el.actions.innerHTML = (up ? button('tableUp', '↑ Up', `Show ${filePath(up)}, the list this one is in, as the table`) : '') +
      button('showInTree', 'Show in tree', 'Show this list in the tree') +
      (tableFlat
        ? button('flat', 'Collapse columns', 'Show each object of the items in one column again')
        : button('flat', 'Expand columns', 'Open the objects of the items into columns of their own (customer.name, customer.city…): filter, sort and edit them'));
    return;
  }
  const entry = selected ?? root;
  if (!entry) { el.path.innerHTML = ''; el.actions.innerHTML = ''; return; }
  const crumbs = [`<span class="json-crumb" data-depth="0" title="The file's value ($)">${escapeHtml(fileName)}</span>`];
  entry.path.forEach((p, i) => {
    crumbs.push(`<span class="json-crumb" data-depth="${i + 1}">${escapeHtml(pathText([p]).slice(1))}</span>`);
  });
  el.path.innerHTML = `<span class="json-code">${crumbs.join('')}</span>`;
  let actions = button('copyPath', 'Copy path', 'Copy this path') + button('copyValue', 'Copy value', 'Copy this value as JSON');
  if (isContainer(entry.node)) { actions += button('expand', 'Expand', 'Open everything below it, a few levels down (*)'); }
  actions += button('collapse', 'Collapse all', 'Close every list and object');
  if (isTableable(entry)) {
    actions += button('table', 'Show as table', 'Show this list as a table: filter, sort, query it with SQL, save it as CSV or Parquet');
    const every = everyItemPath(entry.path);
    if (every) {
      actions += button('tableAll', `Table ${filePath(every)}`,
        `${EVERY_ITEM}: these lists of every item, each row with the item it comes from (parent_index, and parent_id when the items have an id)`);
    }
  }
  el.actions.innerHTML = actions;
  renderInfo();
}

/** The file's size and its root's items, in the bar. */
function renderInfo() {
  if (!el.info || !root) { return; }
  const items = isContainer(root.node) ? ` · ${badge({ ...root.node, count: root.count })}` : '';
  el.info.textContent = `${formatFileSize(fileSize)}${items}`;
}

/** Select `entry`: its row marked (the rows not drawn again: a double-click's second click finds the same row). */
function select(entry) {
  selected = entry;
  renderBar();
  if (!el.rows) { return; }
  el.rows.querySelectorAll('.json-row.selected').forEach(r => r.classList.remove('selected'));
  const at = rows.findIndex(r => r.kind === 'node' && r.entry === entry);
  el.rows.querySelector(`.json-row[data-row="${at}"]`)?.classList.add('selected');
}

function entryAtDepth(depth) {
  let entry = selected;
  while (entry && entry.path.length > depth) { entry = entry.parent; }
  return entry;
}

// ─── Views ──────────────────────────────────────────────────────────────────

/** What each search holds (the box shows the one of the view shown): the tree and the grid share one. */
const searches = { file: '', table: '' };
const searchOf = (v) => (v === 'table' ? 'table' : 'file');

/** The view the table was shown from: back to it from the table (Alt+T, or the table not shown). */
let viewBefore = 'tree';

function setView(next) {
  if (next === 'table' && view && view !== 'table') { viewBefore = view; }
  if (el.search) {
    if (view && searchOf(view) !== searchOf(next)) {
      searches[searchOf(view)] = el.search.value;
      el.search.value = searches[searchOf(next)];
    }
    el.search.placeholder = next === 'table' ? 'Search...' : 'Search keys and values...';
  }
  view = next;
  document.body.dataset.jsonView = next;
  el.treeBtn?.classList.toggle('btn-active', next === 'tree');
  el.gridBtn?.classList.toggle('btn-active', next === 'grid');
  el.tableBtn?.classList.toggle('btn-active', next === 'table');
  renderBar();
  if (next === 'tree') { requestAnimationFrame(render); }
  if (next === 'grid') { grid.render(); }
}

/** Show the value at `path` in the tree (from the grid). */
function showInTree(path) {
  setView('tree');
  if (path.length > 0) { reveal(path); } else { select(root); scrollToEntry(root); el.tree.focus({ preventScroll: true }); }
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

/** A notice above the tree: an error, or (`undo`) what was done, with Undo. */
function showNotice(message, undo = false) {
  if (!el.notice) { return; }
  el.notice.textContent = message;
  el.notice.classList.toggle('json-notice-info', undo);
  if (undo) {
    const button = document.createElement('button');
    button.className = 'json-link';
    button.dataset.act = 'undo';
    button.textContent = 'Undo';
    el.notice.appendChild(button);
  }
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
      `<div class="json-result" data-match="${i}"><span class="json-result-path">${escapeHtml(filePath(m.path))}</span>` +
      `<span class="json-result-text">${m.inKey ? '(key)' : escapeHtml(m.text)}</span></div>`).join('');
    el.results.matches = matches;
  });
}

// ─── Messages from the extension ────────────────────────────────────────────

/** Handle a message for the tree; false: not one. */
export function handleJsonMessage(message) {
  switch (message.type) {
    case 'jsonView': onView(message); return true;
    case 'jsonRevealPath':
      setView('tree');
      reveal(message.path);
      return true;
    case 'jsonEdited': {
      const reply = message.requestId !== undefined ? waiting.get(message.requestId) : undefined;
      waiting.delete(message.requestId);
      reply?.(message);
      onEdited(message);
      grid.edited(message);
      return true;
    }
    case 'jsonChildren':
    case 'jsonRead':
    case 'jsonRevealed':
    case 'jsonValueText':
    case 'jsonLists':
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
  fileSize = message.fileSize ?? fileSize;
  tablePath = message.table;
  tableLists = message.tableLists ?? [];
  tableFlat = !!message.flat;
  // A table sent (or the file read again): as the file is; not read yet (the file opens in the tree): read when asked for
  tableStale = !!message.tableLater;
  editing = null;
  if (message.reset || !root) {
    root = makeEntry(message.root, [], null);
    selected = root;
    if (isContainer(message.root)) { root.open = true; load(root, 0, PAGE, 'replace'); }
    grid.reset(message.root, fileName);
  } else {
    grid.setFileName(fileName);
  }
  if (el.tableBtn) {
    el.tableBtn.dataset.tooltip = tablePath === null ? 'Choose a list of the file to show as a table' : `Show the table of ${filePath(tablePath)}`;
  }
  // (the table asked for not shown: back where it was asked from)
  setView(message.view === 'tree' && view === 'table' ? viewBefore : message.view ?? view ?? 'tree');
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
      if (isContainer(selected.node)) { setOpen(selected, !selected.open); } else if (editable()) { startEdit(selected, 'value'); }
      break;
    case ' ':
      setOpen(selected, !selected.open);
      break;
    case 'F2':
      if (!editable()) { return; }
      if (e.shiftKey) { startEdit(selected, 'key'); } else { startEdit(selected, 'value'); }
      break;
    case 'Delete':
    case 'Backspace':
      if (!editable()) { return; }
      removeEntry(selected);
      break;
    case '*':
      expandBelow(selected);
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

/** A press in an editor (its text selected, maybe past its end): the click it ends in is not a click away. */
let pressedInEditor = false;

function onTreeClick(e) {
  const inEditor = pressedInEditor;
  pressedInEditor = false;
  if (inEditor || e.target.closest('.json-edit')) { return; }
  // Clicked away: what is typed applied (a new key or item with nothing typed: left out)
  if (editing?.part === 'new' && !editing.key && editing.text === editing.initial) { cancelEdit(); } else if (editing) { commitEdit(); }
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
  if (act === 'remove') { removeEntry(row.entry); return; }
  if (act === 'add') { startNew(row.entry); return; }
  // A double-click's second click: what a double-click does (its dblclick may come to a row drawn again since)
  if (e.detail === 2) { doubleClicked = performance.now(); doubleClick(row.entry, e.target); return; }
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
  if (view === 'grid') { grid.onBarClick(e); return; }
  const act = e.target.closest('[data-act]')?.dataset.act;
  const entry = selected ?? root;
  switch (act) {
    case 'copyPath': sendMessage({ type: 'copyToClipboard', text: pathText(entry.path) }); break;
    case 'expand': expandBelow(entry); break;
    case 'collapse': collapseAll(); break;
    case 'copyValue': sendMessage({ type: 'jsonCopyValue', path: entry.path }); break;
    case 'table': showAsTable(entry.path); break;
    case 'tableAll': showAsTable(everyItemPath(entry.path)); break;
    case 'tableUp': showAsTable(tableLists[tableLists.length - 1]); break;
    case 'flat':
      setView('table');
      sendMessage({ type: 'jsonShowTable', path: tablePath, flat: !tableFlat });
      break;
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
  // One search box (the toolbar's): the table's in the table, the tree's in the tree
  el.search = document.getElementById('searchInput');
  el.results = document.getElementById('jsonResults');
  el.notice = document.getElementById('jsonNotice');
  el.treeBtn = document.getElementById('jsonTreeBtn');
  el.gridBtn = document.getElementById('jsonGridBtn');
  el.tableBtn = document.getElementById('jsonTableBtn');
  grid.initJsonGrid({
    request, readsTogether, showNotice, showAsTable, showInTree, filePath, pathText, renderBar,
    editAsJson, editLongText, openDialog: openJsonDialog, change,
  });

  el.tree.addEventListener('scroll', () => {
    if (frame) { return; }
    frame = requestAnimationFrame(() => { frame = 0; render(); });
  });
  el.tree.addEventListener('mousedown', (e) => { pressedInEditor = !!e.target.closest('.json-edit'); }, true);
  // Moved with the keys: the selected row's + and −, not those under the mouse; the mouse moved: those under it again
  el.tree.addEventListener('keydown', (e) => { if (e.key.startsWith('Arrow') || e.key.startsWith('Page') || e.key === 'Home' || e.key === 'End') { el.tree.dataset.keys = '1'; } });
  el.tree.addEventListener('mousemove', () => { if (el.tree.dataset.keys) { delete el.tree.dataset.keys; } });
  el.tree.addEventListener('click', onTreeClick);
  el.tree.addEventListener('keydown', onKey);
  el.bar.addEventListener('click', onBarClick);
  el.notice.addEventListener('click', (e) => {
    if (e.target.closest('[data-act="undo"]')) { sendMessage({ type: 'undo' }); }
    el.notice.classList.add('hidden');
  });
  el.info = document.getElementById('jsonInfo');
  // Alt+T: the tree, the table (when there is one)
  document.addEventListener('keydown', (e) => {
    if (!e.altKey || e.code !== 'KeyT' || e.metaKey || e.ctrlKey) { return; }
    e.preventDefault();
    if (view === 'table') { setView(viewBefore); } else { el.tableBtn.click(); }
  });
  el.treeBtn.addEventListener('click', () => setView('tree'));
  el.gridBtn?.addEventListener('click', () => setView('grid'));
  el.tableBtn.addEventListener('click', () => {
    // No table yet: the lists to choose from
    if (!tablePath) { chooseList(el.tableBtn); return; }
    if (tableStale) { showAsTable(tablePath); } else { setView('table'); }
  });
  el.listsBtn = document.getElementById('jsonListsBtn');
  el.listsBtn?.addEventListener('click', () => chooseList(el.listsBtn));
  el.tree.addEventListener('dblclick', onTreeDoubleClick);
  el.tree.addEventListener('contextmenu', onTreeContextMenu);
  el.tree.addEventListener('input', (e) => {
    if (!editing || !e.target.classList.contains('json-edit')) { return; }
    if (editing.part === 'new' && e.target.dataset.field === 'key') { editing.key = e.target.value; } else { editing.text = e.target.value; }
  });
  el.tree.addEventListener('keydown', onEditorKey, true);
  // Before the table's own listener (on the box itself): in the tree and the grid, not for the table
  document.addEventListener('input', (e) => {
    if (e.target !== el.search || view === 'table') { return; }
    e.stopPropagation();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => runSearch(el.search.value), 400);
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.target !== el.search || view === 'table') { return; }
    if (e.key === 'Enter') { clearTimeout(searchTimer); runSearch(el.search.value); e.preventDefault(); }
    if (e.key === 'Escape') { el.search.value = ''; clearTimeout(searchTimer); runSearch(''); e.preventDefault(); }
  }, true);
  el.results.addEventListener('click', (e) => {
    const item = e.target.closest('.json-result');
    if (!item) { return; }
    el.results.querySelectorAll('.json-result.active').forEach(r => r.classList.remove('active'));
    item.classList.add('active');
    const path = el.results.matches[Number(item.dataset.match)].path;
    if (view === 'grid') { grid.reveal(path); } else { reveal(path); }
  });
  window.addEventListener('resize', () => render());
  return true;
}

// ─── The lists of the file ──────────────────────────────────────────────────

/** A menu of the file's lists under `anchor`: the one chosen shown as the table. */
function chooseList(anchor) {
  request({ type: 'jsonLists' }, reply => {
    if (reply.error) { showNotice(reply.error); return; }
    const box = anchor.getBoundingClientRect();
    const shown = tablePath ? pathText(tablePath) : null;
    const item = (list, label) => {
      const size = list.count === undefined ? '' : list.count === 1 ? '  ·  1 row' : `  ·  ${count(list.count)} rows`;
      return { label: `${pathText(list.path) === shown ? '✓ ' : ''}${label}${size}`, title: 'Show it as the table', action: () => showAsTable(list.path) };
    };
    // What [*] means first, when some list has it
    const items = reply.lists.some(list => list.path.includes('*')) ? [{ label: EVERY_ITEM, disabled: true, action: () => {} }] : [];
    for (const list of reply.lists) { items.push(item(list, filePath(list.path))); }
    if (items.length === 0) { items.push({ label: 'This file has no lists', disabled: true, action: () => {} }); }
    showContextMenu(box.left + window.scrollX, box.bottom + window.scrollY, items);
  });
}

// ─── Changes ────────────────────────────────────────────────────────────────

/** The entry of the value at `path`, if read. */
function entryAt(path) {
  let entry = root;
  for (const step of path) {
    entry = entry?.kids.get(step);
    if (!entry) { return undefined; }
  }
  return entry;
}

function selectPending() {
  if (!pendingSelect) { return; }
  const entry = entryAt(pendingSelect);
  if (!entry) { return; }
  pendingSelect = null;
  selected = entry;
  renderBar();
  scrollToEntry(entry);
}

/** Ask for a change; `onRefused(message)` when it can't be made (else said in a notice). */
function sendEdit(change, onRefused) {
  request({ type: 'jsonEdit', ...change }, reply => {
    if (reply.error) { if (onRefused) { onRefused(reply.error); } else { showNotice(reply.error); } }
  });
}

/** A change made (or undone): read again what it changed, select what it made. */
function onEdited(message) {
  // A change not made from the table (the tree's, or undone from it): the table is read again when shown
  if (tablePath !== null && !message.tableKept) {
    tableStale = true;
    if (view === 'table') { showAsTable(tablePath); }
  }
  if (message.replaced && message.root) {
    root = makeEntry(message.root, [], null);
    if (isContainer(message.root)) { root.open = true; load(root, 0, PAGE, 'replace'); }
    selected = root;
    refresh();
    return;
  }
  if (message.root && root) {
    root.node = message.root;
    root.count = message.root.count ?? 0;
  }
  const entry = entryAt(message.refresh);
  pendingSelect = message.select;
  if (entry) {
    if (message.reset) { entry.kids.clear(); } else if (message.drop !== undefined) { entry.kids.delete(message.drop); }
    readAgain(entry);
    // Its own size and first keys, as its list or object shows them
    if (entry.parent) { readAgain(entry.parent); }
  }
  refresh();
}

function readAgain(entry) {
  if (!entry.items) { return; }
  entry.loading = false;
  load(entry, entry.from, Math.max(PAGE, entry.items.length), 'replace');
}

/** Edit the value (or the key) of `entry` in its row; a list, an object or a value cut: as JSON. */
function startEdit(entry, part) {
  if (!entry) { return; }
  const node = entry.node;
  if (part === 'key') {
    if (entry === root || typeof node.key !== 'string') { return; }
    editing = { entry, part, text: node.key, focus: true };
  } else if (node.kind === 'string' && (node.bytes || node.value.includes('\n') || node.value.length > 80)) {
    editLongText(entry.path, node);
    return;
  } else if (isContainer(node) || node.bytes) {
    editAsJson(entry.path);
    return;
  } else {
    editing = { entry, part: 'value', text: editorText(node), focus: true };
  }
  select(entry);
  scrollToEntry(entry);
  render();
}

function cancelEdit() {
  const adding = editing?.part === 'new';
  editing = null;
  // (a new key or item: its row taken away)
  if (adding) { refresh(); } else { render(); }
  el.tree.focus({ preventScroll: true });
}

/**
 * Apply the edit: a key renamed; a value is what is typed if it is JSON (5,
 * true, null, [1], "5" a string), else the text typed. Shown at once; put
 * back if the change is refused.
 */
function commitEdit(next = 0) {
  const { entry, part, text } = editing;
  const adding = editing;
  editing = null;
  el.tree.focus({ preventScroll: true });
  const node = entry.node;
  if (part === 'new') {
    const object = node.kind === 'object';
    const key = adding.key.trim() === '' ? '' : adding.key;
    // Nothing typed: nothing added
    if ((object && !key && text.trim() === '') || (!object && text.trim() === '')) { refresh(); return; }
    if (object && !key) { showNotice('Write the key.'); editing = { ...adding, focus: true }; refresh(); return; }
    const value = text.trim() === '' ? 'null' : typedJson(text);
    sendEdit({ op: 'insert', path: entry.path, index: adding.index ?? entry.count, key: object ? key : undefined, value });
    refresh();
    return;
  }
  if (part === 'key') {
    const old = node.key;
    if (text !== old) {
      if (entry.parent.items?.some(n => n.key === text)) {
        showNotice(`${filePath(entry.parent.path)} already has the key ${JSON.stringify(text)}.`);
      } else {
        sendEdit({ op: 'rename', path: entry.path, key: text }, message => { showNotice(message); rekey(entry, old); render(); });
        rekey(entry, text);
      }
    }
    render();
    return;
  }
  const value = typedJson(text);
  if (value !== editorText(node)) {
    const before = { ...node };
    sendEdit({ op: 'set', path: entry.path, value }, message => {
      showNotice(message);
      for (const k of Object.keys(node)) { delete node[k]; }
      Object.assign(node, before);
      render();
    });
    for (const k of Object.keys(node)) { if (k !== 'key') { delete node[k]; } }
    Object.assign(node, nodeOfJson(node.key, value), { key: node.key });
    entry.count = node.count ?? 0;
    entry.items = null;
    entry.open = false;
  }
  // Tab: the next value edited
  const after = next ? nextValue(entry, next) : null;
  if (after) { startEdit(after, 'value'); return; }
  render();
}

/** A key renamed in the tree (before the file is): its entry, and those below it, under the new one. */
function rekey(entry, key) {
  const parent = entry.parent;
  parent.kids.delete(entry.node.key);
  entry.node.key = key;
  parent.kids.set(key, entry);
  const repath = (e, path) => { e.path = path; for (const [k, below] of e.kids) { repath(below, [...path, k]); } };
  repath(entry, [...parent.path, key]);
}

function onEditorKey(e) {
  if (!editing || !e.target.classList.contains('json-edit')) { return; }
  e.stopPropagation();
  if (e.key === 'Enter') { e.preventDefault(); commitEdit(); }
  if (e.key === 'Escape') { e.preventDefault(); cancelEdit(); }
  // A value: applied, the next one edited (Shift: the one before)
  if (e.key === 'Tab' && editing.part === 'value') { e.preventDefault(); commitEdit(e.shiftKey ? -1 : 1); }
}

/** The value after `entry` in the tree (`by` 1), or before it (-1), that is not a list or an object. */
function nextValue(entry, by) {
  const at = rows.findIndex(r => r.kind === 'node' && r.entry === entry);
  for (let i = at + by; i >= 0 && i < rows.length; i += by) {
    if (rows[i].kind === 'node' && !isContainer(rows[i].entry.node)) { return rows[i].entry; }
  }
  return null;
}

/** A key or an item added to the list or object `entry` (at `index` of a list; its end by default): typed in a row of its own. */
function startNew(entry, index) {
  if (!editable() || !isContainer(entry.node)) { return; }
  // Like the items of the list: a string typed in its quotes, an object in its braces
  const kinds = new Set(entry.node.kind === 'array' ? (entry.items ?? []).map(n => n.kind) : []);
  const text = kinds.size !== 1 ? '' : kinds.has('string') ? '""' : kinds.has('object') ? '{}' : '';
  editing = { entry, part: 'new', key: '', text, initial: text, index, focus: true, scroll: true };
  selected = entry;
  if (!entry.open) { setOpen(entry, true); } else { refresh(); }
  renderBar();
}

/** Replace the value at `path` with any JSON (its text as it is in the file, to change). */
function editAsJson(path) {
  request({ type: 'jsonValueText', path }, reply => {
    if (reply.error) { showNotice(reply.error); return; }
    openJsonDialog({
      title: `Edit ${filePath(path)} as JSON`,
      value: reply.text,
      apply: ({ value }) => change({ op: 'set', path, value }),
    });
  });
}

/** A long string (`node`), or one on several lines: edited as text (read whole, when cut). */
function editLongText(path, node) {
  const open = (text) => openJsonDialog({
    title: `Edit ${filePath(path)}`,
    value: text,
    text: true,
    apply: ({ value }) => change({ op: 'set', path, value: JSON.stringify(value) }),
  });
  if (!node.bytes) { open(node.value); return; }
  request({ type: 'jsonValueText', path }, reply => {
    if (reply.error) { showNotice(reply.error); return; }
    open(JSON.parse(reply.text));
  });
}

/** Ask for a change from the dialog: a promise of the reason it was refused, or null. */
function change(edit) {
  return new Promise(resolve => {
    request({ type: 'jsonEdit', ...edit }, reply => resolve(reply.error ?? null));
  });
}

function removeEntry(entry) {
  if (!entry || entry === root) { return; }
  const path = entry.path;
  request({ type: 'jsonEdit', op: 'remove', path }, reply => {
    if (reply.error) { showNotice(reply.error); } else { showNotice(`Deleted ${filePath(path)}.`, true); }
  });
}

function parentIsList(entry) {
  return !!entry.parent && entry.parent.node.kind === 'array';
}

/** Whether the file can be changed here (not a copy to look at only, such as a CSV's column of JSON). */
function editable() {
  return !document.body.dataset.readonly;
}

/** When a double-click was last done from its second click (its dblclick event then not done again). */
let doubleClicked = 0;

function onTreeDoubleClick(e) {
  if (performance.now() - doubleClicked < 600) { return; }
  if (e.target.closest('.json-edit')) { return; }
  const rowEl = e.target.closest('.json-row[data-row]');
  const row = rowEl && rows[Number(rowEl.dataset.row)];
  if (!row || row.kind !== 'node') { return; }
  doubleClick(row.entry, e.target);
}

/** A double-click on the row of `entry` (`target`: where): its key renamed; its value edited; a list or an object opened. */
function doubleClick(entry, target) {
  select(entry);
  if (target.closest('[data-act]')) { return; }
  if (editable() && target.closest('.json-key') && entry !== root) { startEdit(entry, 'key'); return; }
  if (isContainer(entry.node)) { setOpen(entry, true); return; }
  if (editable()) { startEdit(entry, 'value'); }
}

function onTreeContextMenu(e) {
  // In an editor: its own menu (copy, paste), what is typed kept
  if (e.target.closest('.json-edit')) { return; }
  const rowEl = e.target.closest('.json-row[data-row]');
  const row = rowEl && rows[Number(rowEl.dataset.row)];
  if (!row || row.kind !== 'node') { return; }
  e.preventDefault();
  e.stopPropagation();
  const { entry } = row;
  select(entry);
  const node = entry.node;
  const items = [];
  if (editable()) { changeItems(entry, items); }
  items.push({ label: 'Copy Path', action: () => sendMessage({ type: 'copyToClipboard', text: pathText(entry.path) }) });
  items.push({ label: 'Copy Value', action: () => sendMessage({ type: 'jsonCopyValue', path: entry.path }) });
  if (isTableable(entry)) { items.push({ label: 'Show as Table', action: () => showAsTable(entry.path) }); }
  showContextMenu(e.pageX, e.pageY, items);
}

/** The menu's changes to a value. */
function changeItems(entry, items) {
  const node = entry.node;
  if (!isContainer(node)) { items.push({ label: 'Edit Value', title: 'F2, Enter or double-click', action: () => startEdit(entry, 'value') }); }
  items.push({ label: 'Edit as JSON…', title: 'Replace this value with any JSON', action: () => editAsJson(entry.path) });
  if (entry !== root && typeof node.key === 'string') { items.push({ label: 'Rename Key', title: 'Shift+F2, or double-click the key', action: () => startEdit(entry, 'key') }); }
  if (node.kind === 'object') { items.push({ label: 'Add Key', title: '+ on its row', action: () => startNew(entry) }); }
  if (node.kind === 'array') { items.push({ label: 'Add Item', title: '+ on its row', action: () => startNew(entry) }); }
  if (parentIsList(entry)) {
    const index = node.key;
    items.push({ label: 'Insert Item Before', action: () => startNew(entry.parent, index) });
    items.push({ label: 'Insert Item After', action: () => startNew(entry.parent, index + 1) });
    items.push({ label: 'Duplicate', action: () => sendEdit({ op: 'duplicate', path: entry.path }) });
  }
  if (entry !== root) { items.push({ label: 'Delete', title: 'Delete', action: () => removeEntry(entry) }); }
}

/** For tests: close what is open. */
export function resetJsonEditing() {
  editing = null;
  grid.resetGridEditing();
  closeJsonDialog();
}
