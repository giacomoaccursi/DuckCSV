/**
 * Webview: paste (Cmd/Ctrl+V) — the clipboard's cells read, sent from the
 * selected cell; one value over a selection fills it.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';

let sent;

beforeEach(async () => {
  vi.resetModules();
  const dom = new JSDOM(`<body><div id="app">
    <div id="tableContainer"><div class="table-wrapper" style="height:400px;overflow:auto">
      <table id="csvTable"><thead id="tableHeader"></thead><tbody id="tableBody"></tbody></table>
    </div></div>
    <div id="loadingContainer"></div><span id="stats"></span><input id="searchInput" />
  </div></body>`, { pretendToBeVisual: true });
  global.window = dom.window;
  global.document = dom.window.document;
  global.HTMLElement = dom.window.HTMLElement;
  global.Event = dom.window.Event;
  global.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  sent = [];
  global.acquireVsCodeApi = () => ({ postMessage: (m) => sent.push(m), getState: () => undefined, setState: () => {} });
  await import('../../media/src/main.js');
  window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'dataPage', data: {
    headers: ['a', 'b', 'c'], columnTypes: ['VARCHAR', 'VARCHAR', 'VARCHAR'],
    rows: [['1', '2', '3'], ['4', '5', '6']], rowids: [0, 1],
    totalRows: 2, filteredRows: 2, delimiter: 'Semicolon', fileName: 'x.csv', fileSize: 9, tableName: 'x',
    sort: { columnIndex: -1, direction: 'none' }, filters: {}, searchTerm: '', isDirty: false,
  } } }));
});

function paste(text) {
  const event = new window.Event('paste', { bubbles: true, cancelable: true });
  event.clipboardData = { getData: () => text };
  document.body.dispatchEvent(event);
  return event;
}

async function selectCell(row, col) {
  const { selectCell: select } = await import('../../media/src/ui/selection.js');
  select(row, col);
}

describe('parseClipboard', () => {
  it("Excel's tabs, a table's delimiter, quoted cells", async () => {
    const { parseClipboard } = await import('../../media/src/ui/paste.js');
    expect(parseClipboard('1\t2\r\n3\t4\r\n', ';')).toEqual([['1', '2'], ['3', '4']]);
    expect(parseClipboard('a;"b;c"\n"line\nbreak";"say ""hi"""', ';')).toEqual([['a', 'b;c'], ['line\nbreak', 'say "hi"']]);
    expect(parseClipboard('only', ';')).toEqual([['only']]);
    expect(parseClipboard('x\t\ty', ';')).toEqual([['x', '', 'y']]);
  });
});

describe('paste', () => {
  it('sends the cells from the selected one', async () => {
    await selectCell(1, 1);
    const event = paste('7\t8\n9\t10\n');
    expect(event.defaultPrevented).toBe(true);
    expect(sent.at(-1)).toEqual({ type: 'pasteCells', startRow: 1, startCol: 1, rows: [['7', '8'], ['9', '10']] });
  });

  it("leaves out the column names of this table's own copy", async () => {
    await selectCell(0, 0);
    paste('a;b\n1;2\n');
    expect(sent.at(-1).rows).toEqual([['1', '2']]);
  });

  it('one value over a selection fills it', async () => {
    const { handleCellClick } = await import('../../media/src/ui/selection.js');
    await selectCell(0, 0);
    // Shift-click extends the selection to row 1, column 2
    const td = document.createElement('td');
    td.className = 'editable-cell';
    td.dataset.rowIndex = '1';
    td.dataset.columnIndex = '2';
    const tr = document.createElement('tr');
    tr.dataset.rowIndex = '1';
    tr.appendChild(td);
    handleCellClick({ target: td, shiftKey: true, metaKey: false, ctrlKey: false, preventDefault() {} });
    paste('x');
    expect(sent.at(-1)).toMatchObject({ rows: [['x']], fill: { rows: 2, cols: 3 } });
  });

  it('nothing without a selection, nor in a text field', async () => {
    const before = sent.length;
    paste('1');
    const input = document.getElementById('searchInput');
    await selectCell(0, 0);
    const event = new window.Event('paste', { bubbles: true, cancelable: true });
    event.clipboardData = { getData: () => '1' };
    input.dispatchEvent(event);
    expect(sent.slice(before).filter(m => m.type === 'pasteCells')).toEqual([]);
  });
});
