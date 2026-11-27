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
  try { return { value: JSON.parse(json) }; } catch { return undefined; }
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
