/**
 * Nested values (lists, structs, maps) for display, from their JSON.
 *
 * DuckDB's own text ({'name': Ann, 'zip': 00100}) leaves strings without
 * quotes and can't tell NULL from 'NULL': the cell shows a compact form of
 * the JSON instead — {name: "Ann", zip: "00100"} — and the inspector the
 * whole value as a tree.
 */

/** Longest text of a cell preview (the cell cuts it with "…" anyway). */
const MAX_PREVIEW = 300;

const IDENTIFIER = /^[\p{L}_][\p{L}\p{N}_]*$/u;

/** A value's compact one-line form: strings quoted, keys bare when they can be. */
export function formatCompact(value, budget = MAX_PREVIEW) {
  let out = '';
  const write = (s) => { out += s; return out.length < budget; };
  const visit = (v) => {
    if (v === null || v === undefined) { return write('null'); }
    if (Array.isArray(v)) {
      if (!write('[')) { return false; }
      for (let i = 0; i < v.length; i++) {
        if (i > 0 && !write(', ')) { return false; }
        if (!visit(v[i])) { return false; }
      }
      return write(']');
    }
    if (isExactNumber(v)) { return write(v.rawJSON); }
    if (typeof v === 'object') {
      const keys = Object.keys(v);
      if (!write('{')) { return false; }
      for (let i = 0; i < keys.length; i++) {
        if (i > 0 && !write(', ')) { return false; }
        const key = IDENTIFIER.test(keys[i]) ? keys[i] : JSON.stringify(keys[i]);
        if (!write(`${key}: `)) { return false; }
        if (!visit(v[keys[i]])) { return false; }
      }
      return write('}');
    }
    return write(typeof v === 'string' ? JSON.stringify(v) : String(v));
  };
  return visit(value) ? out : out.slice(0, budget) + '…';
}

/** Parse the JSON of a cell; undefined when there is none (or it isn't valid). */
export function parseNested(json) {
  if (json === undefined || json === null || json === '') { return undefined; }
  try { return { value: parseExact(json) }; } catch { return undefined; }
}

/**
 * JSON.parse keeping exactly the numbers JavaScript can't hold (a BIGINT id
 * of 19 digits, a DECIMAL(38,9)): as their text (JSON.rawJSON), which
 * JSON.stringify writes back as is. JSON.parse alone rounded them
 * (1234567890123456789 → 1234567890123456800): shown, copied and written
 * back by an edit of the value rounded.
 */
export function parseExact(json) {
  if (typeof JSON.rawJSON !== 'function') { return JSON.parse(json); }
  return JSON.parse(json, (_key, value, context) =>
    typeof value === 'number' && context?.source !== undefined && !sameNumber(context.source, value)
      ? JSON.rawJSON(context.source)
      : value);
}

/** A number kept as its text (see parseExact). */
export function isExactNumber(value) {
  return typeof JSON.isRawJSON === 'function' && JSON.isRawJSON(value);
}

/** A number typed: kept as typed when JavaScript can't hold it (see parseExact). */
export function exactNumber(text) {
  const number = Number(text);
  return typeof JSON.rawJSON === 'function' && JSON_NUMBER.test(text) && !sameNumber(text, number) ? JSON.rawJSON(text) : number;
}

const JSON_NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;

/** Is `number` the number written `text`? (3.0 is 3; 1234567890123456789 is not 1234567890123456800) */
function sameNumber(text, number) {
  return canonicalNumber(text) === canonicalNumber(String(number));
}

/** A number's significant digits and where its point goes: 3.0 → 3e1, 0.10 → 1e0, -1.5e3 → -15e4. */
function canonicalNumber(text) {
  const m = /^(-?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!m) { return text; }
  const [, sign, int, frac = '', exp = '0'] = m;
  const all = int + frac;
  const significant = all.replace(/^0+/, '');
  const digits = significant.replace(/0+$/, '');
  if (!digits) { return '0'; }
  return `${sign}${digits}e${int.length - (all.length - significant.length) + Number(exp)}`;
}

