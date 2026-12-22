/**
 * Command Pattern — enables undo/redo for table mutations.
 *
 * Each mutation is wrapped in a Command object with execute() and undo().
 * CommandHistory maintains a stack for Cmd+Z / Cmd+Shift+Z support.
 *
 * Rows are addressed by their stable id (see shared/internalColumns.ts), which
 * never changes: an undone delete or a redone insert puts the row back with the
 * same id and position, so every other command in the history stays valid.
 */

import { CellSnapshot, ColumnStash, RowSnapshot, RowStash, TableManager, movedIndex } from './TableManager';

export interface Command {
  execute(): Promise<void>;
  undo(): Promise<void>;
  readonly description: string;
  /** Ids of the rows this command changes (to refresh what is displayed). */
  readonly rowids: number[];
  /** It left the history (it can't be undone or redone any more): free what it keeps. */
  dispose?(): Promise<void>;
}

export class EditCellCommand implements Command {
  readonly description: string;
  /** The text to put back on undo, when given (setPreviousValue) */
  private previousValue: string | null = null;
  /** Otherwise the cell as it was, taken right before the first edit */
  private previous: CellSnapshot | null = null;

  /** Its column's id: found where it is now, columns inserted, moved or deleted since (see TableManager.columnId). */
  private readonly columnId: number;

  constructor(
    private readonly tableManager: TableManager,
    readonly tableName: string,
    readonly rowid: number,
    columnIndex: number,
    /** null: NULL itself (see TableManager.updateCell) */
    private readonly newValue: string | null
  ) {
    this.description = `Edit cell [${rowid}, ${columnIndex}]`;
    this.columnId = tableManager.columnId(tableName, columnIndex);
  }

  get columnIndex(): number {
    return this.tableManager.columnIndexOf(this.tableName, this.columnId);
  }

  get rowids(): number[] { return [this.rowid]; }

  setPreviousValue(value: string): void {
    this.previousValue = value;
  }

  async execute(): Promise<void> {
    if (this.previousValue === null && this.previous === null) {
      this.previous = await this.tableManager.cellSnapshot(this.tableName, this.rowid, this.columnIndex);
    }
    await this.tableManager.updateCell(this.tableName, this.rowid, this.columnIndex, this.newValue);
  }

  async undo(): Promise<void> {
    if (this.previous) {
      // Exactly as it was: its value, and the file's text where kept ("31/12/2024")
      await this.tableManager.restoreCell(this.tableName, this.rowid, this.columnIndex, this.previous);
      return;
    }
    await this.tableManager.updateCell(this.tableName, this.rowid, this.columnIndex, this.previousValue ?? '');
  }
}

/** Insert an empty row at the end (append) or above/below a given row. */
export class InsertRowCommand implements Command {
  readonly description = 'Insert row';
  private inserted: RowSnapshot | null = null;

  constructor(
    private readonly tableManager: TableManager,
    private readonly tableName: string,
    private readonly at?: { rowid: number; position: 'above' | 'below' }
  ) {}

  get rowids(): number[] { return this.inserted ? [this.inserted.id] : []; }

  async execute(): Promise<void> {
    if (this.inserted) {
      // Redo: same id and position as the first time
      await this.tableManager.restoreRows(this.tableName, [this.inserted]);
      return;
    }
    this.inserted = this.at
      ? await this.tableManager.addRowAt(this.tableName, this.at.rowid, this.at.position)
      : await this.tableManager.addRow(this.tableName);
  }

  async undo(): Promise<void> {
    if (this.inserted) {
      await this.tableManager.deleteRows(this.tableName, [this.inserted.id]);
    }
  }
}

/** Delete one or more rows; undo restores them with their id, position and values. */
export class DeleteRowsCommand implements Command {
  readonly description: string;
  /** The rows deleted, kept with their types (see TableManager.stashRows) */
  private stash: RowStash | null = null;

  constructor(
    private readonly tableManager: TableManager,
    private readonly tableName: string,
    readonly rowids: number[]
  ) {
    this.description = rowids.length === 1 ? `Delete row ${rowids[0]}` : `Delete ${rowids.length} rows`;
  }

  async execute(): Promise<void> {
    // A redo keeps the rows as they are now
    await this.dispose();
    this.stash = await this.tableManager.stashRows(this.tableName, this.rowids);
    await this.tableManager.deleteRows(this.tableName, this.rowids);
  }

  async undo(): Promise<void> {
    if (this.stash) { await this.tableManager.restoreStash(this.tableName, this.stash); }
  }

  async dispose(): Promise<void> {
    const stash = this.stash;
    this.stash = null;
    if (stash) { await this.tableManager.dropStash(stash); }
  }
}

/** Told where each column went after a column change (undefined: deleted), to move what refers to it. */
export type ColumnsMoved = (position: (old: number) => number | undefined) => void;

/** Insert an empty text column. */
export class InsertColumnCommand implements Command {
  readonly description: string;
  readonly rowids: number[] = [];
  private id: number | undefined;

