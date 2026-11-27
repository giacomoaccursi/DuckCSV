/**
 * A query typed by the user runs as `CREATE … AS <query>`: DuckDB would run
 * every statement of the text, so "SELECT 1; DROP TABLE people" would drop
 * the table. Texts with several statements are refused before running.
 */

import { IQueryEngine } from '../services/IQueryEngine';

export const MULTIPLE_STATEMENTS_MESSAGE =
  'Run one statement at a time: the query contains several statements separated by ";".';

/** The error to show, or undefined when the text is a single statement. */
export async function multipleStatementsError(engine: IQueryEngine, sql: string): Promise<string | undefined> {
  if (!engine.countStatements) { return undefined; }
  return (await engine.countStatements(sql)) > 1 ? MULTIPLE_STATEMENTS_MESSAGE : undefined;
}
