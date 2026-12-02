/**
 * Integration tests: which DuckDB runs the queries, and the native process.
 *
 * The extension runs native DuckDB in a child process where its VSIX has the
 * library for the platform, DuckDB-WASM otherwise ('auto'). The native
 * process spills to a temporary folder: stopped (Stop, a restart, VS Code
 * closing) or crashed, it must not leave it behind.
 *
 * Real DuckDbEngine, real worker / process.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { join } from 'path';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'fs';
import { tmpdir, totalmem } from 'os';
import { bundleNative, crashEngine, createRealEngine } from '../helpers/realEngine';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';

describe('Which DuckDB runs the queries', () => {
  const engines: DuckDbEngine[] = [];
  const dirs: string[] = [];
  afterEach(() => {
    for (const e of engines.splice(0)) { e.dispose(); }
    for (const d of dirs.splice(0)) { rmSync(d, { recursive: true, force: true, maxRetries: 10 }); }
  });
  const engine = (options: Parameters<typeof createRealEngine>[0]) => { const e = createRealEngine(options); engines.push(e); return e; };

  it('auto: native DuckDB when it starts, also after a crash', async () => {
    const e = engine({ kind: 'auto', nativePath: bundleNative(), threads: 2 });
    expect(await e.engineKind()).toBe('native');
    expect((await e.query(`SELECT current_setting('threads')`)).rows[0][0]).toBe('2');
    await crashEngine(e);
    expect(await e.engineKind()).toBe('native');
    expect((await e.query('SELECT 41 + 1')).rows[0][0]).toBe('42');
  });

  // DuckDB takes up to 80% of the memory by default: each VS Code window has
  // its own process, two windows could take more than there is
  it('native DuckDB uses at most half the memory (spilling to disk beyond)', async () => {
    const e = engine({ kind: 'native', nativePath: bundleNative(), threads: 2 });
    const limit = String((await e.query(`SELECT current_setting('memory_limit')`)).rows[0][0]);
    const [, value, unit] = /^([\d.]+)\s*(KiB|MiB|GiB|TiB)$/.exec(limit) ?? [];
    const bytes = Number(value) * 1024 ** (['KiB', 'MiB', 'GiB', 'TiB'].indexOf(unit) + 1);
    expect(bytes / (totalmem() / 2)).toBeGreaterThan(0.95);
    expect(bytes / (totalmem() / 2)).toBeLessThan(1.05);
  });

  // Ending, the process waited for DuckDB's threads: for the running query
  // to finish (seconds, or minutes) — Stop didn't stop it
  it('stopped or crashing during a long query, the process ends at once', async () => {
    const long = 'SELECT sum(hash(range)) FROM range(40000000000)';
    const e = engine({ kind: 'native', nativePath: bundleNative(), threads: 2 });
    await e.query('SELECT 1');
    const crashed = e.query(long).catch(() => undefined);
    await new Promise(r => setTimeout(r, 300)); // running
    const started = Date.now();
    await crashEngine(e);
    expect(Date.now() - started).toBeLessThan(1500);
    await crashed;

    await e.query('SELECT 1');
    const pid = (e as any).worker.pid as number;
    const stopped = e.query(long).catch(() => undefined);
    await new Promise(r => setTimeout(r, 300));
    e.cancel(); // Stop
    await stopped;
    const running = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (const t = Date.now(); running() && Date.now() - t < 1500;) { await new Promise(r => setTimeout(r, 20)); }
    expect(running()).toBe(false);
  });

  it('auto: without the native library, DuckDB-WASM runs the queries (and keeps running them)', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'duckcsv-nonative-'));
    dirs.push(tmp);
    const e = engine({ kind: 'auto', nativePath: join(tmp, 'missing.js') });
    expect((await e.query('SELECT 41 + 1')).rows[0][0]).toBe('42');
    expect(await e.engineKind()).toBe('wasm');
    e.cancel(); // a restart: straight to DuckDB-WASM
    expect((await e.query('SELECT 1')).rows[0][0]).toBe('1');
    expect(await e.engineKind()).toBe('wasm');
  });
});

describe('The native process and its spill folder', () => {
  const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
  let temp: string;
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) { delete process.env[k]; } else { process.env[k] = v; } }
    rmSync(temp, { recursive: true, force: true, maxRetries: 10 });
  });

  /** A started native engine whose process uses `temp` as its temporary folder (it inherits the environment) */
  async function nativeEngine(): Promise<DuckDbEngine> {
    process.env.TMPDIR = process.env.TEMP = process.env.TMP = temp;
    try {
      const e = createRealEngine({ kind: 'native', nativePath: bundleNative(), threads: 2 });
      await e.query('SELECT 1');
      return e;
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) { delete process.env[k]; } else { process.env[k] = v; } }
    }
  }
  /** Start it again in `temp` (after a Stop or a crash) */
  async function restart(e: DuckDbEngine): Promise<void> {
    process.env.TMPDIR = process.env.TEMP = process.env.TMP = temp;
    try { await e.query('SELECT 1'); } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) { delete process.env[k]; } else { process.env[k] = v; } }
    }
  }
  const spillDirs = () => readdirSync(temp).filter(n => n.startsWith('duckcsv-spill-'));
  const gone = async () => {
    for (const started = Date.now(); spillDirs().length > 0;) {
      if (Date.now() - started > 10_000) { break; }
      await new Promise(r => setTimeout(r, 20));
    }
    return spillDirs();
  };

  it('is removed when the engine is disposed, stopped or its process killed', async () => {
    temp = mkdtempSync(join(tmpdir(), 'duckcsv-proc-tmp-'));
    const a = await nativeEngine();
    expect(spillDirs()).toHaveLength(1);
    a.dispose();
    expect(await gone()).toEqual([]);

    const b = await nativeEngine();
    b.cancel(); // Stop
    expect(await gone()).toEqual([]);
    await restart(b);
    expect(spillDirs()).toHaveLength(1);
    await crashEngine(b);
    expect(await gone()).toEqual([]);
    b.dispose();
  });

  it('a folder left by a process that no longer runs is removed at start; a running one is kept', async () => {
    temp = mkdtempSync(join(tmpdir(), 'duckcsv-proc-tmp-'));
    const stale = join(temp, 'duckcsv-spill-999999999-abc');
    mkdirSync(stale);
    const live = join(temp, `duckcsv-spill-${process.pid}-abc`);
    mkdirSync(live);
    const e = await nativeEngine();
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(live)).toBe(true);
    e.dispose();
  });
});
