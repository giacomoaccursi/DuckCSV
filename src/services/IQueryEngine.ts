/**
 * IQueryEngine — interface for executing SQL queries.
 * Allows TableManager to be tested with a mock implementation.
 */

import { QueryResponse } from './DuckDbEngine';
import type { CompactOptions, CompactResult, EngineKind } from './DuckDbEngine';

/** Why the engine lost its in-memory database. */
export type EngineRestartReason = 'cancelled' | 'crashed';

export interface IQueryEngine {
  /** The worker script reading the files DuckDB doesn't (see services/tableFileSource). */
  readonly readerPath?: string;
  query(sql: string): Promise<QueryResponse>;
  cancel(): void;
  /** Forget cached contents of a file so the next read sees it fresh (optional for mocks). */
  dropFile?(path: string): Promise<void>;
  /** Compact the tables in memory when large and harmless (see DuckDbEngine.compact). */
  compact?(minBytes: number, options?: CompactOptions): Promise<CompactResult>;
  /** Number of statements written in a query text (optional for mocks). */
  countStatements?(sql: string): Promise<number>;
  /** Which DuckDB runs the queries (optional for mocks: taken as DuckDB-WASM). */
  engineKind?(): Promise<EngineKind>;
  /** Whether an extension is served from the bundled files (never downloaded). */
  hasBundledExtension?(name: string): Promise<boolean>;
  /** Subscribe to worker restarts, after which every table is gone (optional for mocks). */
  onDidRestart?(listener: (reason: EngineRestartReason) => void): { dispose(): void };
}