/**
 * Short form of a type for the column header: the structure, not every
 * field. STRUCT(name VARCHAR, address STRUCT(…)) → STRUCT; STRUCT(…)[] →
 * STRUCT[]; MAP(VARCHAR, INTEGER) → MAP; other types unchanged.
 */
export function shortType(type) {
  if (!type) { return ''; }
  const m = /^(STRUCT|MAP|UNION)\(/.exec(type);
  if (!m) { return type; }
  // Skip the parenthesized part (with nested parentheses), keep what follows ([] / [3])
  let depth = 0;
  let i = m[1].length;
  for (; i < type.length; i++) {
    if (type[i] === '(') { depth++; }
    if (type[i] === ')' && --depth === 0) { break; }
  }
  return m[1] + type.slice(i + 1);
}

/** Whether a type is nested (lists, arrays, structs, maps, unions). */
export function isNestedType(type) {
  return !!type && (/\[\d*\]$/.test(type) || /^(STRUCT|MAP|UNION)\(/.test(type));
}

/**
 * A DuckDB type as a tree, for the inspector's Schema tab:
 *   { name, type: 'STRUCT[]', fields: [...] } — fields of a struct (also
 *   through lists of structs), key/value of a map, members of a union;
 *   no fields for anything else. Unparseable input gives the text as is.
 * @param {string} text - e.g. 'STRUCT("level" INTEGER, tags VARCHAR[])[]'
 * @returns {{ type: string, fields?: { name: string, type: string, fields?: any[] }[] }}
 */
export function parseType(text) {
  let pos = 0;
  const peek = () => text[pos];
  const skipSpaces = () => { while (text[pos] === ' ') { pos++; } };

  function name() {
    skipSpaces();
    if (peek() === '"') {
      let out = '';
      pos++;
      while (pos < text.length) {
        if (text[pos] === '"' && text[pos + 1] === '"') { out += '"'; pos += 2; continue; }
        if (text[pos] === '"') { pos++; break; }
        out += text[pos++];
      }
      return out;
    }
    const start = pos;
    while (pos < text.length && text[pos] !== ' ') { pos++; }
    return text.slice(start, pos);
  }

  function members() {
    const fields = [];
    pos++; // (
    while (pos < text.length && peek() !== ')') {
      const field = name();
      fields.push({ name: field, ...type() });
      skipSpaces();
      if (peek() === ',') { pos++; }
    }
    pos++; // )
    return fields;
  }

  function type() {
    skipSpaces();
    const start = pos;
    while (pos < text.length && !'(,)['.includes(peek())) { pos++; }
    const base = text.slice(start, pos).trim();
    let node;
    if (peek() === '(' && (base === 'STRUCT' || base === 'UNION')) {
      node = { type: base, fields: members() };
    } else if (peek() === '(' && base === 'MAP') {
      pos++;
      const key = type();
      skipSpaces();
      if (peek() === ',') { pos++; }
      const value = type();
      skipSpaces();
      pos++; // )
      node = { type: 'MAP', fields: [{ name: 'key', ...key }, { name: 'value', ...value }] };
    } else if (peek() === '(') {
      const argsStart = pos;
      let depth = 0;
      for (; pos < text.length; pos++) {
        if (text[pos] === '(') { depth++; }
        if (text[pos] === ')' && --depth === 0) { pos++; break; }
      }
      node = { type: base + text.slice(argsStart, pos) };
    } else {
      node = { type: base };
    }
    while (peek() === '[') {
      const end = text.indexOf(']', pos);
      if (end < 0) { break; }
      node = { ...node, type: node.type + text.slice(pos, end + 1) };
      pos = end + 1;
    }
    return node;
  }

  try {
    const tree = type();
    return pos >= text.trim().length ? tree : { type: text };
  } catch {
    return { type: text };
  }
}
