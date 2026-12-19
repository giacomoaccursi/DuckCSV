/**
 * A JSON file's tree in its preview: the file read with JsonDocument, the
 * tree's requests answered, and the list shown as the table written where
 * DuckDB reads it (the file itself when it is the file's list).
 */

import * as vscode from 'vscode';
import { mkdtemp, open, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { basename, extname, join } from 'path';
import { JsonDocument, JsonEdit, JsonMatch, JsonNode, JsonPath, namedPaths } from '../json/JsonDocument';
import { ExtensionMessage, WebviewMessage } from '../types';
import { Command } from '../services/CommandHistory';
import { Flattener } from '../json/flatten';

/** The most search results sent. */
const SEARCH_MAX = 200;
/** The largest value copied, in bytes. */
const COPY_MAX = 64 << 20;
/** Items read around one a path leads to (see reveal). */
const AROUND = 50;
const PAGE = 200;
/** The largest value given to edit as JSON text, in bytes. */
const EDIT_MAX = 4 << 20;
/** The most keys of an object in a list sent as a row of the grid. */
const GRID_KEYS = 100;

/** A change, and what of the tree to read again after it (or after undoing it). */
interface Change {
  /** The file's bytes changed, in order. */
  edits: JsonEdit[];
  /** Made from the table: its command (done, undone and redone with the edits), while that table is shown. */
  table?: Command;
  /** The list or object whose items changed. */
  refresh: JsonPath;
  /** Its items' places changed (items added or removed). */
  reset: boolean;
  /** An item replaced or renamed: its key. */
  drop?: string | number;
  /** What to select after it. */
  select: JsonPath;
}

/**
 * What is searched for: a text in quotes (a string as the grid and the tree
 * show it, "2025-04-03") is searched for without them, as the file's
 * strings are searched in.
 */
export function searchedText(query: string): string {
  const text = query.trim();
  if (text.length < 3 || !text.startsWith('"') || !text.endsWith('"')) { return text; }
  try {
    const inner: unknown = JSON.parse(text);
    return typeof inner === 'string' && inner.trim() ? inner : text;
  } catch {
    return text.slice(1, -1);
  }
}

export class JsonPreview {
  private doc: JsonDocument | undefined;
  private tempDir: string | undefined;
  private searches = 0;
  /** The changes made (undone ones after `done`), and how many were made when the file was saved. */
  private changes: Change[] = [];
  private done = 0;
  private savedAt: number | undefined = 0;
  /**
   * Reads and changes of the file, one at a time: a read in the middle of a
   * change (its bytes changed, what was read of them not yet moved, see
   * JsonDocument.afterChange) answers wrong — "can't be read as JSON".
   */
  private turn: Promise<unknown> = Promise.resolve();
  /** Changes made (and files saved), counted: a search the file changed under says so. */
  private changeCount = 0;

  /** `onChange`: after a change, undo or redo, whether the file has changes not saved. */
  constructor(
    private readonly filePath: string,
    private readonly post: (message: ExtensionMessage) => void,
    private readonly onChange: (dirty: boolean) => void = () => {}
  ) {}

  /** Whether the file has changes not saved. */
  get dirty(): boolean {
    return this.done !== this.savedAt;
  }

  /** Run `task` once the reads and changes asked for before it are done. */
  private inTurn<T>(task: () => Promise<T>): Promise<T> {
    const run = this.turn.then(task, task);
    this.turn = run.catch(() => undefined);
    return run;
  }

  /** As inTurn, for a change (a search made meanwhile is said to be out of date). */
  private changing<T>(task: () => Promise<T>): Promise<T> {
    return this.inTurn(() => {
      this.changeCount++;
      return task();
    });
  }

  /** (Re)open the file: its root, and the list to show as a table at first (null: the tree). */
  open(): Promise<{ root: JsonNode; table: JsonPath | null }> {
    return this.changing(() => this.reopen());
  }

  private async reopen(): Promise<{ root: JsonNode; table: JsonPath | null }> {
    const old = this.doc;
    this.doc = undefined;
    this.searches++;
    await old?.close().catch(() => { /* already closed */ });
    this.forgetTable();
    this.changes = [];
    this.done = 0;
    this.savedAt = 0;
    const ext = extname(this.filePath).toLowerCase();
    this.doc = await JsonDocument.open(this.filePath, ext === '.ndjson' || ext === '.jsonl');
    return { root: await this.doc.rootNode(), table: await this.doc.tableToOpen() };
  }

  /** Whether `path` still leads to a list (after the file changed). */
  isList(path: JsonPath): Promise<boolean> {
    return this.inTurn(async () => {
      const star = path.indexOf('*');
      const kind = await this.document().kindAt(star < 0 ? path : path.slice(0, star));
      return kind === 'array' || kind === 'lines';
    });
  }

  /** The lists `path` is in (its steps that lead to a list), from the root. */
  listsAround(path: JsonPath): Promise<JsonPath[]> {
    return this.inTurn(() => this.listsOn(path));
  }

  private async listsOn(path: JsonPath): Promise<JsonPath[]> {
    const lists: JsonPath[] = [];
    for (let i = 0; i < path.length; i++) {
      const step = path.slice(0, i);
      if (step.includes('*')) { break; }
      const kind = await this.document().kindAt(step);
      if (kind === 'array' || kind === 'lines') { lists.push(step); }
    }
    return lists;
  }

  /**
   * The file DuckDB reads the list at `path` from, and the table's name: the
   * JSON file itself for its own list, else the list written to a temporary file.
   */
  async tableSource(path: JsonPath, flat = false): Promise<{ uri: vscode.Uri; name: string; columns?: Map<string, string[]> }> {
    const doc = this.document();
    const fileTable = basename(this.filePath, extname(this.filePath)).toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/^(\d)/, '_$1');
    if (path.length === 0 && (doc.rootKind === 'array' || doc.rootKind === 'lines') && !doc.changed && !flat) {
      return { uri: vscode.Uri.file(this.filePath), name: fileTable };
    }
    const last = [...path].reverse().find((p): p is string => typeof p === 'string' && p !== '*');
    const name = last ? last.toLowerCase().replace(/[^\p{L}\p{N}_]/gu, '_').replace(/^(\d)/, '_$1') || fileTable : fileTable;
    await this.removeTemp();
    this.tempDir = await mkdtemp(join(tmpdir(), 'duckcsv-json-'));
    const target = join(this.tempDir, `${name}.json`);
    const file = await open(target, 'w');
    // Nested columns opened up: each column's keys, to change its value in the file
    const flattener = flat ? new Flattener() : undefined;
    let count: number;
    try {
      count = await doc.writeList(path, async text => { await file.write(text); }, { transform: flattener && (text => flattener.item(text)) });
    } finally {
      await file.close();
    }
    if (count === 0) { throw new Error('The list is empty: there is no table to show.'); }
    return { uri: vscode.Uri.file(target), name, columns: flattener?.columns };
  }

  /** Answer a message of the tree; false: not one. */
  async handle(message: WebviewMessage): Promise<boolean> {
    switch (message.type) {
      case 'jsonChildren': {
        const { requestId, path, from, limit, cells } = message;
        await this.answer(requestId, () => this.inTurn(async () => {
          const { count, nodes } = await this.document().children(path, from, Math.min(limit, 1000), true, cells ? GRID_KEYS : 0);
          this.post({ type: 'jsonChildren', requestId, from, count, nodes });
        }));
        return true;
      }
      case 'jsonRead': {
        // Several lists and objects at once (a column opened in every row): one answer, each its own error
        const { requestId, reads } = message;
        await this.answer(requestId, () => this.inTurn(async () => {
          const results: ({ count: number; nodes: JsonNode[] } | { error: string })[] = [];
          for (const { path, from, limit, cells } of reads) {
            try {
              results.push(await this.document().children(path, from, Math.min(limit, 1000), true, cells ? GRID_KEYS : 0));
            } catch (error) {
              results.push({ error: error instanceof Error ? error.message : String(error) });
            }
          }
          this.post({ type: 'jsonRead', requestId, results });
        }));
        return true;
      }
      case 'jsonReveal': {
        const { requestId, path } = message;
        await this.answer(requestId, () => this.inTurn(async () => {
          this.post({ type: 'jsonRevealed', requestId, path, levels: await this.reveal(path) });
        }));
        return true;
      }
      case 'jsonSearch': {
        const id = ++this.searches;
        if (!message.query) { return true; }
        const { requestId } = message;
        const query = searchedText(message.query);
        // Not in turn (it can take long, and stops for a newer one): a
        // change made while it reads says it is out of date
        const changes = this.changeCount;
        const changed = () => this.changeCount !== changes;
        await this.answer(requestId, async () => {
          let found: { matches: JsonMatch[]; more: boolean } | undefined;
          try {
            found = await this.document().search(query, SEARCH_MAX, () => id !== this.searches || changed());
          } catch (error) {
            if (!changed()) { throw error; }
          }
          if (id !== this.searches) { return; }
          if (changed()) { throw new Error('The file changed while it was searched: search again (Enter).'); }
          this.post({ type: 'jsonSearchResult', requestId, matches: found!.matches, more: found!.more });
        });
        return true;
      }
      case 'jsonEdit': {
        await this.answer(message.requestId, () => this.changing(() => this.edit(message)));
        return true;
      }
      case 'jsonValueText': {
        const { requestId, path } = message;
        await this.answer(requestId, () => this.inTurn(async () => {
          const text = await this.document().valueText(path, EDIT_MAX);
          if (text === undefined) { throw new Error(`The value is larger than ${EDIT_MAX >> 20} MB: too large to edit here. Open the file as text to edit it.`); }
          this.post({ type: 'jsonValueText', requestId, text });
        }));
        return true;
      }
      case 'jsonLists': {
        const { requestId } = message;
        await this.answer(requestId, () => this.inTurn(async () => this.post({ type: 'jsonLists', requestId, lists: await this.document().lists() })));
        return true;
      }
      case 'jsonCopyValue': {
        await this.answer(undefined, async () => {
          const text = await this.inTurn(() => this.document().valueText(message.path, COPY_MAX));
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

  /** Make the change asked for in the tree. */
  private async edit(message: Extract<WebviewMessage, { type: 'jsonEdit' }>): Promise<void> {
    const doc = this.document();
    const { path } = message;
    const parent = path.slice(0, -1);
    const last = path[path.length - 1];
    let change: Change;
    switch (message.op) {
      case 'set':
        change = { edits: [await doc.setValue(path, message.value ?? '')], refresh: parent, reset: path.length === 0, drop: last, select: path };
        break;
      case 'rename': {
        const key = message.key ?? '';
        if (key === last) { return; }
        change = { edits: [await doc.renameKey(path, key)], refresh: parent, reset: false, drop: last, select: [...parent, key] };
        break;
      }
      case 'remove': {
        const { count } = await doc.children(parent, 0, 0);
        const index = typeof last === 'number' ? Math.min(last, count - 2) : undefined;
        change = { edits: [await doc.remove(path)], refresh: parent, reset: true, select: index !== undefined && index >= 0 ? [...parent, index] : parent };
        break;
      }
      case 'insert': {
        const { count } = await doc.children(path, 0, 0);
        const index = Math.max(0, Math.min(message.index ?? count, count));
        const edit = await doc.insert(path, index, message.value ?? '', message.key);
        change = { edits: [edit], refresh: path, reset: message.key === undefined, select: [...path, message.key ?? index] };
        break;
      }
      case 'duplicate':
        change = { edits: [await doc.duplicate(path)], refresh: parent, reset: true, select: [...parent, (last as number) + 1] };
        break;
      // A key in every object of the list at `path`
      case 'addKeyToItems':
        change = { edits: [await doc.addKeyToItems(path, message.key ?? '', message.value ?? 'null')], refresh: path, reset: true, select: path };
        break;
      case 'removeKeyFromItems':
        change = { edits: [await doc.removeKeyFromItems(path, message.key ?? '')], refresh: path, reset: true, select: path };
        break;
      case 'renameKeyInItems':
        if (message.newKey === undefined || message.newKey === message.key) { return; }
        change = { edits: [await doc.renameKeyInItems(path, message.key ?? '', message.newKey)], refresh: path, reset: true, select: path };
        break;
    }
    await this.record(change, message.requestId);
  }

  /**
   * A change made from the table: `make` changes the file (each edit pushed
   * to `done` as it is made: all are undone if one fails), the table's
   * `command` having changed the table already.
   */
  fromTable(
    make: (doc: JsonDocument, done: JsonEdit[]) => Promise<void>,
    command: Command, refresh: JsonPath, select: JsonPath
  ): Promise<void> {
    return this.changing(() => this.changeFromTable(make, command, refresh, select));
  }

  private async changeFromTable(
    make: (doc: JsonDocument, done: JsonEdit[]) => Promise<void>,
    command: Command, refresh: JsonPath, select: JsonPath
  ): Promise<void> {
    const doc = this.document();
    const edits: JsonEdit[] = [];
    try {
      await make(doc, edits);
    } catch (error) {
      for (const edit of [...edits].reverse()) { await doc.undo(edit); }
      throw this.named(error);
    }
    if (edits.length === 0) { return; }
    await this.record({ edits, table: command, refresh, reset: true, select });
  }

  private async record(change: Change, requestId?: number): Promise<void> {
    // A change after undoing: what was undone can't be redone
    for (const undone of this.changes.splice(this.done)) { await undone.table?.dispose?.(); }
    if (this.savedAt !== undefined && this.savedAt > this.done) { this.savedAt = undefined; }
    this.changes.push(change);
    this.done++;
    await this.changed(change, requestId, change.select);
  }

  /** The table was loaded again: the changes made from the old one no longer change it. */
  forgetTable(): void {
    for (const change of this.changes) {
      change.table?.dispose?.().catch(() => { /* best effort */ });
      change.table = undefined;
    }
  }

  /** Undo the last change (or redo the last undone): the change, if there was one. */
  step(direction: 'undo' | 'redo'): Promise<Change | undefined> {
    return this.changing(() => this.stepNow(direction));
  }

  private async stepNow(direction: 'undo' | 'redo'): Promise<Change | undefined> {
    const doc = this.document();
    if (direction === 'undo') {
      if (this.done === 0) { return undefined; }
      const change = this.changes[--this.done];
      for (const edit of [...change.edits].reverse()) { await doc.undo(edit); }
      await change.table?.undo();
      await this.changed({ ...change, reset: true }, undefined, change.select.length > change.refresh.length ? change.refresh : change.select);
      return change;
    }
    if (this.done === this.changes.length) { return undefined; }
    const change = this.changes[this.done++];
    for (const edit of change.edits) { await doc.redo(edit); }
    await change.table?.execute();
    await this.changed({ ...change, reset: true }, undefined, change.select);
    return change;
  }

  /** Tell the tree what changed, and the panel whether there are changes to save. */
  private async changed(change: Change, requestId: number | undefined, select: JsonPath): Promise<void> {
    const replaced = change.edits.some(edit => edit.root);
    const root = replaced || change.refresh.length === 0 ? await this.document().rootNode() : undefined;
    this.post({
      type: 'jsonEdited', requestId, refresh: change.refresh, reset: change.reset, drop: change.drop, select, root, replaced,
      tableKept: change.table !== undefined,
    });
    this.onChange(this.dirty);
  }

  /**
   * Bytes [start, end) of the file's text made `bytes` again (a change of
   * the file put back, see ChangesPanel): one change to undo. Refused
   * (nothing changed) when the file would not be JSON then.
   */
  revertText(start: number, end: number, bytes: Buffer): Promise<void> {
    return this.changing(async () => {
      const edit = await this.document().replaceText(start, end, bytes);
      if (!edit) { throw new Error('Put back alone, this change would leave the file not JSON (it goes with another): undo, or discard all changes.'); }
      await this.record({ edits: [edit], refresh: [], reset: true, select: [] });
    });
  }

  /** The JSON text of the value at `path` as the file has it (undefined: none there, or too large to edit). */
  valueAt(path: JsonPath): Promise<string | undefined> {
    return this.inTurn(() => this.document().valueText(path, EDIT_MAX)).catch(() => undefined);
  }

  /** Write the file with its changes to `target` (a copy: the changes stay to save in the file). */
  saveCopy(target: string): Promise<void> {
    return this.inTurn(() => this.document().save(target));
  }

  /** Write the changes to the file (read from it again after: in turn as a change). */
  save(): Promise<void> {
    return this.changing(async () => {
      await this.document().save();
      this.savedAt = this.done;
      this.onChange(false);
    });
  }

  /** For each step of `path`, the items of its list or object around the one it leads to. */
  private async reveal(path: JsonPath): Promise<{ from: number; count: number; nodes: JsonNode[] }[]> {
    const doc = this.document();
    const positions = await doc.positions(path);
    const levels: { from: number; count: number; nodes: JsonNode[] }[] = [];
    for (let i = 0; i < path.length; i++) {
      const from = Math.max(0, positions[i] - AROUND);
      levels.push({ from, ...(await doc.children(path.slice(0, i), from, PAGE, true)) });
    }
    return levels;
  }

  private async answer(requestId: number | undefined, task: () => Promise<void>): Promise<void> {
    try {
      await task();
    } catch (error: unknown) {
      this.post({ type: 'jsonFailed', requestId, message: this.named(error).message });
    }
  }

  /** An error saying the file's paths with its name, not "$" (see namedPaths). */
  named(error: unknown): Error {
    return new Error(namedPaths(error instanceof Error ? error.message : String(error), basename(this.filePath)));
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
