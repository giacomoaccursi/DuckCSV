/**
 * Inspector for nested values (lists, structs, maps): the whole value of a
 * cell as a tree that can be opened and closed, copied as JSON and, when the
 * column can be edited, edited as JSON.
 */

import { sendMessage } from '../core/messaging.js';
import { exactNumber, formatCompact, isExactNumber, parseExact, parseType, shortType } from './nested-format.js';

let panel = null;
let onKeydown = null;

export function isInspectorOpen() { return panel !== null; }

export function closeInspector() {
  if (panel) { panel.remove(); panel = null; }
  if (onKeydown) { document.removeEventListener('keydown', onKeydown, true); onKeydown = null; }
}

/**
 * @param {object} options
 * @param {string} options.title - e.g. "customer · row 3"
 * @param {string} options.type - the column's type
 * @param {*} options.value - the parsed JSON value
 * @param {((json: string) => void)|null} options.onSave - set when the cell can be edited
 */
export function openInspector({ title, type, value, onSave }) {
  closeInspector();
  panel = el('div', 'nested-inspector');
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', title);

  // The header stays short: a column's whole type can be hundreds of fields
  // long (it has its own tab)
  const head = el('div', 'nested-inspector-head');
  const titles = el('div', 'nested-inspector-titles');
  const typeLine = el('div', 'nested-inspector-type', `${shortType(type)} · ${countLabel(value)}`);
  typeLine.title = type;
  titles.append(el('div', 'nested-inspector-title', title), typeLine);
  head.appendChild(titles);

  const actions = el('div', 'nested-inspector-actions');
  const copy = button('Copy JSON', () => sendMessage({ type: 'copyToClipboard', text: JSON.stringify(value, null, 2) }));
  actions.appendChild(copy);
  if (onSave) {
    // In the tree (it still opens and closes), or the whole value as JSON text
    actions.appendChild(button('Edit', () => { showTab('value'); showTreeEditor(body, value, onSave); }));
    actions.appendChild(button('Edit as JSON', () => { showTab('value'); showEditor(body, value, onSave); }));
  }
  actions.appendChild(button('×', closeInspector, 'nested-inspector-close', 'Close (Esc)'));
  head.appendChild(actions);

  // Value | Schema
  const tabs = el('div', 'nested-inspector-tabs');
  tabs.setAttribute('role', 'tablist');
  const valueTab = tabButton('Value', () => showTab('value'));
  const schemaTab = tabButton('Schema', () => showTab('schema'));
  tabs.append(valueTab, schemaTab);

  const body = el('div', 'nested-inspector-body');
  body.appendChild(renderNode(null, value, 0));
  const schema = el('div', 'nested-inspector-body nested-schema');
  schema.hidden = true;
  let schemaBuilt = false;
  function showTab(name) {
    const isSchema = name === 'schema';
    if (isSchema && !schemaBuilt) { buildSchema(schema, type); schemaBuilt = true; }
    body.hidden = isSchema;
    schema.hidden = !isSchema;
    valueTab.classList.toggle('active', !isSchema);
    schemaTab.classList.toggle('active', isSchema);
    valueTab.setAttribute('aria-selected', String(!isSchema));
    schemaTab.setAttribute('aria-selected', String(isSchema));
  }
  showTab('value');
  panel.append(head, tabs, body, schema);
  document.body.appendChild(panel);

  onKeydown = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeInspector(); }
  };
  document.addEventListener('keydown', onKeydown, true);
}

function countLabel(value) {
  if (Array.isArray(value)) { return value.length === 1 ? '1 item' : `${value.length} items`; }
  if (value !== null && typeof value === 'object' && !isExactNumber(value)) {
    const n = Object.keys(value).length;
    return n === 1 ? '1 field' : `${n} fields`;
  }
  return 'value';
}

function tabButton(label, onClick) {
  const b = button(label, onClick, 'nested-inspector-tab');
  b.setAttribute('role', 'tab');
  return b;
}

