/**
 * A JSON file as nested tables (the Grid view): a list of objects is a
 * table, one row per item and one column per key; an object a table of its
 * keys and values; a list or an object in a cell opens inside it.
 *
 * Everything is changed in place, with the tree's changes (JsonPreview):
 * a value edited (double-click, F2, Enter), an item or a key deleted (− in
 * its row, × in a cell, Delete), added (+ Add item, + Add key, + in a cell
 * an item lacks, Insert above / below), a key added, renamed or removed in
 * every item of a list (its column's header). Undo undoes each in one step.
 *
 * Only what is shown is read: the first items of each list or object, more
 * on demand; the lists and objects opened in their cells.
 */

import { sendMessage } from '../core/messaging.js';
import { showContextMenu } from '../ui/ui.js';
import { isJsonDialogOpen } from './json-dialog.js';
import { editorText, typedJson, selectForEditing, nodeOfJson } from './json-values.js';

/** Items shown of a list or object at first; more at a time. */
export const FIRST = 20;
const MORE = 100;
/** The most items of one list or object shown (the rest: in the table or the tree). */
export const MAX_SHOWN = 1000;
/** Lists and objects opened by Expand all, at most; and how many levels down. */
const EXPAND_MAX = 200;
const EXPAND_DEPTH = 3;
/** Lists and objects read kept closed (opened again at once); past it, let go. */
const KEPT = 500;

/** What the tree gives (json-tree.js): requests, notices, the other views. */
let deps = null;
const el = {};
let fileName = '';
let rootNode = null;
/** What was read of each list and object shown, by path: { ready, count, nodes, loading, token, error }. */
const data = new Map();
/** The lists and objects open in their cell, by path. */
const open = new Set();
/** How many items of a list or object are shown, by path (FIRST when not said). */
const shown = new Map();
/** Lists and objects to open below once read, by path: how many levels. */
const expanding = new Map();
/** The lists and objects drawn last (read again after a change). */
let drawn = new Set();
/** The path of the cell selected ([]: none, the file's value). */
let selected = [];
/** Scroll to the selected cell once drawn. */
let scrollPending = false;
/**
 * What is being typed, and where:
 *  { kind: 'value', path, node, text }            a value, in its cell
 *  { kind: 'add', path, text, initial }          a key an item lacks, in its cell (path: the item's, and the key)
 *  { kind: 'key', path, text }                    a key of an object renamed
 *  { kind: 'column', path, key, text }            a key renamed in every item of the list at `path`
 *  { kind: 'newKey', path, key, text }            a key added to the object at `path` (its key, its value)
 *  { kind: 'newItem', path, index, columns, texts, initial }  an item added to the list at `path`, a row of inputs
 *  { kind: 'newValue', path, index, text, initial }  a value added to the list at `path`
 */
let editing = null;
/** What to do once the list or object at a path is read, by path. */
const whenRead = new Map();
/** Changes asked for from the grid, by request: what they move (see own). */
const ownEdits = new Map();
let tokens = 0;
/** Requests not answered yet; the drawing asked for at the next frame (0: none). */
let pending = 0;
let frame = 0;
let frames = 0;

const id = path => JSON.stringify(path);
/** Whether `path` is `outer` or inside it. */
const within = (outer, path) => outer.length <= path.length && outer.every((step, i) => step === path[i]);
const count = n => n.toLocaleString('en-US');
const isContainer = node => node && (node.kind === 'object' || node.kind === 'array');

