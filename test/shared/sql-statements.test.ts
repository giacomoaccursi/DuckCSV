/**
 * Counting the statements of a query text without DuckDB-WASM's tokenizer
 * (the native engine has none): "SELECT 1; DROP TABLE t" must be refused,
 * a ";" that doesn't separate statements must not be.
 *
 * The same texts are counted by DuckDB-WASM's tokenizer in
 * test/integration/query-safety.integration.test.ts (through the engine).
 */

import { describe, it, expect } from 'vitest';
import { countSqlStatements, statementText } from '../../src/shared/sqlStatements';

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

describe('A statement without what follows it (to put it in parentheses)', () => {
  it.each([
    ['SELECT 1', 'SELECT 1'],
    ['SELECT 1;', 'SELECT 1'],
    ['SELECT 1 ;; \n ', 'SELECT 1'],
    ['SELECT * FROM t -- old filter', 'SELECT * FROM t'],
    ['SELECT * FROM t\n-- WHERE x > 1\n', 'SELECT * FROM t'],
    ['SELECT * FROM t; -- done', 'SELECT * FROM t'],
    ['SELECT * FROM t /* a ; note */', 'SELECT * FROM t'],
    ['-- the names\nSELECT name FROM t', '-- the names\nSELECT name FROM t'],
    ["SELECT '--' AS x", "SELECT '--' AS x"],
    ["SELECT 'a;' -- b", "SELECT 'a;'"],
    ['SELECT 1 AS "x -- y"', 'SELECT 1 AS "x -- y"'],
    ['SELECT $$ -- $$', 'SELECT $$ -- $$'],
    ['SELECT a -- x\nFROM t -- y', 'SELECT a -- x\nFROM t'],
    ['-- nothing', ''],
  ])('%j → %j', (sql, expected) => {
    expect(statementText(sql)).toBe(expected);
  });
});
