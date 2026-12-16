/**
 * Paste (Cmd/Ctrl+V): cells copied from Excel (tab-separated), from another
 * table or from this one, written from the selected cell on — one value
 * over a selection fills it. The extension writes them (see
 * CsvPreviewPanel.handlePaste) and sends the rows again.
 */

import { sendMessage } from '../core/messaging.js';
import { state } from '../core/state.js';
import { getSelection, getDelimiterChar } from './selection.js';
import { isEditing } from './editing.js';

/**
 * Rows of cells in copied text: separated by tabs (Excel, spreadsheets) or,
 * without any, by `delimiter`; a quoted cell may hold separators, line
 * breaks and "" for a quote. The last line break ends the last row.
 */
export function parseClipboard(text, delimiter) {
  const separator = text.includes('\t') ? '\t' : delimiter;
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') { quoted = false; } else { cell += ch; }
    } else if (ch === '"' && cell === '') {
      quoted = true;
    } else if (ch === separator) {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') { i++; }
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell !== '' || row.length > 0) { row.push(cell); rows.push(row); }
  return rows;
}

export function bindPaste() {
  document.addEventListener('paste', (e) => {
    const tag = e.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || e.target?.isContentEditable) { return; }
    if (document.body.dataset.readonly || ['tree', 'grid'].includes(document.body.dataset.jsonView) || isEditing()) { return; }
    const selection = getSelection();
    const text = e.clipboardData?.getData('text/plain');
    if (!selection || !text) { return; }
    e.preventDefault();
    let rows = parseClipboard(text, getDelimiterChar(state.delimiter));
    const startRow = Math.min(selection.startRow, selection.endRow);
    const startCol = Math.min(selection.startCol, selection.endCol);
    // Copied from a table with its column names first (this one's copy): the names are not cells
    const names = state.headers.slice(startCol, startCol + (rows[0]?.length ?? 0));
    if (rows.length > 1 && rows[0].length > 1 && rows[0].every((name, i) => name === names[i])) { rows = rows.slice(1); }
    if (rows.length === 0) { return; }
    const message = { type: 'pasteCells', startRow, startCol, rows };
    const height = Math.abs(selection.endRow - selection.startRow) + 1;
    const width = Math.abs(selection.endCol - selection.startCol) + 1;
    if (rows.length === 1 && rows[0].length === 1 && height * width > 1) { message.fill = { rows: height, cols: width }; }
    sendMessage(message);
  });
}