/** The column's type as a tree of fields, with a filter on their names. */
function buildSchema(container, type) {
  const tree = parseType(type);
  const filter = document.createElement('input');
  filter.type = 'search';
  filter.className = 'nested-schema-filter';
  filter.placeholder = 'Filter fields';
  filter.setAttribute('aria-label', 'Filter fields');
  const root = el('div', 'nested-schema-tree');
  const whole = el('div', 'nested-schema-whole');
  const top = el('div', 'nested-leaf');
  top.appendChild(el('span', 'nested-type', tree.type));
  if (tree.fields) {
    for (const field of tree.fields) { root.appendChild(renderField(field, 0)); }
  } else {
    root.appendChild(top);
  }
  // The type as DuckDB writes it, for a CAST or a CREATE TABLE
  const copyType = button('Copy type', () => sendMessage({ type: 'copyToClipboard', text: type }));
  whole.append(el('span', 'nested-count', `${countFields(tree)} fields`), copyType);
  container.append(filter, whole, root);
  filter.addEventListener('input', () => filterFields(root, filter.value.trim().toLowerCase()));
}

function countFields(node) {
  return (node.fields || []).reduce((n, f) => n + 1 + countFields(f), 0);
}

function renderField(field, depth) {
  const label = (row) => {
    row.appendChild(el('span', 'nested-key', `${field.name}: `));
    row.appendChild(el('span', 'nested-type', field.fields ? shortType(field.type) : field.type));
  };
  if (!field.fields) {
    const row = el('div', 'nested-leaf nested-field');
    row.dataset.name = field.name.toLowerCase();
    label(row);
    return row;
  }
  const node = document.createElement('details');
  node.className = 'nested-node nested-field';
  node.dataset.name = field.name.toLowerCase();
  node.open = depth < 1;
  const summary = document.createElement('summary');
  label(summary);
  summary.appendChild(el('span', 'nested-count', ` {${field.fields.length}}`));
  node.appendChild(summary);
  const children = el('div', 'nested-children');
  for (const child of field.fields) { children.appendChild(renderField(child, depth + 1)); }
  node.appendChild(children);
  return node;
}

/** Show the fields whose name contains `term`, with the fields around them; open the way to them. */
function filterFields(root, term) {
  const visit = (node) => {
    const own = term === '' || node.dataset.name.includes(term);
    let inside = false;
    const children = node.tagName === 'DETAILS' ? node.querySelector(':scope > .nested-children').children : [];
    for (const child of children) {
      // Under a matching field everything shows
      if (own && term !== '') { showAll(child); inside = true; continue; }
      if (visit(child)) { inside = true; }
    }
    const shown = own || inside;
    node.hidden = !shown;
    if (node.tagName === 'DETAILS' && term !== '') { node.open = inside && !own ? true : node.open; }
    return shown;
  };
  const showAll = (node) => {
    node.hidden = false;
    if (node.tagName === 'DETAILS') { for (const c of node.querySelector(':scope > .nested-children').children) { showAll(c); } }
  };
  for (const child of root.children) { if (child.dataset.name !== undefined) { visit(child); } }
}

/**
 * A tree node: objects and lists open/close (the first two levels start open).
 * With `edit`, values are fields to change (see showTreeEditor); `path` is
 * where this node is in the value.
 */
export function renderNode(key, value, depth, edit = null, path = []) {
  const isList = Array.isArray(value);
  const isObject = value !== null && typeof value === 'object' && !isList && !isExactNumber(value);
  if (!isList && !isObject) {
    const row = el('div', 'nested-leaf');
    if (key !== null) { row.appendChild(el('span', 'nested-key', `${key}: `)); }
    row.appendChild(edit ? editableLeaf(value, path, edit) : leaf(value));
    return row;
  }
  const entries = isList ? value.map((v, i) => [String(i), v]) : Object.entries(value);
  const node = document.createElement('details');
  node.className = 'nested-node';
  node.open = depth < 2;
  const summary = document.createElement('summary');
  if (key !== null) { summary.appendChild(el('span', 'nested-key', `${key}: `)); }
  summary.appendChild(el('span', 'nested-count', isList ? `[${entries.length}]` : `{${entries.length}}`));
  summary.appendChild(el('span', 'nested-preview', ` ${formatCompact(value, 80)}`));
  node.appendChild(summary);
  const children = el('div', 'nested-children');
  if (entries.length === 0) { children.appendChild(el('div', 'nested-empty', isList ? 'empty list' : 'no fields')); }
  for (const [k, v] of entries) { children.appendChild(renderNode(k, v, depth + 1, edit, [...path, k])); }
  node.appendChild(children);
  return node;
}