/** Text for an attribute (quotes too). */
function attr(text) {
  return String(text).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const html = attr;

/** Whether the file can be changed here (not a copy to look at only). */
function editable() {
  return !document.body.dataset.readonly;
}

// ─── Reading ────────────────────────────────────────────────────────────────

/** Read the items of the list or object at `path` (as many as shown, from the first). */
function fetch(path) {
  const key = id(path);
  let d = data.get(key);
  if (!d) {
    d = { ready: false, count: 0, nodes: [], loading: false, token: 0, error: null };
    data.set(key, d);
  }
  const token = ++tokens;
  d.token = token;
  d.loading = true;
  const limit = Math.min(MAX_SHOWN, Math.max(FIRST, shown.get(key) ?? FIRST));
  pending++;
  deps.request({ type: 'jsonChildren', path, from: 0, limit, cells: true }, reply => {
    pending--;
    if (data.get(key) !== d || d.token !== token) { return; }
    d.loading = false;
    if (reply.error) {
      d.error = reply.error;
    } else {
      const same = d.ready && !d.error && d.count === reply.count && shownText(d.nodes) === shownText(reply.nodes);
      Object.assign(d, { ready: true, error: null, count: reply.count, nodes: reply.nodes });
      // What is shown already (a change shown at once, read again): not drawn again
      if (openBelow(path, d) || !same) { renderSoon(); }
    }
    if (reply.error) { renderSoon(); }
    const then = whenRead.get(key);
    whenRead.delete(key);
    if (then && d.ready) { then(); }
  });
}

/** What of the items of a list or object is shown (a table's rows: not how they start, never shown). */
function shownText(nodes) {
  return JSON.stringify(isTable(nodes) ? nodes.map(({ preview: _, ...row }) => row) : nodes);
}

/**
 * Draw what was read: answers that come together (a column opened in every
 * row) drawn once, at the next frame; the last one at once.
 */
function renderSoon() {
  if (pending === 0) { render(); return; }
  if (frame) { return; }
  const mine = ++frames;
  frame = mine;
  // (not if drawn before it: render clears it)
  requestAnimationFrame(() => { if (frame === mine) { render(); } });
}

/** Expand all: once read, what is in it opened too (a few levels down). */
function openBelow(path, d) {
  const key = id(path);
  const depth = expanding.get(key);
  if (depth === undefined) { return false; }
  expanding.delete(key);
  if (depth <= 0) { return false; }
  for (const p of containersIn(path, d)) {
    if (open.size >= EXPAND_MAX) { break; }
    open.add(id(p));
    expanding.set(id(p), depth - 1);
  }
  return true;
}

/** The lists and objects shown in the list or object at `path`: in its cells, when a table. */
function containersIn(path, d) {
  const items = d.nodes.slice(0, shownOf(path, d));
  const found = [];
  if (isTable(items)) {
    for (const item of items) {
      for (const c of item.cells) { if (isContainer(c)) { found.push([...path, item.key, c.key]); } }
    }
  } else {
    for (const item of items) { if (isContainer(item)) { found.push([...path, item.key]); } }
  }
  return found;
}

function shownOf(path, d) {
  return Math.min(d.count, MAX_SHOWN, shown.get(id(path)) ?? FIRST);
}

/** The items of a list as a table: all objects, each read with its keys. */
function isTable(items) {
  return items.length > 0 && items.every(n => n.kind === 'object' && n.cells);
}

/** The node at `path`, if read. */
function nodeAt(path) {
  if (path.length === 0) { return rootNode; }
  const last = path[path.length - 1];
  const parent = data.get(id(path.slice(0, -1)));
  const found = parent?.nodes.find(n => n.key === last);
  if (found) { return found; }
  // A cell of a table: in its row
  if (path.length < 2) { return undefined; }
  const row = data.get(id(path.slice(0, -2)))?.nodes.find(n => n.key === path[path.length - 2]);
  return row?.cells?.find(c => c.key === last);
}

// ─── Drawing ────────────────────────────────────────────────────────────────

export function render() {
  frame = 0;
  if (!el.grid || !rootNode || document.body.dataset.jsonView !== 'grid') { return; }
  drawn = new Set();
  // The editor typed in, drawn again: the focus and the caret kept
  const active = document.activeElement;
  const typing = active?.classList?.contains('jg-input') && el.grid.contains(active)
    ? { at: [...el.grid.querySelectorAll('.jg-input')].indexOf(active), start: active.selectionStart, end: active.selectionEnd }
    : null;
  const { scrollTop, scrollLeft } = el.grid;
  el.grid.innerHTML = isContainer(rootNode)
    ? `<div class="jg-root">${containerHtml([], rootNode)}</div>`
    : `<table class="jg"><tr>${valueCell([], rootNode)}</tr></table>`;
  el.grid.scrollTop = scrollTop;
  el.grid.scrollLeft = scrollLeft;
  if (data.size > KEPT) { for (const key of [...data.keys()]) { if (!drawn.has(key)) { data.delete(key); } } }
  showEditor(typing);
  showSelected();
  deps.renderBar();
}

/** The table of a list or object, with its "more" and its "+". */
function containerHtml(path, node) {
  const key = id(path);
  drawn.add(key);
  const d = data.get(key);
  if (!d) { fetch(path); }
  if (!d?.ready) {
    return d?.error ? `<div class="jg-note">${html(d.error)}</div>` : '<div class="jg-note">Loading…</div>';
  }
  const limit = shownOf(path, d);
  if (d.nodes.length < limit && !d.loading) { fetch(path); }
  const items = d.nodes.slice(0, limit);
  let out = node.kind === 'object' ? objectHtml(path, items) : listHtml(path, items);
  const left = d.count - items.length;
  if (left > 0) {
    out += items.length >= MAX_SHOWN
      ? `<div class="jg-more">… ${count(left)} more: ${node.kind === 'array' ? '<button class="json-link" data-act="table" data-p="' + attr(key) + '">show it as a table</button> or ' : ''}<button class="json-link" data-act="tree" data-p="${attr(key)}">see them in the tree</button></div>`
      : `<div class="jg-more">… ${count(left)} more: <button class="json-link" data-act="more" data-n="${FIRST}" data-p="${attr(key)}">show ${count(Math.min(FIRST, left))}</button>` +
        (left > FIRST ? ` · <button class="json-link" data-act="more" data-n="${MORE}" data-p="${attr(key)}">show ${count(Math.min(MORE, left))}</button>` : '') + '</div>';
  }
  if (editable()) {
    out += node.kind === 'object'
      ? `<button class="jg-add" data-act="addKey" data-p="${attr(key)}" title="Add a key to this object">+ Add key</button>`
      : `<button class="jg-add" data-act="addItem" data-p="${attr(key)}" title="Add an item at the end of this list">+ Add item</button>`;
  }
  return out;
}

const DEL = (act, path, title, label = '−') => editable()
  ? `<button class="jg-del" data-act="${act}" data-p="${attr(id(path))}" title="${attr(title)}" tabindex="-1">${label}</button>` : '';

function objectHtml(path, items) {
  let rows = items.map(n => {
    const p = [...path, n.key];
    const key = editing?.kind === 'key' && id(editing.path) === id(p)
      ? '<td class="jg-key jg-editing"><input class="jg-input" spellcheck="false" aria-label="Key"></td>'
      : `<td class="jg-key" data-key="${attr(id(p))}">${DEL('remove', p, `Delete ${n.key}`)}${html(n.key)}</td>`;
    return `<tr>${key}${valueCell(p, n)}</tr>`;
  }).join('');
  if (editing?.kind === 'newKey' && id(editing.path) === id(path)) {
    rows += '<tr class="jg-new"><td class="jg-key jg-editing"><input class="jg-input" data-field="key" spellcheck="false" placeholder="key" aria-label="New key"></td>' +
      '<td class="jg-cell jg-editing"><input class="jg-input" data-field="value" spellcheck="false" placeholder="value: text, or JSON (12, true, null, [], {})" aria-label="Its value"></td></tr>';
  }
  return rows ? `<table class="jg jg-object">${rows}</table>` : '<div class="jg-note">No keys</div>';
}

function listHtml(path, items) {
  if (isTable(items)) { return tableHtml(path, items); }
  let rows = items.map(n => `<tr>${indexCell([...path, n.key], n.key)}${valueCell([...path, n.key], n)}</tr>`);
  if (editing?.kind === 'newValue' && id(editing.path) === id(path)) {
    const at = Math.min(editing.index, rows.length);
    rows.splice(at, 0, `<tr class="jg-new"><td class="jg-idx">${editing.index}</td><td class="jg-cell jg-editing"><input class="jg-input" spellcheck="false" placeholder="text, or JSON (12, true, null, [], {})" aria-label="New item"></td></tr>`);
  }
  rows = rows.join('');
  return rows ? `<table class="jg jg-list">${rows}</table>` : '<div class="jg-note">Empty list</div>';
}

function indexCell(p, index) {
  return `<td class="jg-idx" data-p="${attr(id(p))}">${DEL('remove', p, 'Delete this item')}${index}</td>`;
}

/** The keys of the items, in the order they first come in. */
function columnsOf(items) {
  const columns = [];
  const seen = new Set();
  for (const item of items) {
    for (const c of item.cells) { if (!seen.has(c.key)) { seen.add(c.key); columns.push(c.key); } }
  }
  return columns;
}

/** What a column holds, to type a new value in it: 'string' (text as it is) or another kind. */
function hintOf(items, key) {
  for (const item of items) {
    const c = item.cells?.find(x => x.key === key);
    if (c && c.kind !== 'null') { return c.kind; }
  }
  return null;
}

function tableHtml(path, items) {
  const list = id(path);
  const columns = columnsOf(items);
  const canEdit = editable();
  const nested = key => items.some(n => isContainer(n.cells.find(c => c.key === key)));
  const head = columns.map(key => {
    if (editing?.kind === 'column' && editing.key === key && id(editing.path) === list) {
      return '<th class="jg-col jg-editing"><input class="jg-input" spellcheck="false" aria-label="Key of every item"></th>';
    }
    const opened = columnOpen(path, items, key);
    const twisty = nested(key) ? `<span class="jg-twisty" data-act="openColumn" title="${opened ? 'Close it in every row shown' : 'Open it in every row shown'}">${opened ? '▾' : '▸'}</span>` : '';
    const x = canEdit ? `<button class="jg-del jg-col-del" data-act="removeColumn" title="${attr(`Delete ${key} from every item of the list`)}" tabindex="-1">×</button>` : '';
    return `<th class="jg-col" data-list="${attr(list)}" data-col="${attr(key)}" title="${canEdit ? 'Double-click to rename it in every item · right-click for more' : ''}">${twisty}<span class="jg-col-name">${html(key)}</span>${x}</th>`;
  }).join('');
  const add = canEdit ? `<th class="jg-addcol"><button class="jg-plus" data-act="addColumn" data-p="${attr(list)}" title="Add a key to every item of the list" tabindex="-1">+</button></th>` : '';
  const rows = items.map(n => {
    const ip = [...path, n.key];
    const cells = new Map(n.cells.map(c => [c.key, c]));
    return `<tr>${indexCell(ip, n.key)}` + columns.map(key => {
      const p = [...ip, key];
      const c = cells.get(key);
      return c ? valueCell(p, c, true) : missingHtml(p);
    }).join('') + (canEdit ? '<td class="jg-fill"></td>' : '') + '</tr>';
  });
  if (editing?.kind === 'newItem' && id(editing.path) === list) {
    const at = Math.min(editing.index, rows.length);
    rows.splice(at, 0, `<tr class="jg-new"><td class="jg-idx">${editing.index}</td>` + editing.columns.map((key, i) =>
      `<td class="jg-cell jg-editing"><input class="jg-input" data-column="${i}" spellcheck="false" placeholder="${attr(key)}" aria-label="${attr(key)}"></td>`).join('') + (canEdit ? '<td class="jg-fill"></td>' : '') + '</tr>');
  }
  return `<table class="jg jg-table"><tr><th class="jg-idx">#</th>${head}${add}</tr>${rows.join('')}</table>`;
}

/** The cell of a key its item lacks (`path`: the item's, and the key): —, or what is typed in it. */
function missingHtml(p) {
  const key = p[p.length - 1];
  if (editing?.kind === 'add' && id(editing.path) === id(p)) {
    return `<td class="jg-cell jg-editing" data-missing="${attr(id(p))}"><input class="jg-input" spellcheck="false" aria-label="${attr(`${key} of this item`)}"></td>`;
  }
  const plus = editable() ? `<button class="jg-plus jg-cell-btn" data-act="addCell" title="${attr(`Add ${key} to this item`)}" tabindex="-1">+</button>` : '';
  return `<td class="jg-cell jg-missing" data-missing="${attr(id(p))}" title="${attr(`This item has no ${key}`)}"><span class="jg-none">—</span>${plus}</td>`;
}

/**
 * Draw again the cell of `path` only (a value being edited, or just
 * edited), not the whole grid; the whole grid when it is not on screen.
 */
function drawCell(path) {
  const td = cellOf(path) ?? missingCell(path);
  if (!td) { render(); return; }
  const node = nodeAt(path);
  td.outerHTML = node ? valueCell(path, node, td.closest('table')?.classList.contains('jg-table') ?? false) : missingHtml(path);
  showEditor(null);
  el.grid.querySelectorAll('.selected').forEach(c => c.classList.remove('selected'));
  showSelected();
}

/** Whether every row's value of the column is open (that has one to open). */
function columnOpen(path, items, key) {
  const cells = items.filter(n => isContainer(n.cells.find(c => c.key === key)));
  return cells.length > 0 && cells.every(n => open.has(id([...path, n.key, key])));
}

/** A value's cell: shown, or being edited; × (`x`): its key deleted from its item. */
function valueCell(p, node, x = false) {
  const pid = id(p);
  if (editing?.kind === 'value' && id(editing.path) === pid) {
    return `<td class="jg-cell jg-editing" data-p="${attr(pid)}"><input class="jg-input${node.kind === 'string' ? ' jg-input-string' : ''}" spellcheck="false" aria-label="Value"></td>`;
  }
  const del = x && editable() ? `<button class="jg-del jg-cell-btn" data-act="remove" data-p="${attr(pid)}" title="${attr(`Delete ${p[p.length - 1]} from this item`)}" tabindex="-1">×</button>` : '';
  const title = !isContainer(node) && editable() ? ' title="Double-click to edit · right-click for more"' : '';
  return `<td class="jg-cell${isContainer(node) ? ' jg-nested' : ''}${x ? ' jg-x' : ''}" data-p="${attr(pid)}"${title}>${cellHtml(p, node)}${del}</td>`;
}

function cellHtml(p, node) {
  if (!isContainer(node)) { return valueHtml(node); }
  const isOpen = open.has(id(p));
  const size = node.kind === 'array' ? (node.count === 1 ? '1 item' : `${count(node.count)} items`) : (node.count === 1 ? '1 key' : `${count(node.count)} keys`);
  const twisty = `<span class="jg-twisty" data-act="toggle">${isOpen ? '▾' : '▸'}</span>`;
  if (!isOpen) {
    const summary = node.preview ?? (node.kind === 'array' ? '[]' : '{}');
    return `${twisty}<span class="json-summary">${html(summary)}</span><span class="json-badge">${size}</span>`;
  }
  return `${twisty}<span class="json-badge">${size}</span>${containerHtml(p, node)}`;
}

function valueHtml(node) {
  const cut = node.bytes ? '…' : '';
  // Cut by the cell's width (a long string): whole in its tooltip
  const title = node.bytes ? ` title="${count(node.bytes)} bytes: shown in part. Copy the value to see it all."`
    : node.kind === 'string' && node.value.length > 50 ? ` title="${attr(node.value)}"` : '';
  switch (node.kind) {
    // (on one line: its line breaks as ↵)
    case 'string': return `<span class="json-str"${title}>"${html(node.value.replace(/\r?\n/g, '↵'))}${cut}"</span>`;
    case 'number': return `<span class="json-num"${title}>${html(node.value)}${cut}</span>`;
    case 'boolean': return `<span class="json-bool">${node.value}</span>`;
    default: return '<span class="json-null">null</span>';
  }
}

/** The editor drawn again: its text; the focus at first, or where it was (`typing`). */
function showEditor(typing) {
  if (!editing) { return; }
  const inputs = [...el.grid.querySelectorAll('.jg-editing .jg-input')];
  if (inputs.length === 0) { return; }
  if (editing.kind === 'newItem') {
    inputs.forEach(input => { input.value = editing.texts[Number(input.dataset.column)] ?? ''; });
  } else if (editing.kind === 'newKey') {
    inputs.forEach(input => { input.value = input.dataset.field === 'key' ? editing.key : editing.text; });
  } else {
    inputs[0].value = editing.text;
  }
  if (editing.focus !== false) {
    const first = inputs[editing.focusAt ?? 0] ?? inputs[0];
    first.focus();
    selectForEditing(first);
    editing.focus = false;
  } else if (typing && inputs[typing.at]) {
    inputs[typing.at].focus();
    inputs[typing.at].setSelectionRange?.(typing.start, typing.end);
  }
}

function showSelected() {
  const cell = cellOf(selected);
  cell?.classList.add('selected');
  if (cell && scrollPending) {
    scrollPending = false;
    cell.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }
}

/** The cell of `path` on screen: its value's, or its row's (an item of a table). */
function cellOf(path) {
  if (!el.grid) { return null; }
  return el.grid.querySelector(`td.jg-cell[data-p="${quoted(id(path))}"]`) ?? el.grid.querySelector(`td[data-p="${quoted(id(path))}"]`);
}

/** A text in a CSS attribute selector's quotes. */
function quoted(text) {
  return text.replace(/["\\]/g, '\\$&');
}

// ─── Selecting, opening ─────────────────────────────────────────────────────

function select(path, scroll = false) {
  selected = path;
  scrollPending = scroll;
  el.grid?.querySelectorAll('.selected').forEach(c => c.classList.remove('selected'));
  showSelected();
  deps.renderBar();
}

function toggle(path) {
  const key = id(path);
  if (open.has(key)) { open.delete(key); } else { open.add(key); }
  render();
}

/** Open or close a column's lists and objects in every row shown. */
function toggleColumn(path, key) {
  const d = data.get(id(path));
  if (!d) { return; }
  const items = d.nodes.slice(0, shownOf(path, d));
  const close = columnOpen(path, items, key);
  for (const n of items) {
    if (!isContainer(n.cells?.find(c => c.key === key))) { continue; }
    const p = id([...path, n.key, key]);
    if (close) { open.delete(p); } else { open.add(p); }
  }
  render();
}

function expandAll(path) {
  const node = nodeAt(path);
  if (!isContainer(node)) { return; }
  if (path.length > 0) { open.add(id(path)); }
  expanding.set(id(path), EXPAND_DEPTH);
  const d = data.get(id(path));
  if (d?.ready) { openBelow(path, d); }
  render();
}

function collapseAll() {
  open.clear();
  expanding.clear();
  selected = [];
  render();
  el.grid.scrollTop = 0;
}

/** Show the value at `path`: the lists and objects on its way opened, enough of their items shown. */
export function reveal(path) {
  if (path.length === 0) { select([], true); return; }
  deps.request({ type: 'jsonReveal', path }, reply => {
    if (reply.error) { deps.showNotice(reply.error); return; }
    for (let i = 0; i < path.length; i++) {
      const level = reply.levels[i];
      const found = level.nodes.findIndex(n => n.key === path[i]);
      if (found < 0) { break; }
      const at = level.from + found;
      const prefix = path.slice(0, i);
      if (at >= MAX_SHOWN) {
        deps.showNotice(`It is item ${count(at)} of ${deps.filePath(prefix)}: the grid shows the first ${count(MAX_SHOWN)}. Shown in the tree.`);
        deps.showInTree(path);
        return;
      }
      if (at >= (shown.get(id(prefix)) ?? FIRST)) { shown.set(id(prefix), Math.ceil((at + 1) / FIRST) * FIRST); }
      if (i > 0) { open.add(id(prefix)); }
    }
    selected = path;
    scrollPending = true;
    render();
    el.grid.focus({ preventScroll: true });
  });
}

// ─── Changes ────────────────────────────────────────────────────────────────

/**
 * Ask for a change; `now`: what it does, shown at once (the file is read
 * again once it is made; refused, what is shown is read again).
 */
function change(edit, { now, done } = {}) {
  const requestId = deps.request({ type: 'jsonEdit', ...edit }, reply => {
    if (reply.error) {
      ownEdits.delete(requestId);
      deps.showNotice(reply.error);
      readShownAgain();
      render();
      return;
    }
    done?.();
  });
  ownEdits.set(requestId, {});
  if (now) {
    // What it is in (read again once it is made): not shown over it by
    // answers to what was asked before it
    const parent = ['set', 'rename', 'remove', 'duplicate'].includes(edit.op) ? edit.path.slice(0, -1) : edit.path;
    for (const [key, d] of data) { if (within(JSON.parse(key), parent)) { d.token = ++tokens; } }
    now();
  }
}

function readShownAgain() {
  for (const key of [...data.keys()]) {
    if (drawn.has(key)) { fetch(JSON.parse(key)); } else { data.delete(key); }
  }
}

// ─── Changes shown at once ──────────────────────────────────────────────────

/** `node` becomes the value `json`. */
function setNode(node, json) {
  for (const k of Object.keys(node)) { if (k !== 'key') { delete node[k]; } }
  Object.assign(node, nodeOfJson(node.key, json), { key: node.key });
}

/** The row (an object in a list) at `path`, if read. */
function rowAt(path) {
  return data.get(id(path.slice(0, -1)))?.nodes.find(n => n.key === path[path.length - 1]);
}

/** An item put at `index` of the list at `list` (null: one removed there), the items after it moved. */
function itemsMoved(list, index, node) {
  const d = data.get(id(list));
  if (d?.ready) {
    if (node) {
      for (const n of d.nodes) { if (n.key >= index) { n.key++; } }
      if (index <= d.nodes.length) { d.nodes.splice(index, 0, node); }
      d.count++;
    } else {
      d.nodes = d.nodes.filter(n => n.key !== index);
      for (const n of d.nodes) { if (n.key > index) { n.key--; } }
      d.count--;
    }
  }
  move(list, index, node ? 1 : -1);
}

/** A key of an object, or of an item of a list (a cell), shown removed. */
function keyRemoved(path) {
  const key = path[path.length - 1];
  const d = data.get(id(path.slice(0, -1)));
  if (d?.ready && d.nodes.some(n => n.key === key)) {
    d.nodes = d.nodes.filter(n => n.key !== key);
    d.count--;
    return;
  }
  const row = rowAt(path.slice(0, -1));
  if (row?.cells) { row.cells = row.cells.filter(c => c.key !== key); row.count--; }
}

/** A change made (from here or not), or undone: what it changed read again. */
export function edited(message) {
  const own = message.requestId !== undefined ? ownEdits.get(message.requestId) : undefined;
  ownEdits.delete(message.requestId);
  if (message.replaced) {
    rootNode = message.root;
    data.clear();
    open.clear();
    shown.clear();
    expanding.clear();
    selected = [];
    render();
    return;
  }
  if (message.root) { rootNode = message.root; }
  // A value replaced (not from here, which moved what was open in it at once): what was open in it closes
  if (!own && message.drop !== undefined) {
    forgetBelow([...message.refresh, message.drop]);
  }
  // Not shown: read again when it is
  if (document.body.dataset.jsonView !== 'grid') {
    data.clear();
    return;
  }
  // What it made or changed selected (not while the next cell is typed in)
  if (!editing) {
    selected = message.select;
    scrollPending = true;
  }
  // Made here: shown already (drawn again if what is read again differs)
  // Read again (kept on screen until it is): the lists and objects the
  // change is in; not made here (undone, or from the tree), what is in it too
  for (const key of [...data.keys()]) {
    if (!drawn.has(key)) { data.delete(key); continue; }
    const path = JSON.parse(key);
    if (within(path, message.refresh) || (!own && within(message.refresh, path))) { fetch(path); }
  }
  if (own) {
    el.grid.querySelectorAll('.selected').forEach(c => c.classList.remove('selected'));
    showSelected();
    deps.renderBar();
  } else {
    render();
  }
}

/** Below `path`: nothing open or read (it was replaced). */
function forgetBelow(path) {
  const prefix = id(path).slice(0, -1);
  const below = key => key.startsWith(prefix) && key.length > prefix.length + 1 && key[prefix.length] === (path.length ? ',' : '');
  for (const map of [open, shown, expanding, data]) {
    for (const key of [...map.keys()]) { if (below(key)) { map.delete(key); } }
  }
}

/** An item added (`by` 1) or removed (-1) at `index` of the list at `list`: what is open below the items after it moves with them. */
function move(list, index, by) {
  const n = list.length;
  remap(path => {
    if (path.length <= n || id(path.slice(0, n)) !== id(list) || typeof path[n] !== 'number') { return path; }
    if (by < 0 && path[n] === index) { return null; }
    if (path[n] >= index) { path[n] += by; }
    return path;
  });
}

/** A key renamed (in the object at `parent`, or with `every`, in every item of the list at `parent`): what is open in its value moves with it. */
function renamed(parent, key, to, every = false) {
  const n = parent.length + (every ? 1 : 0);
  remap(path => {
    if (path.length <= n || id(path.slice(0, parent.length)) !== id(parent) || path[n] !== key) { return path; }
    if (every && typeof path[parent.length] !== 'number') { return path; }
    path[n] = to;
    return path;
  });
}

/** The paths of what is open, shown and read, changed by `change` (null: let go). */
function remap(change) {
  const of = key => { const path = change(JSON.parse(key)); return path ? id(path) : null; };
  for (const set of [open, drawn]) {
    const keys = [...set].map(of).filter(k => k !== null);
    set.clear();
    keys.forEach(k => set.add(k));
  }
  for (const map of [shown, expanding, data]) {
    const entries = [...map].map(([k, v]) => [of(k), v]).filter(([k]) => k !== null);
    map.clear();
    for (const [k, v] of entries) { map.set(k, v); }
  }
}

/** Edit the value at `path` in its cell; a list, an object, a long string: in the dialog. */
function startEdit(path) {
  if (!editable()) { return; }
  const node = nodeAt(path);
  if (!node) { return; }
  if (isContainer(node) || node.bytes) { deps.editAsJson(path); return; }
  if (node.kind === 'string' && (node.value.includes('\n') || node.value.length > 80)) { deps.editLongText(path, node); return; }
  select(path);
  editing = { kind: 'value', path, node, text: editorText(node) };
  drawCell(path);
}

function cancelEdit() {
  const e = editing;
  editing = null;
  if (e.kind === 'value' || e.kind === 'add') { drawCell(e.path); } else { render(); }
  el.grid.focus({ preventScroll: true });
}

/** Apply what is typed; `next`: then edit the cell after it in its row (Tab), or before (-1). */
function commitEdit(next = 0) {
  const e = editing;
  if (!e) { return; }
  editing = null;
  switch (e.kind) {
    case 'value': {
      const node = e.node;
      const value = typedJson(e.text);
      if (value !== editorText(node)) { change({ op: 'set', path: e.path, value }, { now: () => setNode(node, value) }); }
      break;
    }
    case 'add': {
      const key = e.path[e.path.length - 1];
      const value = e.text.trim() === '' ? 'null' : typedJson(e.text);
      change({ op: 'insert', path: e.path.slice(0, -1), key, value }, {
        now: () => { const row = rowAt(e.path.slice(0, -1)); if (row?.cells) { row.cells.push(nodeOfJson(key, value)); row.count++; } },
      });
      break;
    }
    case 'key': {
      const old = e.path[e.path.length - 1];
      if (!e.text || e.text === old) { break; }
      const parent = e.path.slice(0, -1);
      change({ op: 'rename', path: e.path, key: e.text }, {
        now: () => {
          const node = data.get(id(parent))?.nodes.find(n => n.key === old);
          if (node) { node.key = e.text; }
          renamed(parent, old, e.text);
        },
      });
      break;
    }
    case 'column':
      if (!e.text || e.text === e.key) { break; }
      change({ op: 'renameKeyInItems', path: e.path, key: e.key, newKey: e.text }, {
        now: () => {
          for (const row of data.get(id(e.path))?.nodes ?? []) {
            const c = row.cells?.find(x => x.key === e.key);
            if (c && !row.cells.some(x => x.key === e.text)) { c.key = e.text; }
          }
          renamed(e.path, e.key, e.text, true);
        },
      });
      break;
    case 'newKey': {
      if (!e.key) { deps.showNotice('Write the key.'); editing = { ...e, focus: true, focusAt: 0 }; render(); return; }
      const value = e.text.trim() === '' ? 'null' : typedJson(e.text);
      change({ op: 'insert', path: e.path, key: e.key, value }, {
        now: () => { const d = data.get(id(e.path)); if (d?.ready) { if (d.nodes.length === d.count) { d.nodes.push(nodeOfJson(e.key, value)); } d.count++; } },
      });
      break;
    }
    case 'newItem': {
      // The keys typed (not one left as it was)
      const fields = e.columns.map((key, i) => [key, e.texts[i] ?? e.initial[i]]).filter(([, text], i) => text.trim() !== '' && text !== e.initial[i]);
      const cells = fields.map(([key, text]) => nodeOfJson(key, typedJson(text)));
      const value = `{${fields.map(([key, text]) => `${JSON.stringify(key)}: ${typedJson(text)}`).join(', ')}}`;
      change({ op: 'insert', path: e.path, index: e.index, value }, {
        now: () => itemsMoved(e.path, e.index, { key: e.index, kind: 'object', count: cells.length, keys: cells.slice(0, 3).map(c => c.key), cells }),
      });
      break;
    }
    case 'newValue': {
      if (e.text.trim() === '') { break; }
      const value = typedJson(e.text);
      change({ op: 'insert', path: e.path, index: e.index, value }, { now: () => itemsMoved(e.path, e.index, nodeOfJson(e.index, value)) });
      break;
    }
  }
  // A value, a cell: drawn alone (and Tab: the next one edited)
  if (e.kind === 'value' || e.kind === 'add') {
    drawCell(e.path);
    const sibling = next ? siblingCell(cellOf(e.path) ?? missingCell(e.path), next) : null;
    if (sibling) { editCell(sibling); return; }
  } else {
    render();
  }
  el.grid.focus({ preventScroll: true });
}

function missingCell(path) {
  return el.grid.querySelector(`td[data-missing="${quoted(id(path))}"]`);
}

/** The cell next to `cell` in its row (`by` 1) or before it (-1), skipping the row's index. */
function siblingCell(cell, by) {
  if (!cell) { return null; }
  let next = by > 0 ? cell.nextElementSibling : cell.previousElementSibling;
  while (next && !(next.dataset.p || next.dataset.missing)) { next = by > 0 ? next.nextElementSibling : next.previousElementSibling; }
  return next && !next.classList.contains('jg-idx') ? next : null;
}

/** Edit a cell: its value, or the key its item lacks. */
function editCell(cell) {
  if (cell.dataset.missing) { addCell(JSON.parse(cell.dataset.missing)); return; }
  const path = JSON.parse(cell.dataset.p);
  if (isContainer(nodeAt(path))) { select(path); return; }
  startEdit(path);
}

/** Type the value of the key `path` ends with, which its item lacks. */
function addCell(path) {
  if (!editable()) { return; }
  const list = path.slice(0, -2);
  const d = data.get(id(list));
  const items = d ? d.nodes.slice(0, shownOf(list, d)) : [];
  select(path);
  const text = hintOf(items, path[path.length - 1]) === 'string' ? '""' : '';
  editing = { kind: 'add', path, text, initial: text };
  drawCell(path);
}

/** Add an item to the list at `path`, at `index` (its end by default): typed in a row of its own. */
function addItem(path, index) {
  if (!editable()) { return; }
  const d = data.get(id(path));
  if (!d?.ready) { return; }
  // (at the end of a list longer than shown: its row after those shown, with its index)
  const at = index ?? d.count;
  const items = d.nodes.slice(0, shownOf(path, d));
  if (isTable(items)) {
    const columns = columnsOf(items);
    if (columns.length === 0) {
      change({ op: 'insert', path, index: at, value: '{}' }, { now: () => itemsMoved(path, at, { key: at, kind: 'object', count: 0, keys: [], cells: [] }) });
      render();
      return;
    }
    // A column of strings: typed in its quotes
    const initial = columns.map(k => (hintOf(items, k) === 'string' ? '""' : ''));
    editing = { kind: 'newItem', path, index: at, columns, initial, texts: [...initial] };
  } else {
    const kinds = new Set(items.filter(n => !isContainer(n)).map(n => n.kind));
    const text = kinds.size === 1 && kinds.has('string') ? '""' : '';
    editing = { kind: 'newValue', path, index: at, text, initial: text };
  }
  render();
}

function addKey(path) {
  if (!editable()) { return; }
  editing = { kind: 'newKey', path, key: '', text: '' };
  render();
}

function remove(path) {
  if (!editable() || path.length === 0) { return; }
  const last = path[path.length - 1];
  const parent = path.slice(0, -1);
  change({ op: 'remove', path }, {
    now: () => (typeof last === 'number' ? itemsMoved(parent, last, null) : keyRemoved(path)),
    done: () => deps.showNotice(`Deleted ${deps.filePath(path)}.`, true),
  });
  render();
}

function duplicate(path) {
  const last = path[path.length - 1];
  const list = path.slice(0, -1);
  const node = nodeAt(path);
  change({ op: 'duplicate', path }, { now: () => node && itemsMoved(list, last + 1, { ...JSON.parse(JSON.stringify(node)), key: last + 1 }) });
  render();
}

/** A key added to every item of the list at `path`: its name and value asked for. */
function addColumn(path) {
  deps.openDialog({
    title: `Add a key to every item of ${deps.filePath(path)}`,
    key: '',
    value: 'null',
    note: 'Items that have the key already keep their value.',
    apply: ({ key, value }) => (!key ? Promise.resolve('Write the key.') : deps.change({ op: 'addKeyToItems', path, key, value })),
  });
}

function removeColumn(path, key) {
  change({ op: 'removeKeyFromItems', path, key }, {
    now: () => { for (const row of data.get(id(path))?.nodes ?? []) { if (row.cells?.some(c => c.key === key)) { keyRemoved([...path, row.key, key]); } } },
    done: () => deps.showNotice(`Deleted ${key} from every item of ${deps.filePath(path)}.`, true),
  });
  render();
}

function renameColumn(path, key) {
  if (!editable()) { return; }
  editing = { kind: 'column', path, key, text: key };
  render();
}

// ─── The bar: path and actions ──────────────────────────────────────────────

function button(act, label, title) {
  return `<button class="btn" data-act="${act}" title="${attr(title)}">${html(label)}</button>`;
}

/** The selected value's path and what can be done with it, in the bar. */
export function renderBar(pathEl, actionsEl) {
  const crumbs = [`<span class="json-crumb" data-depth="0" title="The file's value ($)">${html(fileName)}</span>`];
  selected.forEach((p, i) => crumbs.push(`<span class="json-crumb" data-depth="${i + 1}">${html(deps.pathText([p]).slice(1))}</span>`));
  pathEl.innerHTML = `<span class="json-code">${crumbs.join('')}</span>`;
  const node = nodeAt(selected);
  let actions = button('copyPath', 'Copy path', 'Copy this path') + button('copyValue', 'Copy value', 'Copy this value as JSON');
  if (node?.kind === 'array' && node.count > 0) { actions += button('table', 'Show as table', 'Show this list as a table: filter, sort, query it with SQL, save it as CSV or Parquet'); }
  actions += button('tree', 'Show in tree', 'Show this value in the tree');
  if (isContainer(node)) { actions += button('expand', 'Expand all', 'Open what is in it, a few levels down'); }
  actions += button('collapse', 'Collapse all', 'Close every list and object');
  actionsEl.innerHTML = actions;
}

/** A click in the bar (the grid shown). */
export function onBarClick(e) {
  const crumb = e.target.closest('.json-crumb');
  if (crumb) { select(selected.slice(0, Number(crumb.dataset.depth)), true); return; }
  switch (e.target.closest('[data-act]')?.dataset.act) {
    case 'copyPath': sendMessage({ type: 'copyToClipboard', text: deps.pathText(selected) }); break;
    case 'copyValue': sendMessage({ type: 'jsonCopyValue', path: selected }); break;
    case 'table': deps.showAsTable(selected); break;
    case 'tree': deps.showInTree(selected); break;
    case 'expand': expandAll(selected); break;
    case 'collapse': collapseAll(); break;
  }
}

// ─── Events ─────────────────────────────────────────────────────────────────

const pathOf = (target) => JSON.parse(target.dataset.p);

function onClick(e) {
  if (e.target.closest('.jg-editing')) { return; }
  clicked(e);
  // (a button clicked is drawn again: the keys stay the grid's)
  if (!editing && !isJsonDialogOpen()) { el.grid.focus({ preventScroll: true }); }
}

/** Clicked elsewhere while typing: what is typed applied; a new item, key or value with nothing typed left out. */
function leaveEdit() {
  const e = editing;
  const untouched = e.kind === 'newItem' ? e.columns.every((_, i) => (e.texts[i] ?? e.initial[i]) === e.initial[i])
    : e.kind === 'newKey' ? !e.key && !e.text
    : e.kind === 'newValue' || e.kind === 'add' ? e.text === e.initial
    : false;
  if (untouched) { cancelEdit(); } else { commitEdit(); }
}

function clicked(e) {
  if (editing) { leaveEdit(); }
  const act = e.target.closest('[data-act]');
  const th = e.target.closest('th.jg-col');
  if (act) {
    const holder = act.closest('[data-p]') ?? act;
    switch (act.dataset.act) {
      case 'toggle': select(pathOf(holder)); toggle(pathOf(holder)); return;
      case 'more': {
        const path = pathOf(act);
        shown.set(id(path), Math.min(MAX_SHOWN, (shown.get(id(path)) ?? FIRST) + Number(act.dataset.n)));
        render();
        return;
      }
      case 'remove': remove(pathOf(act)); return;
      case 'addCell': addCell(JSON.parse(act.closest('td').dataset.missing)); return;
      case 'addItem': addItem(pathOf(act)); return;
      case 'addKey': addKey(pathOf(act)); return;
      case 'addColumn': addColumn(pathOf(act)); return;
      case 'removeColumn': removeColumn(JSON.parse(th.dataset.list), th.dataset.col); return;
      case 'openColumn': toggleColumn(JSON.parse(th.dataset.list), th.dataset.col); return;
      case 'table': deps.showAsTable(pathOf(act)); return;
      case 'tree': deps.showInTree(pathOf(act)); return;
    }
  }
  const cell = e.target.closest('td[data-p]');
  if (cell) { select(pathOf(cell)); return; }
  const missing = e.target.closest('td[data-missing]');
  if (missing) { select(JSON.parse(missing.dataset.missing)); }
}

function onDoubleClick(e) {
  if (e.target.closest('.jg-editing, button')) { return; }
  const th = e.target.closest('th.jg-col');
  if (th) { renameColumn(JSON.parse(th.dataset.list), th.dataset.col); return; }
  const key = e.target.closest('td[data-key]');
  if (key && editable()) {
    const path = JSON.parse(key.dataset.key);
    editing = { kind: 'key', path, text: String(path[path.length - 1]) };
    render();
    return;
  }
  const missing = e.target.closest('td[data-missing]');
  if (missing) { addCell(JSON.parse(missing.dataset.missing)); return; }
  const cell = e.target.closest('td[data-p]');
  if (!cell) { return; }
  const path = pathOf(cell);
  if (isContainer(nodeAt(path))) { toggle(path); } else { startEdit(path); }
}

function onEditorInput(e) {
  if (!editing || !e.target.classList.contains('jg-input')) { return; }
  const input = e.target;
  if (editing.kind === 'newItem') { editing.texts[Number(input.dataset.column)] = input.value; return; }
  if (editing.kind === 'newKey' && input.dataset.field === 'key') { editing.key = input.value; return; }
  editing.text = input.value;
}

function onEditorKey(e) {
  if (!editing || !e.target.classList.contains('jg-input')) { return; }
  e.stopPropagation();
  if (e.key === 'Enter') { e.preventDefault(); commitEdit(); return; }
  if (e.key === 'Escape') { e.preventDefault(); cancelEdit(); return; }
  if (e.key === 'Tab' && (editing.kind === 'value' || editing.kind === 'add')) {
    e.preventDefault();
    commitEdit(e.shiftKey ? -1 : 1);
  }
}

/** Arrows: the cell next to the selected one in its table. */
function neighbour(cell, key) {
  const row = cell.parentElement;
  const table = row.closest('table');
  const rows = [...table.rows].filter(r => r.closest('table') === table);
  const r = rows.indexOf(row);
  const c = [...row.cells].indexOf(cell);
  const at = (ri, ci) => rows[ri]?.cells[ci];
  const usable = x => x && (x.dataset.p || x.dataset.missing);
  switch (key) {
    case 'ArrowRight': { let x = cell.nextElementSibling; while (x && !usable(x)) { x = x.nextElementSibling; } return x; }
    case 'ArrowLeft': { let x = cell.previousElementSibling; while (x && !usable(x)) { x = x.previousElementSibling; } return x; }
    case 'ArrowDown': { for (let i = r + 1; i < rows.length; i++) { if (usable(at(i, c))) { return at(i, c); } } return null; }
    case 'ArrowUp': { for (let i = r - 1; i >= 0; i--) { if (usable(at(i, c))) { return at(i, c); } } return null; }
  }
  return null;
}

function onKey(e) {
  if (editing || e.target.closest?.('.jg-editing')) { return; }
  const cell = cellOf(selected) ?? (selected.length ? missingCell(selected) : null);
  const node = nodeAt(selected);
  switch (e.key) {
    case 'ArrowRight': case 'ArrowLeft': case 'ArrowDown': case 'ArrowUp': {
      if (!cell) {
        const first = el.grid.querySelector('td[data-p], td[data-missing]');
        if (first) { select(JSON.parse(first.dataset.p ?? first.dataset.missing), true); }
        break;
      }
      // Into an open list or object (→), out of it (←) when there is nothing that way
      const next = neighbour(cell, e.key);
      if (next) { select(JSON.parse(next.dataset.p ?? next.dataset.missing), true); break; }
      if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        const outer = cell.parentElement.closest('table')?.parentElement?.closest('td[data-p]');
        if (outer) { select(pathOf(outer), true); }
      } else if (e.key === 'ArrowRight' && open.has(id(selected))) {
        const inner = cell.querySelector('td[data-p], td[data-missing]');
        if (inner) { select(JSON.parse(inner.dataset.p ?? inner.dataset.missing), true); }
      }
      break;
    }
    case 'Enter':
      if (cell?.classList.contains('jg-idx')) { break; }
      if (cell?.dataset.missing) { addCell(selected); } else if (isContainer(node)) { toggle(selected); } else { startEdit(selected); }
      break;
    case ' ':
      if (isContainer(node)) { toggle(selected); }
      break;
    case 'F2':
      if (cell?.dataset.missing) { addCell(selected); } else { startEdit(selected); }
      break;
    case 'Delete':
    case 'Backspace':
      if (!editable() || selected.length === 0 || cell?.dataset.missing) { return; }
      remove(selected);
      break;
    case '*':
      expandAll(selected);
      break;
    case 'c':
      if (!(e.metaKey || e.ctrlKey)) { return; }
      sendMessage({ type: 'jsonCopyValue', path: selected });
      break;
    default:
      return;
  }
  e.preventDefault();
  e.stopPropagation();
}

function onContextMenu(e) {
  const th = e.target.closest('th.jg-col');
  const cell = e.target.closest('td[data-p], td[data-missing]');
  if (!th && !cell) { return; }
  e.preventDefault();
  e.stopPropagation();
  if (editing) { leaveEdit(); }
  const items = [];
  const canEdit = editable();
  if (th) {
    const list = JSON.parse(th.dataset.list);
    const key = th.dataset.col;
    if (th.querySelector('.jg-twisty')) {
      // What it will do: open them, or close them (all open already)
      const d = data.get(id(list));
      const opened = d ? columnOpen(list, d.nodes.slice(0, shownOf(list, d)), key) : false;
      items.push({ label: opened ? 'Close in Every Row' : 'Open in Every Row', action: () => toggleColumn(list, key) });
    }
    if (canEdit) {
      items.push({ label: 'Rename Key in Every Item', title: 'Double-click the header', action: () => renameColumn(list, key) });
      items.push({ label: 'Add a Key to Every Item…', action: () => addColumn(list) });
      items.push({ label: `Delete ${key} from Every Item`, action: () => removeColumn(list, key) });
    }
    items.push({ label: 'Copy Key', action: () => sendMessage({ type: 'copyToClipboard', text: key }) });
    showContextMenu(e.pageX, e.pageY, items);
    return;
  }
  if (cell.dataset.missing) {
    const path = JSON.parse(cell.dataset.missing);
    select(path);
    if (canEdit) { items.push({ label: `Add ${path[path.length - 1]} to This Item`, action: () => addCell(path) }); }
    rowItems(path.slice(0, -1), items);
    showContextMenu(e.pageX, e.pageY, items);
    return;
  }
  const path = pathOf(cell);
  select(path);
  const node = nodeAt(path);
  const row = cell.classList.contains('jg-idx');
  if (canEdit && !row) {
    if (!isContainer(node)) { items.push({ label: 'Edit Value', title: 'F2, Enter or double-click', action: () => startEdit(path) }); }
    items.push({ label: 'Edit as JSON…', title: 'Replace this value with any JSON', action: () => deps.editAsJson(path) });
    if (node?.kind === 'object') { items.push({ label: 'Add Key', action: () => { open.add(id(path)); ensureRead(path, () => addKey(path)); } }); }
    if (node?.kind === 'array') { items.push({ label: 'Add Item', action: () => { open.add(id(path)); ensureRead(path, () => addItem(path)); } }); }
    if (path.length > 0) {
      const last = path[path.length - 1];
      const inTable = cell.classList.contains('jg-x');
      items.push({ label: inTable ? `Delete ${last} from This Item` : typeof last === 'number' ? 'Delete Item' : `Delete ${last}`, title: 'Delete', action: () => remove(path) });
    }
  }
  if (typeof path[path.length - 1] === 'number') { rowItems(path, items, row); }
  items.push({ label: 'Copy Path', action: () => sendMessage({ type: 'copyToClipboard', text: deps.pathText(path) }) });
  items.push({ label: 'Copy Value', action: () => sendMessage({ type: 'jsonCopyValue', path }) });
  if (node?.kind === 'array' && node.count > 0) { items.push({ label: 'Show as Table', action: () => deps.showAsTable(path) }); }
  items.push({ label: 'Show in Tree', action: () => deps.showInTree(path) });
  showContextMenu(e.pageX, e.pageY, items);
}

/** The menu's changes to an item of a list; `row`: from its row (else from its value, which has its own). */
function rowItems(path, items, row = true) {
  if (!editable() || typeof path[path.length - 1] !== 'number') { return; }
  const list = path.slice(0, -1);
  const index = path[path.length - 1];
  items.push({ label: 'Insert Item Above', action: () => addItem(list, index) });
  items.push({ label: 'Insert Item Below', action: () => addItem(list, index + 1) });
  items.push({ label: 'Duplicate Item', action: () => duplicate(path) });
  if (row) {
    items.push({ label: 'Delete Item', title: 'Delete', action: () => remove(path) });
    items.push({ label: 'Edit Item as JSON…', action: () => deps.editAsJson(path) });
  }
}

/** `then` once the list or object at `path` (opened) is read. */
function ensureRead(path, then) {
  if (data.get(id(path))?.ready) { then(); return; }
  whenRead.set(id(path), then);
  render();
}

// ─── Set up ─────────────────────────────────────────────────────────────────

/** A file opened, or read again: its root. */
export function reset(root, name) {
  rootNode = root;
  fileName = name;
  data.clear();
  open.clear();
  shown.clear();
  expanding.clear();
  selected = [];
  editing = null;
  render();
}

export function setFileName(name) {
  fileName = name;
}

export function initJsonGrid(dependencies) {
  el.grid = document.getElementById('jsonGrid');
  if (!el.grid) { return false; }
  deps = dependencies;
  el.grid.addEventListener('click', onClick);
  el.grid.addEventListener('dblclick', onDoubleClick);
  el.grid.addEventListener('contextmenu', onContextMenu);
  el.grid.addEventListener('keydown', onEditorKey, true);
  el.grid.addEventListener('keydown', onKey);
  el.grid.addEventListener('input', onEditorInput);
  return true;
}

/** For tests: nothing being typed. */
export function resetGridEditing() {
  editing = null;
}
