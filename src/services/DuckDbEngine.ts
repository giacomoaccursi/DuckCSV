/**
 * DuckDB Engine — proxy to DuckDB running outside the extension host's
 * thread: natively in a child process (see workers/duckdb-native.ts), or
 * DuckDB-WASM in a worker thread (workers/duckdb-worker.ts) where the native
 * library isn't available. Both speak the same messages.
 *
 * All queries are executed elsewhere so the extension host stays
 * responsive. Supports cancellation by stopping the worker or process.
 *
 * A single engine is shared by every panel. When the worker goes away
 * (cancel() or an unexpected crash) every in-memory table is lost, so the
 * engine notifies onDidRestart listeners and panels reload their data.
 */

import * as vscode from 'vscode';
import { AsyncLocalStorage } from 'async_hooks';
import { Worker } from 'worker_threads';
import { fork } from 'child_process';
import { writeFile } from 'fs/promises';
import { join } from 'path';
import { IQueryEngine, EngineRestartReason } from './IQueryEngine';
import { describeSql, log, SLOW_QUERY_MS } from '../shared/log';
import { countSqlStatements } from '../shared/sqlStatements';

export interface QueryResponse {
  columns: string[];
  columnTypes: string[];
  rows: string[][];
  numRows: number;
  error?: string;
}

/** Which DuckDB runs the queries: 'auto' is native when it starts, DuckDB-WASM otherwise. */
export type EngineKind = 'native' | 'wasm';

export interface DuckDbEngineOptions {
  /** Which DuckDB (default 'wasm'; the extension uses 'auto'). */
  kind?: EngineKind | 'auto';
  /** Path of the bundled native process script (default: dist/duckdb-native.js next to this file). */
  nativePath?: string;
  /** Threads native DuckDB uses (default: every core but one). */
  threads?: number;
  /** Path of the bundled worker script (default: dist/duckdb-worker.js next to this file). */
  workerPath?: string;
  /** Script reading the files DuckDB doesn't (default: next to the extension's bundle) */
  readerPath?: string;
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

const lowPriority = new AsyncLocalStorage<boolean>();

/**
 * Run `work` with its DuckDB requests at low priority: each waits until
 * nothing else runs. For the pages the grid reads ahead while scrolling: in
 * line with everything else, an edit (or its refusal) came after every page
 * asked for — 1–2 s on a large Parquet file, ~0.2 s a page.
 */
export function atLowPriority<T>(work: () => Promise<T>): Promise<T> {
  return lowPriority.run(true, work);
}

/** A worker thread or a child process, seen the same way. */
interface Host {
  /** The process's id (native) */
  pid?: number;
  post(msg: object): void;
  onMessage(listener: (msg: any) => void): void;
  onError(listener: (err: Error) => void): void;
  onExit(listener: () => void): void;
  stop(): void;
}

function workerHost(path: string): Host {
  const worker = new Worker(path);
  return {
    post: msg => worker.postMessage(msg),
    onMessage: l => { worker.on('message', l); },
    onError: l => { worker.on('error', l); },
    onExit: l => { worker.on('exit', l); },
    stop: () => { void worker.terminate(); },
  };
}

function processHost(path: string): Host {
  const child = fork(path, [], {
    // Not the extension host's debugger flags; run as Node under VS Code's Electron
    execArgv: [],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    serialization: 'advanced', // Uint8Array as bytes
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  return {
    pid: child.pid,
    post: msg => { if (child.connected) { child.send(msg); } },
    onMessage: l => { child.on('message', l); },
    onError: l => { child.on('error', l); },
    onExit: l => { child.on('exit', l); },
    // Closing its channel makes it end at once, removing its spill folder (a
    // kill on Windows ends it without running anything); killed if it doesn't
    stop: () => {
      if (child.connected) { child.disconnect(); }
      const timer = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); } }, 2000);
      timer.unref();
      child.once('exit', () => clearTimeout(timer));
    },
  };
}

export class DuckDbEngine implements vscode.Disposable, IQueryEngine {
  private readonly requestedKind: EngineKind | 'auto';
  private readonly nativePath: string;
  private readonly threads?: number;
  private readonly workerPath: string;
  readonly readerPath: string;
  private readonly wasmDir: string;
  private readonly extensionsDir: string;
  private readonly cacheDir?: string;
  private readonly extensionRepository?: string;
  private worker: Host | null = null;
  /** What runs the queries; 'auto' becomes 'wasm' for good once native failed to start */
  private kind: EngineKind | 'auto';
  /** The kind of the running (or starting) worker */
  private runningKind: EngineKind | undefined;
  private initPromise: Promise<void> | null = null;
  private rejectInit: ((e: Error) => void) | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private parquetPending = new Map<number, Pending>();
  /** Requests sent and not answered yet */
  private inFlight = 0;
  /** Low-priority requests waiting for nothing else to run (see atLowPriority) */
  private waitingLow: (() => void)[] = [];
  private restartListeners = new Set<(reason: EngineRestartReason) => void>();
  private bundledExtensions = new Set<string>();
  private disposed = false;

  constructor(options: DuckDbEngineOptions = {}) {
    this.requestedKind = options.kind ?? 'wasm';
    this.kind = this.requestedKind;
    this.nativePath = options.nativePath ?? join(__dirname, 'duckdb-native.js');
    this.threads = options.threads;
    this.workerPath = options.workerPath ?? join(__dirname, 'duckdb-worker.js');
    this.readerPath = options.readerPath ?? join(__dirname, 'table-reader.js');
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
    if (await this.engineKind() === 'native') { return countSqlStatements(sql); }
    const result = await this.send<QueryResponse>(this.pending, id => ({ type: 'countStatements', id, sql }));
    return Number(result.rows[0][0]);
  }