function leaf(value) {
  if (value === null || value === undefined) { return el('span', 'nested-null', 'null'); }
  if (typeof value === 'string') { return el('span', 'nested-string', JSON.stringify(value)); }
  if (typeof value === 'number') { return el('span', 'nested-number', String(value)); }
  if (isExactNumber(value)) { return el('span', 'nested-number', value.rawJSON); }
  if (typeof value === 'boolean') { return el('span', 'nested-boolean', String(value)); }
  return el('span', '', String(value));
}

/**
 * A leaf value as a field. It keeps its JSON type: a number stays a number (or
 * null when emptied), a string a string; true/false/null are chosen. A null
 * value takes what is typed: a number, true/false, or text.
 */
function editableLeaf(value, path, edit) {
  const label = path.join(' › ');
  if (typeof value === 'boolean') {
    const select = document.createElement('select');
    select.className = 'nested-input';
    select.setAttribute('aria-label', label);
    for (const option of ['true', 'false', 'null']) { select.appendChild(el('option', '', option)); }
    select.value = String(value);
    select.addEventListener('change', () => edit.set(path, select.value === 'null' ? null : select.value === 'true', true));
    return select;
  }
  const kind = value === null ? 'null' : isExactNumber(value) ? 'number' : typeof value;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = `nested-input nested-input-${kind}`;
  input.value = value === null ? '' : isExactNumber(value) ? value.rawJSON : String(value);
  input.placeholder = 'null';
  input.spellcheck = false;
  input.setAttribute('aria-label', label);
  input.addEventListener('input', () => {
    const parsed = parseLeaf(input.value, kind);
    input.classList.toggle('invalid', !parsed.ok);
    input.title = parsed.ok ? '' : 'Not a number';
    edit.set(path, parsed.value, parsed.ok);
  });
  return input;
}

/** What a typed leaf value becomes (see editableLeaf). */
export function parseLeaf(text, kind) {
  const trimmed = text.trim();
  if (kind === 'string') { return { ok: true, value: text }; }
  if (trimmed === '') { return { ok: true, value: null }; }
  const number = /^-?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(trimmed) ? Number(trimmed) : NaN;
  // A number JavaScript can't hold is kept as typed (see parseExact)
  if (kind === 'number') { return Number.isFinite(number) ? { ok: true, value: exactNumber(trimmed) } : { ok: false, value: null }; }
  if (Number.isFinite(number)) { return { ok: true, value: exactNumber(trimmed) }; }
  if (trimmed === 'true' || trimmed === 'false') { return { ok: true, value: trimmed === 'true' }; }
  return { ok: true, value: text };
}

/** Edit the values in the tree itself: it still opens and closes; Save sends the whole value. */
function showTreeEditor(body, value, onSave) {
  body.innerHTML = '';
  body.classList.add('nested-editing');
  const draft = parseExact(JSON.stringify(value));
  const invalid = new Set();
  const error = el('div', 'nested-editor-error');
  const save = button('Save', () => {
    if (invalid.size > 0) { return; }
    onSave(JSON.stringify(draft));
    closeInspector();
  });
  const edit = {
    set(path, leafValue, ok) {
      let node = draft;
      for (const key of path.slice(0, -1)) { node = node[key]; }
      node[path[path.length - 1]] = leafValue;
      const id = path.join('\u0000');
      if (ok) { invalid.delete(id); } else { invalid.add(id); }
      save.disabled = invalid.size > 0;
      error.textContent = invalid.size === 0 ? '' : invalid.size === 1 ? '1 value is not a number' : `${invalid.size} values are not numbers`;
    },
  };
  const tree = el('div', 'nested-edit-tree');
  tree.appendChild(renderNode(null, value, 0, edit));
  const bar = el('div', 'nested-editor-bar');
  const buttons = el('div', 'nested-editor-buttons');
  buttons.append(save, button('Cancel', () => showTree(body, value)));
  bar.append(error, buttons);
  body.append(tree, bar);
  body.querySelector('.nested-input')?.focus();
}

function showTree(body, value) {
  body.innerHTML = '';
  body.classList.remove('nested-editing', 'nested-editing-raw');
  body.appendChild(renderNode(null, value, 0));
}