  constructor(
    private readonly tableManager: TableManager, private readonly tableName: string,
    private readonly index: number, private readonly name: string, private readonly moved: ColumnsMoved = () => {}
  ) {
    this.description = `Insert column ${name}`;
  }

  async execute(): Promise<void> {
    this.id = await this.tableManager.insertColumn(this.tableName, this.index, this.name, this.id);
    this.moved(old => (old >= this.index ? old + 1 : old));
  }

  async undo(): Promise<void> {
    const stash = await this.tableManager.deleteColumn(this.tableName, this.tableManager.columnIndexOf(this.tableName, this.id!));
    await this.tableManager.dropColumnStash(stash);
    this.moved(old => (old === this.index ? undefined : old > this.index ? old - 1 : old));
  }
}

export class RenameColumnCommand implements Command {
  readonly description: string;
  readonly rowids: number[] = [];
  private readonly id: number;

  constructor(private readonly tableManager: TableManager, private readonly tableName: string, index: number, private readonly from: string, private readonly to: string) {
    this.description = `Rename column ${from} to ${to}`;
    this.id = tableManager.columnId(tableName, index);
  }

  async execute(): Promise<void> {
    await this.tableManager.renameColumn(this.tableName, this.tableManager.columnIndexOf(this.tableName, this.id), this.to);
  }

  async undo(): Promise<void> {
    await this.tableManager.renameColumn(this.tableName, this.tableManager.columnIndexOf(this.tableName, this.id), this.from);
  }
}

export class MoveColumnCommand implements Command {
  readonly description = 'Move column';
  readonly rowids: number[] = [];

  constructor(
    private readonly tableManager: TableManager, private readonly tableName: string,
    private readonly from: number, private readonly to: number, private readonly moved: ColumnsMoved = () => {}
  ) {}

  async execute(): Promise<void> {
    this.tableManager.moveColumn(this.tableName, this.from, this.to);
    this.moved(old => movedIndex(old, this.from, this.to));
  }

  async undo(): Promise<void> {
    this.tableManager.moveColumn(this.tableName, this.to, this.from);
    this.moved(old => movedIndex(old, this.to, this.from));
  }
}

/** Delete a column; undo puts it back with its values, id and place. */
export class DeleteColumnCommand implements Command {
  readonly description: string;
  readonly rowids: number[] = [];
  private stash: ColumnStash | null = null;

  constructor(
    private readonly tableManager: TableManager, private readonly tableName: string,
    private readonly index: number, private readonly moved: ColumnsMoved = () => {}
  ) {
    this.description = `Delete column ${index}`;
  }

  async execute(): Promise<void> {
    await this.dispose();
    this.stash = await this.tableManager.deleteColumn(this.tableName, this.index);
    this.moved(old => (old === this.index ? undefined : old > this.index ? old - 1 : old));
  }

  async undo(): Promise<void> {
    if (!this.stash) { return; }
    await this.tableManager.restoreColumn(this.tableName, this.index, this.stash);
    this.moved(old => (old >= this.index ? old + 1 : old));
  }

  async dispose(): Promise<void> {
    const stash = this.stash;
    this.stash = null;
    if (stash) { await this.tableManager.dropColumnStash(stash); }
  }
}

/**
 * Several commands as one (a paste: rows added, cells changed): undone
 * together, in reverse order.
 */
export class BatchCommand implements Command {
  constructor(readonly description: string, readonly commands: Command[]) {}

  get rowids(): number[] { return this.commands.flatMap(c => c.rowids); }

  async execute(): Promise<void> {
    const done: Command[] = [];
    try {
      for (const command of this.commands) { await command.execute(); done.push(command); }
    } catch (error) {
      for (const command of done.reverse()) { await command.undo(); }
      throw error;
    }
  }

  async undo(): Promise<void> {
    for (const command of [...this.commands].reverse()) { await command.undo(); }
  }

  async dispose(): Promise<void> {
    for (const command of this.commands) { await command.dispose?.(); }
  }
}

/**
 * A change of the file put back (see ChangesPanel): rows [at, at + remove)
 * of the table made the file's `rows` again — cells set as the file has
 * them, rows it had put back where they were, rows it hadn't deleted. Each
 * done with the commands above, one step to undo; a redo does them again.
 */
export class RevertChangeCommand implements Command {
  readonly description = 'Revert a change';
  private done: Command[] | null = null;

  constructor(
    private readonly tableManager: TableManager,
    private readonly tableName: string,
    private readonly plan: { at: number; remove: number; rows: (string | null)[][]; shown?: string[][] }
  ) {}

  get rowids(): number[] { return (this.done ?? []).flatMap(c => c.rowids); }

  /** Rows were added or removed by it (not only cells changed). */
  get movesRows(): boolean {
    return (this.done ?? []).some(c => c instanceof InsertRowCommand || c instanceof DeleteRowsCommand);
  }

