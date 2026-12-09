/**
 * How many statements a query text holds, read like DuckDB's lexer reads it:
 * a ";" inside a string ('…', E'…', $tag$…$tag$), a quoted name ("…") or a
 * comment (-- …, nested /* … *\/) doesn't separate statements, and neither
 * does one at the end. Not the statements DuckDB runs: PIVOT is one written
 * statement (DuckDB's own parser counts two).
 *
 * The native engine has no tokenizer to ask (DuckDB-WASM's is used there).
 */
export function countSqlStatements(sql: string): number {
  return scan(sql).count;
}

/**
 * A query text without what follows its last token: comments, ";" and spaces.
 * It can then be put inside parentheses: "SELECT * FROM t -- old filter"
 * became "(SELECT * FROM t -- old filter)", whose ")" is part of the comment.
 */
export function statementText(sql: string): string {
  return sql.slice(0, scan(sql).end);
}

/** The statements written in `sql`, and where its last token ends. */
function scan(sql: string): { count: number; end: number } {
  let count = 0;
  let inStatement = false;
  let end = 0;
  const isWord = (ch: string | undefined) => ch !== undefined && /[A-Za-z0-9_$\u0080-￿]/.test(ch);
  const startStatement = () => { if (!inStatement) { count++; inStatement = true; } };

  for (let i = 0; i < sql.length;) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (ch === '-' && next === '-') {
      const lineEnd = sql.indexOf('\n', i + 2);
      i = lineEnd < 0 ? sql.length : lineEnd + 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') { depth++; i += 2; } else if (sql[i] === '*' && sql[i + 1] === '/') { depth--; i += 2; } else { i++; }
      }
      continue;
    }
    if (ch === ';') {
      inStatement = false;
      i++;
      continue;
    }
    if (/\s/.test(ch)) { i++; continue; }

    startStatement();

    if (ch === "'") {
      // E'…' strings take backslash escapes
      const escapes = (sql[i - 1] === 'E' || sql[i - 1] === 'e') && !isWord(sql[i - 2]);
      i++;
      while (i < sql.length) {
        if (escapes && sql[i] === '\\') { i += 2; continue; }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      end = i;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < sql.length) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      end = i;
      continue;
    }
    if (ch === '$' && !isWord(sql[i - 1])) {
      // $tag$…$tag$ (not $1, a parameter)
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (tag) {
        const close = sql.indexOf(tag[0], i + tag[0].length);
        i = close < 0 ? sql.length : close + tag[0].length;
        end = i;
        continue;
      }
    }
    i++;
    end = i;
  }
  return { count, end };
}
