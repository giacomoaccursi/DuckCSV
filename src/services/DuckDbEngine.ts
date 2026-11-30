/**
 * DuckDB Engine — proxy to a worker thread running DuckDB WASM.
 *
 * All queries are executed in a separate thread so the extension host
 * stays responsive. Supports cancellation by terminating the worker.
 *
 * A single engine is shared by every panel. When the worker goes away
 * (cancel() or an unexpected crash) every in-memory table is lost, so the
 * engine notifies onDidRestart listeners and panels reload their data.
 */

import * as vscode from 'vscode';
import { Worker } from 'worker_threads';
import { join } from 'path';
import { IQueryEngine, EngineRestartReason } from './IQueryEngine';
import { describeSql, log, SLOW_QUERY_MS } from '../shared/log';

export interface QueryResponse {
  columns: string[];
  columnTypes: string[];
  rows: string[][];
  numRows: number;
  error?: string;
}

export interface DuckDbEngineOptions {
  /** Path of the bundled worker script (default: dist/duckdb-worker.js next to this file). */
  workerPath?: string;
  /** Directory containing the DuckDB WASM bundles (default: same directory as this file). */
  wasmDir?: string;
  /** Bundled DuckDB extensions (default: dist/extensions next to this file). */
  extensionsDir?: string;
  /**
   * Private directory for DuckDB's extension cache (e.g. the extension's global
   * storage). When set, bundled extensions are used and nothing is downloaded
   * or written to ~/.duckdb for them. When unset, DuckDB's default applies.
   */
  cacheDir?: string;
  /** Override the extension repository (tests). */
  extensionRepository?: string;
}

export interface CompactOptions {
  /** Bytes each table took when loaded (uncompressed), by name */
  tableBytes?: Record<string, number>;
  /** Don't compact if an insert into a table would then decompress more than this */
  maxRegroupBytes?: number;
}

export interface CompactResult {
  before: number;
  /** Memory after compacting; undefined when not compacted */
  after?: number;
  /** Why it was not compacted */
  reason?: string;
}

export const QUERY_CANCELLED_MESSAGE = 'Query cancelled';
export const WORKER_CRASHED_MESSAGE = 'DuckDB worker stopped unexpectedly';

type Pending = { resolve: (r: any) => void; reject: (e: Error) => void };

export class DuckDbEngine implements vscode.Disposable, IQueryEngine {
  private readonly workerPath: string;
  private readonly wasmDir: string;
  private readonly extensionsDir: string;
  private readonly cacheDir?: string;
  private readonly extensionRepository?: string;
  private worker: Worker | null = null;
  private initPromise: Promise<void> | null = null;
  private rejectInit: ((e: Error) => void) | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private parquetPending = new Map<number, Pending>();
  private restartListeners = new Set<(reason: EngineRestartReason) => void>();
  private bundledExtensions = new Set<string>();
  private disposed = false;

  constructor(options: DuckDbEngineOptions = {}) {
    this.workerPath = options.workerPath ?? join(__dirname, 'duckdb-worker.js');
    this.wasmDir = options.wasmDir ?? __dirname;
    this.extensionsDir = options.extensionsDir ?? join(__dirname, 'extensions');
    this.cacheDir = options.cacheDir;
    this.extensionRepository = options.extensionRepository;
  }

  dispose(): void {
    this.disposed = true;
    this.restartListeners.clear();
    this.terminate(new Error(QUERY_CANCELLED_MESSAGE));
  }

  /**
   * Execute a SQL query. Returns when the query completes.
   * Throws if the worker is not ready or the query fails.
   */
  async query(sql: string): Promise<QueryResponse> {
    const started = Date.now();
    try {
      return await this.send(this.pending, id => ({ type: 'query', id, sql }));
    } finally {
      // (includes the wait behind other panels' queries: one runs at a time)
      const ms = Date.now() - started;
      if (ms >= SLOW_QUERY_MS) { log(`query ${ms} ms: ${describeSql(sql)}`); }
    }
  }

  /**
   * Forget DuckDB's cached contents for a file so the next read sees the
   * current file on disk. Cheap, and does not affect any other table.
   */
  async dropFile(path: string): Promise<void> {
    await this.send(this.pending, id => ({ type: 'dropFile', id, path }));
  }

  /**
   * Compact the tables in memory if DuckDB holds `minBytes` or more and it
   * does no harm (see the worker). Memory in bytes before, and after
   * (undefined when nothing was done, with the reason).
   */
  async compact(minBytes: number, options: CompactOptions = {}): Promise<CompactResult> {
    const result = await this.send<QueryResponse>(this.pending, id => ({
      type: 'compact', id, minBytes,
      tableBytes: options.tableBytes ?? {},
      maxRegroupBytes: options.maxRegroupBytes ?? Number.MAX_VALUE,
    }));
    const [before, after, reason] = result.rows[0] ?? ['0', '', ''];
    return { before: Number(before), after: after === '' ? undefined : Number(after), reason: reason || undefined };
  }

  /**
   * Number of statements written in `sql` (";" in strings, quoted names and
   * comments, or at the end, doesn't count).
   */
  async countStatements(sql: string): Promise<number> {
    const result = await this.send<QueryResponse>(this.pending, id => ({ type: 'countStatements', id, sql }));
    return Number(result.rows[0][0]);
  }

  /**
   * Whether `name` (e.g. "json") is served from the bundled extensions, i.e.
   * using it can never trigger a download (which hangs when offline).
   */
  async hasBundledExtension(name: string): Promise<boolean> {
    await this.ensureReady();
    return this.bundledExtensions.has(name);
  }