  async execute(): Promise<void> {
    if (this.done) {
      for (const command of this.done) { await command.execute(); }
      return;
    }
    const { tableManager: tm, tableName: table, plan } = this;
    const done: Command[] = [];
    const run = async (command: Command) => { await command.execute(); done.push(command); };
    try {
      const ids = await tm.rowidsAt(table, plan.at, plan.at + plan.remove);
      const paired = Math.min(ids.length, plan.rows.length);
      for (let i = 0; i < paired; i++) {
        // A table's rows (shown): a NULL is told from an empty text; a CSV file's have no NULL
        const shown = plan.shown?.[i];
        const cells = await tm.rowCells(table, ids[i]);
        for (let c = 0; c < plan.rows[i].length; c++) {
          const want = plan.rows[i][c];
          const same = shown
            ? cells[c].text === shown[c] && cells[c].isNull === (want === null)
            : cells[c].text === want;
          if (!same) { await run(new EditCellCommand(tm, table, ids[i], c, want)); }
        }
      }
      // Rows the file had: put back where they were (above the row after the change, or at the end)
      if (plan.rows.length > paired) {
        const [next] = await tm.rowidsAt(table, plan.at + plan.remove, plan.at + plan.remove + 1);
        for (const row of plan.rows.slice(paired)) {
          const insert = new InsertRowCommand(tm, table, next !== undefined ? { rowid: next, position: 'above' } : undefined);
          await run(insert);
          const [id] = insert.rowids;
          for (let c = 0; c < row.length; c++) {
            // A new row is empty (NULL): a cell is set when it has a value (a CSV's: not '')
            if (row[c] !== null && (row[c] !== '' || plan.shown)) { await run(new EditCellCommand(tm, table, id, c, row[c])); }
          }
        }
      }
      // Rows it hadn't
      if (ids.length > paired) { await run(new DeleteRowsCommand(tm, table, ids.slice(paired))); }
    } catch (error) {
      for (const command of done.reverse()) { await command.undo(); }
      throw error;
    }
    // Not a step to undo that does nothing
    if (done.length === 0) { throw new Error('Nothing to put back: the table has these rows as the file does (Save writes them differently).'); }
    this.done = done;
  }

  async undo(): Promise<void> {
    for (const command of [...(this.done ?? [])].reverse()) { await command.undo(); }
  }

  async dispose(): Promise<void> {
    for (const command of this.done ?? []) { await command.dispose?.(); }
  }
}

/**
 * CommandHistory — maintains undo/redo stacks.
 */
export class CommandHistory {
  private undoStack: Command[] = [];
  private redoStack: Command[] = [];
  private readonly maxSize: number;
  /** Commands that left the history from its start (the oldest, past maxSize). */
  private dropped = 0;
  /** The position (see position) the file was saved at; -1: one it can't be at again. */
  private saved = 0;

  constructor(maxSize = 100) {
    this.maxSize = maxSize;
  }

  /** How many commands are done: undone ones count one less each, so undoing back to where it was saved is the same position. */
  private position(): number {
    return this.dropped + this.undoStack.length;
  }

  /** The table is as it was when saved (or loaded): every command since undone. */
  isAtSaved(): boolean {
    return this.saved === this.position();
  }

  /** The table was just saved: this is the state of the file. */
  markSaved(): void {
    this.saved = this.position();
  }

  async execute(command: Command): Promise<void> {
    await command.execute();
    this.push(command);
  }

  /** A command done already (outside the history): undone and redone from now on like the others. */
  record(command: Command): void {
    this.push(command);
  }

  private push(command: Command): void {
    // A new action: what was undone can't be redone any more — nor can the state saved among it be reached
    if (this.redoStack.length > 0 && this.saved > this.position()) { this.saved = -1; }
    this.undoStack.push(command);
    this.discard(this.redoStack);
    this.redoStack = [];
    if (this.undoStack.length > this.maxSize) {
      this.discard([this.undoStack.shift()!]);
      this.dropped++;
    }
  }

  async undo(): Promise<Command | null> {
    const command = this.undoStack.pop();
    if (!command) { return null; }
    await command.undo();
    this.redoStack.push(command);
    return command;
  }

  async redo(): Promise<Command | null> {
    const command = this.redoStack.pop();
    if (!command) { return null; }
    await command.execute();
    this.undoStack.push(command);
    return command;
  }

  canUndo(): boolean { return this.undoStack.length > 0; }
  canRedo(): boolean { return this.redoStack.length > 0; }
  clear(): void {
    this.discard([...this.undoStack, ...this.redoStack]);
    this.undoStack = [];
    this.redoStack = [];
    this.dropped = 0;
    this.saved = 0;
  }

  /** Commands that left the history free what they keep (best effort: e.g. after an engine restart nothing is left) */
  private discard(commands: Command[]): void {
    for (const command of commands) {
      command.dispose?.().catch(() => { /* best effort */ });
    }
  }
}
