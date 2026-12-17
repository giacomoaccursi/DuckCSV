/**
 * A value as it is typed in the tree and the grid: its JSON, a string with
 * its quotes. What is typed is its JSON when it is JSON (42 a number, true,
 * null, [1, 2]; "42" a string), else the text typed, as a string.
 */

/** A value's text to edit: a string in quotes, another value as JSON. */
export function editorText(node) {
  return node.kind === 'string' ? JSON.stringify(node.value) : node.value ?? 'null';
}

/**
 * The JSON of what is typed: itself when it is JSON; a text with one quote,
 * at one end of it (368453" or "368453: a string begun or ended), that
 * string; else the text as a string.
 */
export function typedJson(text) {
  try {
    JSON.parse(text);
    return text.trim();
  } catch { /* not JSON */ }
  const trimmed = text.trim();
  if (trimmed.length > 1 && trimmed.split('"').length === 2 && (trimmed.startsWith('"') || trimmed.endsWith('"'))) {
    return JSON.stringify(trimmed.startsWith('"') ? trimmed.slice(1) : trimmed.slice(0, -1));
  }
  return JSON.stringify(text);
}

/** Where to put the caret at first: in a string, its text (between its quotes); else all of it. */
export function selectForEditing(input) {
  const text = input.value;
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    input.setSelectionRange(1, text.length - 1);
  } else {
    input.select();
  }
}

/**
 * The node of the value `json` (JSON text) under `key`, as the extension
 * would send it: shown at once, before the file is read again.
 */
export function nodeOfJson(key, json) {
  const value = JSON.parse(json);
  if (value === null) { return { key, kind: 'null', value: 'null' }; }
  if (Array.isArray(value)) {
    const node = { key, kind: 'array', count: value.length };
    if (value.length > 0) { node.itemKind = kindOf(value[0]); }
    return node;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value);
    return { key, kind: 'object', count: keys.length, keys: keys.slice(0, 3) };
  }
  if (typeof value === 'string') { return { key, kind: 'string', value }; }
  // A number as written (12.50 stays 12.50)
  return { key, kind: typeof value, value: typeof value === 'number' ? json.trim() : String(value) };
}

function kindOf(value) {
  return value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value === 'object' ? 'object' : typeof value;
}