function showEditor(body, value, onSave) {
  body.innerHTML = '';
  // The text takes the whole panel: values like these run to thousands of lines
  body.classList.remove('nested-editing');
  body.classList.add('nested-editing-raw');
  const textarea = document.createElement('textarea');
  textarea.className = 'nested-editor';
  textarea.spellcheck = false;
  textarea.value = JSON.stringify(value, null, 2);
  const error = el('div', 'nested-editor-error');
  const save = button('Save', () => {
    let edited;
    try {
      edited = parseExact(textarea.value);
    } catch (err) {
      error.textContent = `Not valid JSON: ${err.message}`;
      return;
    }
    onSave(JSON.stringify(edited));
    closeInspector();
  });
  const cancel = button('Cancel', () => showTree(body, value));
  const buttons = el('div', 'nested-editor-buttons');
  buttons.append(save, cancel);
  const bar = el('div', 'nested-editor-bar');
  bar.append(error, buttons);
  body.append(textarea, bar);
  textarea.focus();
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) { node.className = className; }
  if (text !== undefined) { node.textContent = text; }
  return node;
}

function button(label, onClick, className = 'btn btn-small', title) {
  const b = el('button', className, label);
  if (title) { b.title = title; }
  b.addEventListener('click', (e) => { e.preventDefault(); onClick(); });
  return b;
}

/**
 * File info: sections of label / value rows (format, schema, metadata).
 * Long values (an Arrow schema in the metadata…) open on demand.
 * @param {{ title: string, sections: { title: string, rows: [string, string][] }[] }} info
 */
export function openInfoPanel(info) {
  closeInspector();
  panel = el('div', 'nested-inspector file-info');
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', `File info: ${info.title}`);

  const head = el('div', 'nested-inspector-head');
  const titles = el('div', 'nested-inspector-titles');
  titles.append(el('div', 'nested-inspector-title', info.title), el('div', 'nested-inspector-type', 'File info'));
  const actions = el('div', 'nested-inspector-actions');
  actions.appendChild(button('×', closeInspector, 'nested-inspector-close', 'Close (Esc)'));
  head.append(titles, actions);

  const body = el('div', 'nested-inspector-body');
  for (const section of info.sections) {
    body.appendChild(el('div', 'file-info-section', section.title));
    const table = el('div', 'file-info-rows');
    for (const [label, value] of section.rows) {
      table.appendChild(el('div', 'file-info-label', label));
      const cell = el('div', 'file-info-value');
      if (value.length > 120) {
        const more = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = `${value.slice(0, 120)}…`;
        const full = el('pre', 'file-info-full', value);
        more.append(summary, full);
        cell.appendChild(more);
      } else {
        cell.textContent = value;
      }
      table.appendChild(cell);
    }
    body.appendChild(table);
  }
  panel.append(head, body);
  document.body.appendChild(panel);

  onKeydown = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeInspector(); }
  };
  document.addEventListener('keydown', onKeydown, true);
}

/**
 * A long text value, whole (the grid shows only its start), with Copy and —
 * when the cell can be edited — Edit (the whole value, never the shortened one).
 */
export function openTextInspector({ title, type, text, onSave }) {
  closeInspector();
  panel = el('div', 'nested-inspector text-inspector');
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', title);

  const head = el('div', 'nested-inspector-head');
  const titles = el('div', 'nested-inspector-titles');
  titles.append(el('div', 'nested-inspector-title', title), el('div', 'nested-inspector-type', `${type} · ${text.length.toLocaleString('en-US')} characters`));
  const actions = el('div', 'nested-inspector-actions');
  actions.appendChild(button('Copy', () => sendMessage({ type: 'copyToClipboard', text })));
  const body = el('div', 'nested-inspector-body');
  const show = () => { body.innerHTML = ''; body.classList.remove('nested-editing-raw'); body.appendChild(el('pre', 'text-inspector-value', text)); };
  if (onSave) {
    actions.appendChild(button('Edit', () => {
      body.innerHTML = '';
      body.classList.add('nested-editing-raw');
      const textarea = document.createElement('textarea');
      textarea.className = 'nested-editor';
      textarea.value = text;
      const buttons = el('div', 'nested-editor-buttons');
      buttons.append(
        button('Save', () => { onSave(textarea.value); closeInspector(); }),
        button('Cancel', show),
      );
      const bar = el('div', 'nested-editor-bar');
      bar.appendChild(buttons);
      body.append(textarea, bar);
      textarea.focus();
    }));
  }
  actions.appendChild(button('×', closeInspector, 'nested-inspector-close', 'Close (Esc)'));
  head.append(titles, actions);
  show();
  panel.append(head, body);
  document.body.appendChild(panel);

  onKeydown = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeInspector(); }
  };
  document.addEventListener('keydown', onKeydown, true);
}
