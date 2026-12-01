/**
 * Activation wiring: the shared DuckDbEngine must use the extension's private
 * global storage for DuckDB's extension cache (bundled extensions, no writes
 * to the user's ~/.duckdb) and must not start DuckDB until it is needed.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { join } from 'path';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import * as vscode from 'vscode';
import { activate } from '../src/extension';
import { DuckDbEngine } from '../src/services/DuckDbEngine';
import { fakeMemento } from './helpers/fakeWebview';

describe('activate()', () => {
  const dirs: string[] = [];
  afterEach(() => { while (dirs.length) { rmSync(dirs.pop()!, { recursive: true, force: true }); } });

  function fakeContext() {
    const storage = mkdtempSync(join(tmpdir(), 'duckcsv-storage-'));
    dirs.push(storage);
    return {
      storage,
      context: {
        subscriptions: [] as { dispose(): void }[],
        extensionUri: vscode.Uri.file('/fake-extension'),
        globalStorageUri: vscode.Uri.file(storage),
        globalState: fakeMemento(),
      },
    };
  }

  it('creates the engine with a cache directory inside globalStorage', () => {
    const { storage, context } = fakeContext();
    activate(context as any);

    const engine = context.subscriptions.find(s => s instanceof DuckDbEngine) as DuckDbEngine;
    expect(engine).toBeDefined();
    expect((engine as any).cacheDir).toBe(join(storage, 'duckdb'));
    expect((engine as any).extensionsDir.endsWith(join('', 'extensions'))).toBe(true);
    expect((engine as any).extensionRepository).toBeUndefined(); // production uses DuckDB's default
    engine.dispose();
  });

  it('native DuckDB where it starts (DuckDB-WASM otherwise), unless DuckDB-WASM is chosen', () => {
    const { context } = fakeContext();
    activate(context as any);
    const auto = context.subscriptions.find(s => s instanceof DuckDbEngine) as DuckDbEngine;
    expect((auto as any).requestedKind).toBe('auto');
    expect((auto as any).nativePath.endsWith('duckdb-native.js')).toBe(true);
    auto.dispose();

    (vscode as any).configuration.set('duckcsv.engine', 'wasm');
    try {
      const other = fakeContext();
      activate(other.context as any);
      const wasm = other.context.subscriptions.find(s => s instanceof DuckDbEngine) as DuckDbEngine;
      expect((wasm as any).requestedKind).toBe('wasm');
      wasm.dispose();
    } finally {
      (vscode as any).configuration.clear();
    }
  });

  it('does not start DuckDB at activation', () => {
    const { context } = fakeContext();
    activate(context as any);

    const engine = context.subscriptions.find(s => s instanceof DuckDbEngine) as DuckDbEngine;
    expect((engine as any).worker).toBeNull();
    engine.dispose();
  });

  it('registers the engine for disposal with the extension', () => {
    const { context } = fakeContext();
    activate(context as any);
    expect(context.subscriptions.filter(s => s instanceof DuckDbEngine)).toHaveLength(1);
    for (const s of context.subscriptions) { s.dispose(); }
  });
});
