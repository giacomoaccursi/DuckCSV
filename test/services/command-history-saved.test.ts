/**
 * CommandHistory remembers where the file was saved: the table is as saved
 * when every command since is undone — however many, in any order of undo
 * and redo — and not when the saved state can no longer be reached.
 */

import { describe, it, expect } from 'vitest';
import { Command, CommandHistory } from '../../src/services/CommandHistory';

const command = (): Command => ({ description: 'c', rowids: [], execute: async () => {}, undo: async () => {} } as unknown as Command);

describe('CommandHistory: the state saved', () => {
  it('loaded: at the saved state; a command moves away, its undo comes back, its redo goes again', async () => {
    const history = new CommandHistory();
    expect(history.isAtSaved()).toBe(true);
    await history.execute(command());
    expect(history.isAtSaved()).toBe(false);
    await history.undo();
    expect(history.isAtSaved()).toBe(true);
    await history.redo();
    expect(history.isAtSaved()).toBe(false);
  });

  it('saved after some commands: back at that state by undoing and redoing around it', async () => {
    const history = new CommandHistory();
    await history.execute(command());
    await history.execute(command());
    history.markSaved();
    expect(history.isAtSaved()).toBe(true);
    await history.undo();
    expect(history.isAtSaved()).toBe(false);
    await history.undo();
    expect(history.isAtSaved()).toBe(false);
    await history.redo();
    await history.redo();
    expect(history.isAtSaved()).toBe(true);
  });

  it('a new command after undoing past the saved state: that state is gone for good', async () => {
    const history = new CommandHistory();
    await history.execute(command());
    await history.execute(command());
    history.markSaved();
    await history.undo();
    await history.execute(command());
    // One command done again, as at the save before it: not the same state
    expect(history.isAtSaved()).toBe(false);
    await history.execute(command());
    expect(history.isAtSaved()).toBe(false);
    await history.undo();
    await history.undo();
    expect(history.isAtSaved()).toBe(false);
    // A save makes the state now the saved one again
    history.markSaved();
    expect(history.isAtSaved()).toBe(true);
  });

  it('a command done outside (record) counts too; clear starts again at the saved state', async () => {
    const history = new CommandHistory();
    history.record(command());
    expect(history.isAtSaved()).toBe(false);
    history.clear();
    expect(history.isAtSaved()).toBe(true);
  });

  it('the saved state dropped off the history (past its size): never at it again until saved', async () => {
    const history = new CommandHistory(2);
    for (let i = 0; i < 3; i++) { await history.execute(command()); }
    expect(history.isAtSaved()).toBe(false);
    while (history.canUndo()) { await history.undo(); }
    // Every command it holds undone, but the oldest one dropped is not
    expect(history.isAtSaved()).toBe(false);
  });

  it('saved at the end of a history that had dropped commands: still found by undo and redo', async () => {
    const history = new CommandHistory(2);
    for (let i = 0; i < 4; i++) { await history.execute(command()); }
    history.markSaved();
    await history.undo();
    expect(history.isAtSaved()).toBe(false);
    await history.redo();
    expect(history.isAtSaved()).toBe(true);
  });
});