  /**
   * Cancel all pending queries by terminating the worker.
   * A new worker will be created on the next query. Every in-memory table is
   * lost, so restart listeners are notified (only if a worker was running).
   */
  cancel(): void {
    const hadWorker = this.worker !== null;
    this.terminate(new Error(QUERY_CANCELLED_MESSAGE));
    if (hadWorker) { this.notifyRestart('cancelled'); }
  }

  /**
   * Subscribe to worker restarts (cancel() or crash). After a restart every
   * table created on this engine is gone and must be reloaded.
   */
  onDidRestart(listener: (reason: EngineRestartReason) => void): vscode.Disposable {
    this.restartListeners.add(listener);
    return { dispose: () => { this.restartListeners.delete(listener); } };
  }

  /**
   * The rows of `query` as a Parquet file (its bytes). `pieces`: queries whose
   * rows, one after the other, are the rows instead (see TableExporter.inPositionOrder).
   */
  async exportParquet(
    query: string,
    options: { compression?: string; rowGroupSize?: number; keyValue?: [string, string][]; pieces?: string[] } = {}
  ): Promise<Uint8Array> {
    return this.send(this.parquetPending, id => ({
      type: 'exportParquet', id, query, compression: options.compression ?? 'ZSTD',
      rowGroupSize: options.rowGroupSize, keyValue: options.keyValue, pieces: options.pieces,
    }));
  }

  // ─── Internal ──────────────────────────────────────────────────────────────

  private async send<T>(map: Map<number, Pending>, build: (id: number) => object): Promise<T> {
    const ready = this.ensureReady();
    await ready;

    return new Promise<T>((resolve, reject) => {
      // The worker may have been terminated (and even replaced by a new one,
      // still initializing) while we were waiting for it: the request belongs
      // to the worker that was ready, so it is cancelled with it
      if (!this.worker || this.initPromise !== ready) { reject(new Error(QUERY_CANCELLED_MESSAGE)); return; }
      const id = this.nextId++;
      map.set(id, { resolve, reject });
      this.worker.postMessage(build(id));
    });
  }

  /**
   * Start DuckDB now (it starts on the first query otherwise): called when a
   * panel opens, so its ~0.7 s start overlaps with the webview loading
   * instead of following it. Failures surface on the first query.
   */
  start(): void {
    this.ensureReady().catch(() => { /* reported by the first query */ });
  }

  private ensureReady(): Promise<void> {
    if (this.disposed) { return Promise.reject(new Error('DuckDB engine disposed')); }
    if (!this.initPromise) {
      const started = Date.now();
      this.initPromise = this.spawnWorker();
      this.initPromise.then(() => log(`DuckDB started in ${Date.now() - started} ms`), () => undefined);
    }
    return this.initPromise;
  }

  private spawnWorker(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const worker = new Worker(this.workerPath);
      this.worker = worker;
      this.rejectInit = reject;
      // Every handler below ignores events from a worker that has been replaced
      const isCurrent = () => this.worker === worker;

      worker.on('message', (msg: any) => {
        if (!isCurrent()) { return; }

        if (msg.type === 'ready') {
          this.rejectInit = null;
          this.bundledExtensions = new Set(msg.bundledExtensions ?? []);
          resolve();
          return;
        }

        if (msg.type === 'initError') {
          this.rejectInit = null;
          this.resetWorkerState();
          void worker.terminate();
          reject(new Error(msg.error));
          return;
        }

        if (msg.type === 'result' || msg.type === 'parquetBuffer') {
          const map = msg.type === 'result' ? this.pending : this.parquetPending;
          const pending = map.get(msg.id);
          if (pending) {
            map.delete(msg.id);
            if (msg.error) {
              pending.reject(new Error(msg.error));
            } else {
              pending.resolve(msg.type === 'result' ? msg : msg.buffer);
            }
          }
        }
      });

      worker.on('error', (err) => {
        if (!isCurrent()) { return; }
        // 'exit' always follows 'error'; reject now with the real error
        this.rejectInit?.(err);
        this.rejectInit = null;
        this.rejectAllPending(err);
      });

      worker.on('exit', () => {
        // Intentional terminations already replaced/cleared this.worker
        if (!isCurrent()) { return; }
        const err = new Error(WORKER_CRASHED_MESSAGE);
        this.rejectInit?.(err);
        this.resetWorkerState();
        this.rejectAllPending(err);
        this.notifyRestart('crashed');
      });

      // Send init message with WASM directory
      worker.postMessage({
        type: 'init',
        wasmDir: this.wasmDir,
        extensionsDir: this.extensionsDir,
        cacheDir: this.cacheDir,
        extensionRepository: this.extensionRepository,
      });
    });
  }

  private terminate(err: Error): void {
    const worker = this.worker;
    const rejectInit = this.rejectInit;
    this.resetWorkerState();
    if (worker) { void worker.terminate(); }
    rejectInit?.(err);
    this.rejectAllPending(err);
  }

  private resetWorkerState(): void {
    this.worker = null;
    this.initPromise = null;
    this.rejectInit = null;
  }

  private notifyRestart(reason: EngineRestartReason): void {
    if (this.disposed) { return; }
    for (const listener of [...this.restartListeners]) {
      try { listener(reason); } catch { /* a faulty listener must not break the others */ }
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [, pending] of this.pending) {
      pending.reject(err);
    }
    this.pending.clear();
    for (const [, pending] of this.parquetPending) {
      pending.reject(err);
    }
    this.parquetPending.clear();
  }
}
