/**
 * Counting the statements of a query text without DuckDB-WASM's tokenizer
 * (the native engine has none): "SELECT 1; DROP TABLE t" must be refused,
 * a ";" that doesn't separate statements must not be.
 *
 * The same texts are counted by DuckDB-WASM's tokenizer in
 * test/integration/query-safety.integration.test.ts (through the engine).
 */

import { describe, it, expect } from 'vitest';
import { countSqlStatements } from '../../src/shared/sqlStatements';

describe('Statements in a query text', () => {
  it.each([
    ['SELECT 1', 1],
    ['', 0],
    ['   ', 0],
    [';', 0],
    ['-- nothing', 0],
    ['SELECT 1;', 1],
    ['SELECT 1; -- done', 1],
    ['SELECT 1;\n\n  ;  ', 1],
    ['SELECT 1; DROP TABLE t', 2],
    ['SELECT * FROM t;UPDATE t SET name = \'X\'', 2],
    ['SELECT 1); DROP TABLE t; (SELECT 1', 3],
    ['SELECT 1; SELECT 2', 2],
    ["SELECT name || ';' AS x FROM t", 1],
    ["SELECT 'it''s; fine'", 1],
    ["SELECT E'a\\'; b'", 1],
    ["SELECT e'\\\\'; SELECT 2", 2],
    ['SELECT name AS "a;b" FROM t', 1],
    ['SELECT name AS "a"";b" FROM t', 1],
    ['SELECT 1 -- ; DROP TABLE t\nFROM t', 1],
    ['SELECT 1 /* ; DROP */ FROM t', 1],
    ['SELECT 1 /* outer /* inner ; */ still ; */ FROM t', 1],
    ['SELECT $$a;b$$', 1],
    ['SELECT $tag$ a $$ ; b $tag$', 1],
    ['SELECT $1; SELECT 2', 2],
    ['SELECT a$b; SELECT 2', 2],
    ['PIVOT t ON name USING count(*)', 1],
    ["SELECT 'unterminated; DROP TABLE t", 1],
    ['SELEC 1; DROP TABLE x', 2],
  ])('%j: %d', (sql, expected) => {
    expect(countSqlStatements(sql)).toBe(expected);
  });
});
