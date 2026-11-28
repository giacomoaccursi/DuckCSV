/**
 * IQueryEngine — interface for executing SQL queries.
 * Allows TableManager to be tested with a mock implementation.
 */

import { QueryResponse } from './DuckDbEngine';

/** Why the engine lost its in-memory database. */
export type EngineRestartReason = 'cancelled' | 'crashed';

export interface IQueryEngine {
  query(sql: string): Promise<QueryResponse>;
  cancel(): void;
  /** Forget cached contents of a file so the next read sees it fresh (optional for mocks). */
  dropFile?(path: string): Promise<void>;
  /** Compact the tables in memory when large and safe (see DuckDbEngine.compact). */
  compact?(minBytes: number): Promise<{ before: number; after?: number }>;
  /** Number of statements written in a query text (optional for mocks). */
  countStatements?(sql: string): Promise<number>;
  /** Whether an extension is served from the bundled files (never downloaded). */
  hasBundledExtension?(name: string): Promise<boolean>;
  /** Subscribe to worker restarts, after which every table is gone (optional for mocks). */
  onDidRestart?(listener: (reason: EngineRestartReason) => void): { dispose(): void };
}
