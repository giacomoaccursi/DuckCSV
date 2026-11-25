/**
 * parseAstJson: JSON round trip of DuckDB's serialized AST must keep 64-bit
 * integers exact (JSON.parse would round them) and never touch string contents.
 */

import { describe, it, expect } from 'vitest';
import { parseAstJson } from '../../src/services/QueryEditability';

describe('parseAstJson', () => {
  it('keeps integers that do not fit a JS number exactly', () => {
    const json = '{"query_location":18446744073709551615,"n":-9223372036854775808,"small":42}';
    const { ast, stringify } = parseAstJson(json);
    expect(ast.small).toBe(42);
    expect(stringify(ast)).toBe(json);
  });

  it('does not touch numbers inside strings', () => {
    const json = '{"value":"x:18446744073709551615,","other":"9007199254740993"}';
    const { ast, stringify } = parseAstJson(json);
    expect(ast.value).toBe('x:18446744073709551615,');
    expect(ast.other).toBe('9007199254740993');
    expect(stringify(ast)).toBe(json);
  });

  it('handles escaped quotes and backslashes in strings', () => {
    const json = '{"s":"a \\"quoted\\" 18446744073709551615 \\\\","q":18446744073709551615}';
    const { ast, stringify } = parseAstJson(json);
    expect(ast.s).toBe('a "quoted" 18446744073709551615 \\');
    expect(stringify(ast)).toBe(json);
  });

  it('keeps decimals, exponents, booleans and null', () => {
    const json = '{"a":1.5,"b":-2e+30,"c":true,"d":false,"e":null,"f":[1,18446744073709551615]}';
    const { ast, stringify } = parseAstJson(json);
    expect(ast.a).toBe(1.5);
    expect(stringify(ast)).toBe(json);
  });

  it('survives modifications of the parsed document', () => {
    const { ast, stringify } = parseAstJson('{"list":[{"query_location":18446744073709551615}]}');
    ast.list.push({ added: 1 });
    expect(stringify(ast)).toBe('{"list":[{"query_location":18446744073709551615},{"added":1}]}');
  });

  it('a user string that looks like a marker stays a string', () => {
    const { ast, stringify } = parseAstJson('{"s":"__duckcsv_int_abc_5","q":18446744073709551615}');
    expect(stringify(ast)).toBe('{"s":"__duckcsv_int_abc_5","q":18446744073709551615}');
  });
});
