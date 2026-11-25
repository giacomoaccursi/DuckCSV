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

import { RowSnapshot, TableManager } from './TableManager';

export interface Command {
  execute(): Promise<void>;
  undo(): Promise<void>;
  readonly description: string;
  /** Ids of the rows this command changes (to refresh what is displayed). */
  readonly rowids: number[];
}

export class EditCellCommand implements Command {
  readonly description: string;
  private previousValue: string = '';

  constructor(
    private readonly tableManager: TableManager,
    private readonly tableName: string,
    private readonly rowid: number,
    private readonly columnIndex: number,
    private readonly newValue: string
  ) {
    this.description = `Edit cell [${rowid}, ${columnIndex}]`;
  }

  get rowids(): number[] { return [this.rowid]; }

  setPreviousValue(value: string): void {
    this.previousValue = value;
  }

  async execute(): Promise<void> {
    await this.tableManager.updateCell(this.tableName, this.rowid, this.columnIndex, this.newValue);
  }

  async undo(): Promise<void> {
    await this.tableManager.updateCell(this.tableName, this.rowid, this.columnIndex, this.previousValue);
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

  getInsertedRowid(): number { return this.inserted?.id ?? -1; }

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
  private deleted: RowSnapshot[] = [];

  constructor(
    private readonly tableManager: TableManager,
    private readonly tableName: string,
    readonly rowids: number[]
  ) {
    this.description = rowids.length === 1 ? `Delete row ${rowids[0]}` : `Delete ${rowids.length} rows`;
  }

  async execute(): Promise<void> {
    this.deleted = await this.tableManager.snapshotRows(this.tableName, this.rowids);
    await this.tableManager.deleteRows(this.tableName, this.rowids);
  }

  async undo(): Promise<void> {
    await this.tableManager.restoreRows(this.tableName, this.deleted);
  }
}

/**
 * CommandHistory — maintains undo/redo stacks.
 */
export class CommandHistory {
  private undoStack: Command[] = [];
  private redoStack: Command[] = [];
  private readonly maxSize: number;

  constructor(maxSize = 100) {
    this.maxSize = maxSize;
  }

  async execute(command: Command): Promise<void> {
    await command.execute();
    this.undoStack.push(command);
    this.redoStack = []; // Clear redo on new action
    if (this.undoStack.length > this.maxSize) {
      this.undoStack.shift();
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
  clear(): void { this.undoStack = []; this.redoStack = []; }
}