  /** Which DuckDB runs the queries (starting it if needed). */
  async engineKind(): Promise<EngineKind> {
    await this.ensureReady();
    return this.runningKind ?? 'wasm';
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

  /**
   * The rows of `query` written as a Parquet file at `path` (a new file).
   * Native DuckDB writes it itself; DuckDB-WASM's bytes are written here.
   */
  async writeParquet(
    query: string,
    path: string,
    options: { compression?: string; rowGroupSize?: number; keyValue?: [string, string][]; pieces?: string[] } = {}
  ): Promise<void> {
    if (await this.engineKind() === 'native') {
      await this.send(this.pending, id => ({
        type: 'writeParquet', id, query, path, compression: options.compression ?? 'ZSTD',
        rowGroupSize: options.rowGroupSize, keyValue: options.keyValue, pieces: options.pieces,
      }));
      return;
    }
    await writeFile(path, await this.exportParquet(query, options), { flag: 'wx' });
  }

  // ─── Internal ──────────────────────────────────────────────────────────────

  private async send<T>(map: Map<number, Pending>, build: (id: number) => object): Promise<T> {
    const ready = this.ensureReady();
    await ready;
    if (lowPriority.getStore() && (this.inFlight > 0 || this.waitingLow.length > 0)) {
      await new Promise<void>(resolve => this.waitingLow.push(resolve));
    }

    return new Promise<T>((resolve, reject) => {
      // The worker may have been terminated (and even replaced by a new one,
      // still initializing) while we were waiting for it: the request belongs
      // to the worker that was ready, so it is cancelled with it
      if (!this.worker || this.initPromise !== ready) { reject(new Error(QUERY_CANCELLED_MESSAGE)); return; }
      const id = this.nextId++;
      this.inFlight++;
      map.set(id, {
        resolve: (r: any) => { this.answered(); resolve(r); },
        reject: (e: Error) => { this.answered(); reject(e); },
      });
      this.worker.post(build(id));
    });
  }

  /**
   * A request answered. Once nothing runs, the next low-priority one goes —
   * after a turn of the event loop: the work that sent the last request
   * (an edit runs several in a row) sends its next one first.
   */
  private answered(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    if (this.inFlight > 0 || this.waitingLow.length === 0) { return; }
    setImmediate(() => { if (this.inFlight === 0) { this.waitingLow.shift()?.(); } });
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
      const kind = this.kind;
      const init: Promise<void> = kind === 'auto'
        ? this.spawnWorker('native').catch((err: unknown) => {
          // Stopped or disposed while starting: that, not a fallback
          if (this.disposed || (err instanceof Error && err.message === QUERY_CANCELLED_MESSAGE)) { throw err; }
          // No native library for this platform (or it can't load): DuckDB-WASM from now on
          log(`native DuckDB unavailable, using DuckDB-WASM: ${err instanceof Error ? err.message.split('\n')[0] : err}`);
          this.kind = 'wasm';
          this.initPromise = init; // the native process's exit cleared it
          return this.spawnWorker('wasm');
        })
        : this.spawnWorker(kind);
      this.initPromise = init;
      init.then(() => log(`DuckDB (${this.runningKind}) started in ${Date.now() - started} ms`), () => undefined);
    }
    return this.initPromise;
  }

  private spawnWorker(kind: EngineKind): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const worker = kind === 'native' ? processHost(this.nativePath) : workerHost(this.workerPath);
      this.worker = worker;
      this.runningKind = kind;
      this.rejectInit = reject;
      let ready = false;
      // Every handler below ignores events from a worker that has been replaced
      const isCurrent = () => this.worker === worker;

      worker.onMessage((msg: any) => {
        if (!isCurrent()) { return; }

        if (msg.type === 'ready') {
          ready = true;
          this.rejectInit = null;
          this.bundledExtensions = new Set(msg.bundledExtensions ?? []);
          resolve();
          return;
        }

        if (msg.type === 'initError') {
          this.rejectInit = null;
          this.resetWorkerState();
          worker.stop();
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

      worker.onError((err) => {
        if (!isCurrent()) { return; }
        // 'exit' always follows 'error'; reject now with the real error
        this.rejectInit?.(err);
        this.rejectInit = null;
        this.rejectAllPending(err);
      });

      worker.onExit(() => {
        // Intentional terminations already replaced/cleared this.worker
        if (!isCurrent()) { return; }
        const err = new Error(WORKER_CRASHED_MESSAGE);
        this.rejectInit?.(err);
        this.resetWorkerState();
        this.rejectAllPending(err);
        this.releaseWaiting();
        // Stopped before it was ready: it held no tables, nothing to reload
        if (ready) { this.notifyRestart('crashed'); }
      });

      // Send init message with WASM directory
      worker.post({
        type: 'init',
        wasmDir: this.wasmDir,
        extensionsDir: this.extensionsDir,
        cacheDir: this.cacheDir,
        extensionRepository: this.extensionRepository,
        threads: this.threads,
      });
    });
  }

  private terminate(err: Error): void {
    const worker = this.worker;
    const rejectInit = this.rejectInit;
    this.resetWorkerState();
    if (worker) { worker.stop(); }
    rejectInit?.(err);
    this.rejectAllPending(err);
    this.releaseWaiting();
  }

  /** The worker is gone: waiting low-priority requests go on (and are refused with it). */
  private releaseWaiting(): void {
    this.inFlight = 0;
    for (const go of this.waitingLow.splice(0)) { go(); }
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
