/**
 * A JSON file's tree in its preview: the file read with JsonDocument, the
 * tree's requests answered, and the list shown as the table written where
 * DuckDB reads it (the file itself when it is the file's list).
 */

import * as vscode from 'vscode';
import { mkdtemp, open, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { basename, extname, join } from 'path';
import { JsonDocument, JsonNode, JsonPath } from '../json/JsonDocument';
import { ExtensionMessage, WebviewMessage } from '../types';

/** The most search results sent. */
const SEARCH_MAX = 200;
/** The largest value copied, in bytes. */
const COPY_MAX = 64 << 20;
/** Items read around one a path leads to (see reveal). */
const AROUND = 50;
const PAGE = 200;

export class JsonPreview {
  private doc: JsonDocument | undefined;
  private tempDir: string | undefined;
  private searches = 0;

  constructor(private readonly filePath: string, private readonly post: (message: ExtensionMessage) => void) {}

  /** (Re)open the file: its root, and the list to show as a table at first (null: the tree). */
  async open(): Promise<{ root: JsonNode; table: JsonPath | null }> {
    const old = this.doc;
    this.doc = undefined;
    this.searches++;
    await old?.close().catch(() => { /* already closed */ });
    const ext = extname(this.filePath).toLowerCase();
    this.doc = await JsonDocument.open(this.filePath, ext === '.ndjson' || ext === '.jsonl');
    return { root: await this.doc.rootNode(), table: await this.doc.tableToOpen() };
  }

  /** Whether `path` still leads to a list (after the file changed). */
  async isList(path: JsonPath): Promise<boolean> {
    const star = path.indexOf('*');
    const kind = await this.document().kindAt(star < 0 ? path : path.slice(0, star));
    return kind === 'array' || kind === 'lines';
  }

  /**
   * The file DuckDB reads the list at `path` from, and the table's name: the
   * JSON file itself for its own list, else the list written to a temporary file.
   */
  async tableSource(path: JsonPath): Promise<{ uri: vscode.Uri; name: string }> {
    const doc = this.document();
    const fileTable = basename(this.filePath, extname(this.filePath)).toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/^(\d)/, '_$1');
    if (path.length === 0 && (doc.rootKind === 'array' || doc.rootKind === 'lines')) {
      return { uri: vscode.Uri.file(this.filePath), name: fileTable };
    }
    const last = [...path].reverse().find((p): p is string => typeof p === 'string' && p !== '*');
    const name = last ? last.toLowerCase().replace(/[^\p{L}\p{N}_]/gu, '_').replace(/^(\d)/, '_$1') || fileTable : fileTable;
    await this.removeTemp();
    this.tempDir = await mkdtemp(join(tmpdir(), 'duckcsv-json-'));
    const target = join(this.tempDir, `${name}.json`);
    const file = await open(target, 'w');
    let count: number;
    try {
      count = await doc.writeList(path, async text => { await file.write(text); });
    } finally {
      await file.close();
    }
    if (count === 0) { throw new Error('The list is empty: there is no table to show.'); }
    return { uri: vscode.Uri.file(target), name };
  }

  /** Answer a message of the tree; false: not one. */
  async handle(message: WebviewMessage): Promise<boolean> {
    switch (message.type) {
      case 'jsonChildren': {
        const { requestId, path, from, limit } = message;
        await this.answer(requestId, async () => {
          const { count, nodes } = await this.document().children(path, from, Math.min(limit, 1000));
          this.post({ type: 'jsonChildren', requestId, from, count, nodes });
        });
        return true;
      }
      case 'jsonReveal': {
        const { requestId, path } = message;
        await this.answer(requestId, async () => {
          this.post({ type: 'jsonRevealed', requestId, path, levels: await this.reveal(path) });
        });
        return true;
      }
      case 'jsonSearch': {
        const id = ++this.searches;
        if (!message.query) { return true; }
        const { requestId, query } = message;
        await this.answer(requestId, async () => {
          const { matches, more } = await this.document().search(query, SEARCH_MAX, () => id !== this.searches);
          if (id === this.searches) { this.post({ type: 'jsonSearchResult', requestId, matches, more }); }
        });
        return true;
      }
      case 'jsonCopyValue': {
        await this.answer(undefined, async () => {
          const text = await this.document().valueText(message.path, COPY_MAX);
          if (text === undefined) { throw new Error(`The value is larger than ${COPY_MAX >> 20} MB: too large to copy.`); }
          await vscode.env.clipboard.writeText(text);
          vscode.window.setStatusBarMessage('$(check) Value copied', 3000);
        });
        return true;
      }
      default:
        return false;
    }
  }

  /** For each step of `path`, the items of its list or object around the one it leads to. */
  private async reveal(path: JsonPath): Promise<{ from: number; count: number; nodes: JsonNode[] }[]> {
    const doc = this.document();
    const positions = await doc.positions(path);
    const levels: { from: number; count: number; nodes: JsonNode[] }[] = [];
    for (let i = 0; i < path.length; i++) {
      const from = Math.max(0, positions[i] - AROUND);
      levels.push({ from, ...(await doc.children(path.slice(0, i), from, PAGE)) });
    }
    return levels;
  }

  private async answer(requestId: number | undefined, task: () => Promise<void>): Promise<void> {
    try {
      await task();
    } catch (error: unknown) {
      this.post({ type: 'jsonFailed', requestId, message: error instanceof Error ? error.message : String(error) });
    }
  }

  private document(): JsonDocument {
    if (!this.doc) { throw new Error('The file is not open yet.'); }
    return this.doc;
  }

  private async removeTemp(): Promise<void> {
    const dir = this.tempDir;
    this.tempDir = undefined;
    if (dir) { await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => { /* best effort */ }); }
  }

  async dispose(): Promise<void> {
    this.searches++;
    await this.doc?.close().catch(() => { /* already closed */ });
    this.doc = undefined;
    await this.removeTemp();
  }
}
