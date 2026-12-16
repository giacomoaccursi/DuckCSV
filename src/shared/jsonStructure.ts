/**
 * The structures DuckDB describes JSON values with (json_structure,
 * json_group_structure): {"name": "VARCHAR", "tags": ["VARCHAR"]}. A CSV
 * column holding JSON is read with one (from_json): a key always null in it
 * is given JSON (DuckDB's NULL type breaks queries), and a value with keys
 * the column hasn't got makes the structure wider (merged).
 */

type Structure = string | Structure[] | { [key: string]: Structure };

const NUMBERS = ['UBIGINT', 'BIGINT', 'DOUBLE'];

/** A structure with no NULL type left: JSON in its place. */
export function safeStructure(text: string): string {
  const safe = (s: Structure): Structure => {
    if (typeof s === 'string') { return s === 'NULL' ? 'JSON' : s; }
    if (Array.isArray(s)) { return [safe(s[0] ?? 'JSON')]; }
    return Object.fromEntries(Object.entries(s).map(([k, v]) => [k, safe(v)]));
  };
  return JSON.stringify(safe(JSON.parse(text) as Structure));
}

/** Two structures as one: keys of both; types that differ as the wider (numbers) or JSON. */
export function mergeStructures(a: string, b: string): string {
  const merge = (x: Structure | undefined, y: Structure | undefined): Structure => {
    if (x === undefined || x === 'NULL') { return y ?? 'JSON'; }
    if (y === undefined || y === 'NULL') { return x; }
    if (typeof x === 'string' && typeof y === 'string') {
      if (x === y) { return x; }
      if (NUMBERS.includes(x) && NUMBERS.includes(y)) { return x === 'DOUBLE' || y === 'DOUBLE' ? 'DOUBLE' : 'BIGINT'; }
      return 'JSON';
    }
    if (Array.isArray(x) && Array.isArray(y)) { return [merge(x[0], y[0])]; }
    if (typeof x === 'object' && typeof y === 'object' && !Array.isArray(x) && !Array.isArray(y)) {
      const out: { [key: string]: Structure } = { ...x };
      for (const [key, value] of Object.entries(y)) { out[key] = merge(x[key], value); }
      return out;
    }
    return 'JSON';
  };
  return safeStructure(JSON.stringify(merge(JSON.parse(a) as Structure, JSON.parse(b) as Structure)));
}
