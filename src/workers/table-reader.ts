/**
 * Worker thread reading files DuckDB doesn't (see readers/tableFile): one
 * request, given as workerData, then it ends. Apart, since reading a large
 * table takes seconds without a pause.
 */

import { parentPort, workerData } from 'worker_threads';
import { listSqliteTables, readSqliteTable } from '../readers/sqliteReader';
import { listSheets, readSheet } from '../readers/xlsxReader';
import { ListedTable, WrittenTable } from '../readers/tableFile';

export type TableFileKind = 'sqlite' | 'excel';

export type ReadRequest =
  | { action: 'list'; kind: TableFileKind; path: string }
  | { action: 'read'; kind: TableFileKind; path: string; table: string; out: string };

const READERS: Record<TableFileKind, {
  list(path: string): ListedTable[];
  read(path: string, table: string, out: string): WrittenTable;
}> = {
  sqlite: { list: listSqliteTables, read: readSqliteTable },
  excel: { list: listSheets, read: readSheet },
};

const request = workerData as ReadRequest;
try {
  const reader = READERS[request.kind];
  parentPort?.postMessage({ result: request.action === 'list' ? reader.list(request.path) : reader.read(request.path, request.table, request.out) });
} catch (error: unknown) {
  parentPort?.postMessage({ error: error instanceof Error ? error.message : String(error) });
}
