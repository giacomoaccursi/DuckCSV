/**
 * Short form of a type: the structure, not every field. STRUCT(name VARCHAR,
 * address STRUCT(…)) → STRUCT; STRUCT(…)[] → STRUCT[]; MAP(VARCHAR, INTEGER)
 * → MAP; other types unchanged. The same as the grid header's
 * (media/src/ui/nested-format.js shortType; test/shared/profile-html.test.ts
 * keeps them equal).
 */
export function shortType(type: string): string {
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
