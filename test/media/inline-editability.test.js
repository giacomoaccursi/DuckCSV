/**
 * Webview: cells of inline query result columns that can't be edited.
 *
 * Drives the real data-page/renderer/editing modules in jsdom with the payload
 * the extension sends (editableColumns), and checks that:
 *  - non-editable cells are marked and explain why,
 *  - double-click/Enter can't start editing them (no input, no message sent),
 *  - editable cells still edit normally,
 *  - a rejected edit puts the original value back (DOM + data cache),
 *  - table mode (no editableColumns) keeps every column editable.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

const HTML = `
  <div id="app">
    <div class="table-wrapper" style="height:400px;overflow:auto">
      <table><thead id="tableHeader"></thead><tbody id="tableBody"></tbody></table>
    </div>
    <span id="stats"></span><input id="searchInput" />
  </div>`;

describe('Inline query result editability (webview)', () => {
  let sent;
  let mods;

  beforeEach(async () => {
    vi.resetModules();
    const dom = new JSDOM(HTML, { pretendToBeVisual: true });
    global.window = dom.window;
    global.document = dom.window.document;
    global.HTMLElement = dom.window.HTMLElement;
    global.Event = dom.window.Event;
    global.requestAnimationFrame = (cb) => setTimeout(cb, 0);
    sent = [];
    global.acquireVsCodeApi = () => ({ postMessage: (m) => sent.push(m), getState: () => undefined, setState: () => {} });

    const dataPage = await import('../../media/src/data/data-page.js');
    const renderer = await import('../../media/src/ui/renderer.js');
    const editing = await import('../../media/src/ui/editing.js');
    const state = await import('../../media/src/core/state.js');
    mods = { dataPage, renderer, editing, state };
  });

  function show(payload) {
    mods.dataPage.applyDataPage({
      headers: ['shout', 'name'],
      columnTypes: ['VARCHAR', 'VARCHAR'],
      rows: [['ALICE', 'Alice'], ['BOB', 'Bob']],
      rowids: [10, 11],
      totalRows: 2, filteredRows: 2, delimiter: 'Comma', fileName: 'people.csv', fileSize: 0,
      sort: { columnIndex: -1, direction: 'none' }, filters: {}, searchTerm: '', isDirty: false,
      ...payload,
    });
    mods.renderer.renderHeader();
    mods.renderer.renderRows();
  }

  const cell = (rowid, col) => document.querySelector(`td.editable-cell[data-rowid="${rowid}"][data-column-index="${col}"]`);

  it('marks non-editable columns and explains why', () => {
    show({ isQueryResult: true, editableColumns: [false, true] });
    expect(cell(10, 0).classList.contains('readonly-cell')).toBe(true);
    expect(cell(10, 0).title).toMatch(/can't be edited/);
    expect(cell(10, 1).classList.contains('readonly-cell')).toBe(false);
    expect(cell(10, 1).title).toBe('Double-click to edit');
  });

  it('does not start editing a non-editable cell', () => {
    show({ isQueryResult: true, editableColumns: [false, true] });
    expect(mods.editing.startCellEdit(cell(10, 0))).toBe(false);
    expect(cell(10, 0).querySelector('input')).toBeNull();
    expect(mods.editing.isEditing()).toBe(false);
    expect(sent.filter(m => m.type === 'editCell')).toEqual([]);
  });

  it('edits an editable cell of the result normally', () => {
    show({ isQueryResult: true, editableColumns: [false, true] });
    mods.editing.startCellEdit(cell(11, 1));
    const input = cell(11, 1).querySelector('input');
    expect(input).not.toBeNull();
    input.value = 'Robert';
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter' }));
    expect(sent.filter(m => m.type === 'editCell')).toEqual([{ type: 'editCell', rowid: 11, columnIndex: 1, value: 'Robert' }]);
  });

  it('a rejected edit puts the original value back', () => {
    show({ isQueryResult: true, editableColumns: [false, true] });
    mods.editing.startCellEdit(cell(11, 1));
    const input = cell(11, 1).querySelector('input');
    input.value = 'Robert';
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter' }));
    expect(cell(11, 1).textContent).toBe('Robert'); // optimistic

    mods.editing.onCellEditRejected({ rowid: 11, columnIndex: 1, value: 'Bob' });

    expect(cell(11, 1).textContent).toBe('Bob');
    expect(cell(11, 1).dataset.fullText).toBe('Bob');
    // The data cache too (what is shown after scrolling away and back)
    expect(mods.dataPage.getDataWindow().getRow(1)[1]).toBe('Bob');
  });

  it('a whole read-only result marks every column', () => {
    show({ isQueryResult: true, editableColumns: [false, false] });
    expect([0, 1].every(c => cell(10, c).classList.contains('readonly-cell'))).toBe(true);
    expect(mods.editing.startCellEdit(cell(10, 1))).toBe(false);
  });

  it('table mode keeps every column editable', () => {
    show({});
    expect(mods.state.state.editableColumns).toBeNull();
    expect([0, 1].some(c => cell(10, c).classList.contains('readonly-cell'))).toBe(false);
    mods.editing.startCellEdit(cell(10, 0));
    expect(cell(10, 0).querySelector('input')).not.toBeNull();
  });

  it('going back from a query result to the table clears the restriction', () => {
    show({ isQueryResult: true, editableColumns: [false, false] });
    show({});
    expect(cell(10, 0).classList.contains('readonly-cell')).toBe(false);
    expect(mods.state.isColumnEditable(0)).toBe(true);
  });
});
