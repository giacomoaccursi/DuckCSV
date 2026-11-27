/**
 * Inspector for nested values (lists, structs, maps): the whole value of a
 * cell as a tree that can be opened and closed, copied as JSON and, when the
 * column can be edited, edited as JSON.
 */

import { sendMessage } from '../core/messaging.js';
import { formatCompact } from './nested-format.js';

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

  const head = el('div', 'nested-inspector-head');
  const titles = el('div', 'nested-inspector-titles');
  titles.append(el('div', 'nested-inspector-title', title), el('div', 'nested-inspector-type', type));
  head.appendChild(titles);

  const actions = el('div', 'nested-inspector-actions');
  const copy = button('Copy JSON', () => sendMessage({ type: 'copyToClipboard', text: JSON.stringify(value, null, 2) }));
  actions.appendChild(copy);
  if (onSave) { actions.appendChild(button('Edit as JSON', () => showEditor(body, value, onSave))); }
  actions.appendChild(button('×', closeInspector, 'nested-inspector-close', 'Close (Esc)'));
  head.appendChild(actions);

  const body = el('div', 'nested-inspector-body');
  body.appendChild(renderNode(null, value, 0));
  panel.append(head, body);
  document.body.appendChild(panel);

  onKeydown = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeInspector(); }
  };
  document.addEventListener('keydown', onKeydown, true);
}

/** A tree node: objects and lists open/close (the first two levels start open). */
export function renderNode(key, value, depth) {
  const isList = Array.isArray(value);
  const isObject = value !== null && typeof value === 'object' && !isList;
  if (!isList && !isObject) {
    const row = el('div', 'nested-leaf');
    if (key !== null) { row.appendChild(el('span', 'nested-key', `${key}: `)); }
    row.appendChild(leaf(value));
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
  for (const [k, v] of entries) { children.appendChild(renderNode(k, v, depth + 1)); }
  node.appendChild(children);
  return node;
}

function leaf(value) {
  if (value === null || value === undefined) { return el('span', 'nested-null', 'null'); }
  if (typeof value === 'string') { return el('span', 'nested-string', JSON.stringify(value)); }
  if (typeof value === 'number') { return el('span', 'nested-number', String(value)); }
  if (typeof value === 'boolean') { return el('span', 'nested-boolean', String(value)); }
  return el('span', '', String(value));
}

function showEditor(body, value, onSave) {
  body.innerHTML = '';
  const textarea = document.createElement('textarea');
  textarea.className = 'nested-editor';
  textarea.spellcheck = false;
  textarea.value = JSON.stringify(value, null, 2);
  const error = el('div', 'nested-editor-error');
  const save = button('Save', () => {
    try {
      JSON.parse(textarea.value);
    } catch (err) {
      error.textContent = `Not valid JSON: ${err.message}`;
      return;
    }
    onSave(JSON.stringify(JSON.parse(textarea.value)));
    closeInspector();
  });
  const cancel = button('Cancel', () => { body.innerHTML = ''; body.appendChild(renderNode(null, value, 0)); });
  const buttons = el('div', 'nested-editor-buttons');
  buttons.append(save, cancel);
  body.append(textarea, error, buttons);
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
  const show = () => { body.innerHTML = ''; body.appendChild(el('pre', 'text-inspector-value', text)); };
  if (onSave) {
    actions.appendChild(button('Edit', () => {
      body.innerHTML = '';
      const textarea = document.createElement('textarea');
      textarea.className = 'nested-editor';
      textarea.value = text;
      const buttons = el('div', 'nested-editor-buttons');
      buttons.append(
        button('Save', () => { onSave(textarea.value); closeInspector(); }),
        button('Cancel', show),
      );
      body.append(textarea, buttons);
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
