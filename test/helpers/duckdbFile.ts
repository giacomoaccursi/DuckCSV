/** Make a DuckDB database file with `statements` (always by native DuckDB, whichever engine is tested). */
export async function makeDuckDbFile(path: string, statements: string[]): Promise<void> {
  const { DuckDBInstance } = await import('@duckdb/node-api');
  const instance = await DuckDBInstance.create(path);
  const connection = await instance.connect();
  try {
    for (const sql of statements) { await connection.run(sql); }
    await connection.run('CHECKPOINT');
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}
