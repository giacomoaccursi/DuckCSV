/**
 * A file path as a SQL string literal's content: forward slashes (DuckDB reads
 * "\" in a Windows path as an escape) and doubled single quotes.
 */
export function sqlPath(path: string): string {
  return path.replace(/\\/g, '/').replace(/'/g, "''");
}
