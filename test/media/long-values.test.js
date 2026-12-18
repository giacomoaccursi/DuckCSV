/**
 * Webview: long values. A page carries at most CELL_TEXT_LIMIT characters of
 * a cell (one more means "there is more") and the JSON of nested values only
 * while it is small. The grid shows the start with …; the inspector, editing
 * and copying always use the whole value, read from the extension.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { CELL_TEXT_LIMIT } from '../../media/src/core/constants.js';

describe('Long values in the grid', () => {
  let mods;
  let sent;

  beforeEach(async () => {
    vi.resetModules();
    const dom = new JSDOM(`
      <div id="app">
        <div id="tableContainer"><div class="table-wrapper" style="height:400px;overflow:auto">
          <table><thead id="tableHeader"></thead><tbody id="tableBody"></tbody></table>
        </div></div>
        <div id="loadingContainer"></div><span id="stats"></span><input id="searchInput" />
      </div>`, { pretendToBeVisual: true });
    global.window = dom.window;
    global.document = dom.window.document;
    global.HTMLElement = dom.window.HTMLElement;
    global.Event = dom.window.Event;
    global.requestAnimationFrame = (cb) => setTimeout(cb, 0);
    sent = [];
    global.acquireVsCodeApi = () => ({ postMessage: (m) => sent.push(m), getState: () => undefined, setState: () => {} });
    mods = {
      dataPage: await import('../../media/src/data/data-page.js'),
      renderer: await import('../../media/src/ui/renderer.js'),
      cells: await import('../../media/src/ui/nested-cells.js'),
      inspector: await import('../../media/src/ui/inspector.js'),
      editing: await import('../../media/src/ui/editing.js'),
      selection: await import('../../media/src/ui/selection.js'),
    };
  });

  // As the extension sends it: one character more than the limit
  const LONG = 'a'.repeat(CELL_TEXT_LIMIT + 1);
  const BIG_MAP = '{request={"body": ...}}'.padEnd(CELL_TEXT_LIMIT + 1, 'x');
  function show(extra = {}) {
    mods.dataPage.applyDataPage({
      headers: ['id', 'note', 'payload'],
      columnTypes: ['INTEGER', 'VARCHAR', 'MAP(VARCHAR, VARCHAR)'],
      rows: [['1', LONG, BIG_MAP], ['2', 'short', '{k=v}'], ['3', '', '']],
      rowids: [10, 11, 12],
      // a large map's JSON doesn't come with the page
      nested: { 2: ['', '{"k":"v"}', ''] },
      totalRows: 3, filteredRows: 3, delimiter: 'Semicolon', fileName: 'big.parquet', fileSize: 0, tableName: 'big',
      sort: { columnIndex: -1, direction: 'none' }, filters: {}, searchTerm: '', isDirty: false, ...extra,
    }, { setOriginalHeaders: true });
    mods.renderer.renderHeader();
    mods.renderer.renderRows();
  }
  const cell = (rowid, col) => document.querySelector(`td.editable-cell[data-rowid="${rowid}"][data-column-index="${col}"]`);
  const buttons = () => [...document.querySelectorAll('.nested-inspector button')];

  it('a shortened cell shows its start with …, is marked, and opens rather than edits', () => {
    show();
    const td = cell(10, 1);
    expect(td.textContent).toBe('a'.repeat(CELL_TEXT_LIMIT) + '…');
    expect(td.dataset.truncated).toBe('1');
    expect(td.title).toBe('Double-click to see the whole value');
    expect(mods.cells.isNestedCell(td)).toBe(true);
    // never edited inline: the editor would hold only the start
    expect(mods.editing.startCellEdit(td)).toBe(false);
    expect(document.querySelector('td textarea, td input')).toBeNull();
    // a short cell is as before
    expect(cell(11, 1).textContent).toBe('short');
    expect(cell(11, 1).dataset.truncated).toBeUndefined();
    expect(mods.cells.isNestedCell(cell(11, 1))).toBe(false);
  });

  it('a value exactly at the limit is not shortened', () => {
    show({ rows: [['1', 'b'.repeat(CELL_TEXT_LIMIT), '']], rowids: [10], nested: { 2: [''] }, totalRows: 1, filteredRows: 1 });
    expect(cell(10, 1).textContent).toBe('b'.repeat(CELL_TEXT_LIMIT));
    expect(cell(10, 1).dataset.truncated).toBeUndefined();
  });

  it('a nested value whose JSON did not come with the page is still a nested cell; NULL is not', () => {
    show();
    expect(cell(10, 2).classList.contains('nested-cell')).toBe(true);
    expect(cell(11, 2).classList.contains('nested-cell')).toBe(true);
    expect(cell(11, 2).textContent).toBe('{k: "v"}');
    expect(cell(12, 2).classList.contains('nested-cell')).toBe(false);
  });

  it('the inspector asks for the whole text, then shows it; Edit saves the whole value', () => {
    show();
    expect(mods.cells.inspectCell(cell(10, 1), { canEdit: true })).toBe(true);
    expect(sent.at(-1)).toEqual({ type: 'cellValue', rowid: 10, columnIndex: 1 });
    expect(document.querySelector('.nested-inspector')).toBeNull();

    const whole = 'a'.repeat(60000) + ' the end';
    mods.cells.onCellValue({ rowid: 10, columnIndex: 1, text: whole });
    const panel = document.querySelector('.text-inspector');
    expect(panel.querySelector('.text-inspector-value').textContent).toBe(whole);
    expect(panel.querySelector('.nested-inspector-type').textContent).toMatch(/VARCHAR · 60,008 characters/);

    buttons().find(b => b.textContent === 'Copy').click();
    expect(sent.at(-1)).toEqual({ type: 'copyToClipboard', text: whole });

    buttons().find(b => b.textContent === 'Edit').click();
    const textarea = panel.querySelector('textarea');
    expect(textarea.value).toBe(whole);
    textarea.value = whole + '!';
    buttons().find(b => b.textContent === 'Save').click();
    expect(sent.at(-1)).toEqual({ type: 'editCell', rowid: 10, columnIndex: 1, value: whole + '!' });
    expect(document.querySelector('.nested-inspector')).toBeNull();
  });

  it('without edits allowed (workspace) the whole text has no Edit', () => {
    show();
    mods.cells.inspectCell(cell(10, 1), { canEdit: false });
    mods.cells.onCellValue({ rowid: 10, columnIndex: 1, text: 'whole' });
    expect(buttons().map(b => b.textContent)).not.toContain('Edit');
  });

  it('a large nested value: its JSON is asked for, then shown as a tree', () => {
    show();
    mods.cells.inspectCell(cell(10, 2), { canEdit: true });
    expect(sent.at(-1)).toEqual({ type: 'cellValue', rowid: 10, columnIndex: 2 });
    mods.cells.onCellValue({ rowid: 10, columnIndex: 2, text: BIG_MAP, json: '{"request":"{\\"body\\": 1}"}' });
    const panel = document.querySelector('.nested-inspector');
    expect([...panel.querySelectorAll('.nested-key')].map(k => k.textContent)).toEqual(['request: ']);
    expect(buttons().map(b => b.textContent)).toContain('Edit as JSON');
  });

  it('a small nested value opens at once, without asking', () => {
    show();
    mods.cells.inspectCell(cell(11, 2), { canEdit: true });
    expect(sent.filter(m => m.type === 'cellValue')).toEqual([]);
    expect(document.querySelector('.nested-inspector')).not.toBeNull();
  });

  it("a JSON file's table: even a small nested value is asked for (the page's is DuckDB's, with keys its item hasn't got)", () => {
    show({ nestedOnDemand: true });
    mods.cells.inspectCell(cell(11, 2), { canEdit: true });
    expect(sent.at(-1)).toEqual({ type: 'cellValue', rowid: 11, columnIndex: 2 });
    expect(document.querySelector('.nested-inspector')).toBeNull();
    mods.cells.onCellValue({ rowid: 11, columnIndex: 2, text: '{"k": "v"}', json: '{"k": "v"}' });
    expect(document.querySelector('.nested-inspector')).not.toBeNull();
  });

  it('an answer nobody asked for (or a second one) opens nothing', () => {
    show();
    mods.cells.onCellValue({ rowid: 10, columnIndex: 1, text: 'x' });
    expect(document.querySelector('.nested-inspector')).toBeNull();
    mods.cells.inspectCell(cell(10, 1), { canEdit: true });
    mods.cells.onCellValue({ rowid: 10, columnIndex: 1, text: 'x' });
    mods.inspector.closeInspector();
    mods.cells.onCellValue({ rowid: 10, columnIndex: 1, text: 'x' });
    expect(document.querySelector('.nested-inspector')).toBeNull();
  });

  it('an answer arriving after other columns are shown (a query run or cleared) opens nothing', () => {
    show();
    mods.cells.inspectCell(cell(10, 2), { canEdit: true }); // a large value: asked for
    // ...meanwhile a query's result is shown: column 2 is something else there
    show({ headers: ['note', 'id', 'other'], isQueryResult: true });
    mods.cells.onCellValue({ rowid: 10, columnIndex: 2, text: BIG_MAP, json: '{"request":"{\\"body\\": 1}"}' });
    expect(document.querySelector('.nested-inspector')).toBeNull();
  });

  it('the same columns sorted meanwhile: the answer still opens (it is that row\'s value)', () => {
    show();
    mods.cells.inspectCell(cell(10, 2), { canEdit: true });
    show({ sort: { columnIndex: 0, direction: 'desc' } });
    mods.cells.onCellValue({ rowid: 10, columnIndex: 2, text: BIG_MAP, json: '{"request":"{\\"body\\": 1}"}' });
    expect(document.querySelector('.nested-inspector')).not.toBeNull();
  });

  function copy(fromRow, fromCol, toRow, toCol) {
    mods.selection.selectCell(fromRow, fromCol);
    Object.assign(mods.selection.getSelection(), { endRow: toRow, endCol: toCol });
    mods.selection.handleCopyShortcut({ preventDefault() {}, target: document.body, key: 'c', metaKey: true, ctrlKey: true });
    return sent.at(-1);
  }

  it('copying a shortened cell asks the extension to copy it whole', () => {
    show();
    expect(copy(0, 1, 0, 1)).toEqual({ type: 'copyCells', rowids: [10], columns: [1], header: false, delimiter: ';' });
  });

  it('copying a range with a shortened cell copies it whole, with the header', () => {
    show();
    expect(copy(0, 0, 1, 2)).toEqual({ type: 'copyCells', rowids: [10, 11], columns: [0, 1, 2], header: true, delimiter: ';' });
  });

  it('a value with a line break of any kind is quoted when copied (pasted, it would split the row)', () => {
    show({ rows: [['1', 'a\rb', ''], ['2', 'c\r\nd', ''], ['3', 'plain', '']], rowids: [10, 11, 12], nested: { 2: ['', '', ''] }, totalRows: 3, filteredRows: 3 });
    const m = copy(0, 1, 2, 1);
    expect(m.type).toBe('copyToClipboard');
    expect(m.text).toBe('note\n"a\rb"\n"c\r\nd"\nplain');
  });

  it('copying short cells is done here, as before', () => {
    show();
    const m = copy(1, 1, 1, 1);
    expect(m.type).toBe('copyToClipboard');
    expect(m.text).toContain('short');
  });

  it('tables with slow rows come in smaller blocks: the next block is asked for with that size', () => {
    const rows = Array.from({ length: 100 }, (_, i) => [String(i), 'n', '']);
    show({ rows, rowids: rows.map((_, i) => i), nested: { 2: rows.map(() => '') }, totalRows: 5000, filteredRows: 5000, pageSize: 100 });
    const dw = mods.dataPage.getDataWindow();
    expect(dw.getRow(99)).toEqual(['99', 'n', '']);
    sent.length = 0;
    expect(dw.getRow(100)).toBeNull(); // the next block
    expect(sent.filter(m => m.type === 'fetchPage').map(m => [m.offset, m.limit])).toEqual([[100, 100]]);
    mods.dataPage.onPageDataReceived({ offset: 100, rows: [['100', 'n', '']], rowids: [100] });
    expect(dw.getRow(100)).toEqual(['100', 'n', '']);
  });

  it('without a page size, blocks are as before (BLOCK_SIZE)', async () => {
    const { BLOCK_SIZE } = await import('../../media/src/core/constants.js');
    show({ totalRows: 5000, filteredRows: 5000 });
    sent.length = 0;
    mods.dataPage.getDataWindow().getRow(BLOCK_SIZE);
    expect(sent.filter(m => m.type === 'fetchPage').map(m => [m.offset, m.limit])).toEqual([[BLOCK_SIZE, BLOCK_SIZE]]);
  });

  it('a confirmed edit of a long value keeps it shortened in the grid', () => {
    show();
    mods.editing.onCellEditConfirm({ rowid: 10, columnIndex: 1, value: 'c'.repeat(5000) });
    mods.renderer.renderRows();
    expect(cell(10, 1).textContent).toBe('c'.repeat(CELL_TEXT_LIMIT) + '…');
    expect(cell(10, 1).dataset.truncated).toBe('1');
  });
});
