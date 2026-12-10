/**
 * Column resize via drag on header border.
 */

import { dom } from '../core/dom.js';
import { setColumnWidth } from './column-widths.js';

let resizeState = null;

export function initResize(e) {
  e.preventDefault();
  e.stopPropagation();

  let th = e.target.parentElement;

  // If resize started from letter row, find the corresponding sortable-header below
  if (th.classList.contains('column-select-cell')) {
    const colIdx = th.dataset.columnIndex;
    const headerRow = dom.tableHeader.querySelector('tr:last-child');
    if (headerRow && colIdx !== undefined) {
      th = headerRow.querySelector(`th[data-column-index="${colIdx}"]`) || th;
    }
  }

  const wrapper = document.querySelector('.table-wrapper');
  const table = th.closest('table');

  resizeState = {
    th,
    wrapper,
    table,
    startX: e.pageX,
    startWidth: th.offsetWidth,
    // The width the table takes, with the room left after its last column (see onMove)
    span: table ? table.offsetWidth + (parseFloat(table.style.marginRight) || 0) : 0,
  };

  document.body.classList.add('resizing');
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onEnd);
}

function onMove(e) {
  if (!resizeState) { return; }
  // No button pressed: it was released outside the window (no mouseup came)
  if (e.buttons === 0) { onEnd(); return; }

  const { th, wrapper, table, startX, startWidth, span } = resizeState;
  const newWidth = Math.max(40, startWidth + (e.pageX - startX));
  const widthStr = newWidth + 'px';

  // Save scroll position before layout change
  const scrollLeft = wrapper ? wrapper.scrollLeft : 0;

  th.style.width = widthStr;
  th.style.minWidth = widthStr;
  th.style.maxWidth = widthStr;

  const colIdx = th.dataset.columnIndex;
  if (colIdx !== undefined) {
    setColumnWidth(Number(colIdx), widthStr);

    // Update letter row cell
    const letterCell = dom.tableHeader.querySelector(`.column-select-row th[data-column-index="${colIdx}"]`);
    if (letterCell) {
      letterCell.style.width = widthStr;
      letterCell.style.minWidth = widthStr;
      letterCell.style.maxWidth = widthStr;
    }

    // Update body cells
    const cells = dom.tableBody.querySelectorAll(`td[data-column-index="${colIdx}"]`);
    cells.forEach(td => {
      td.style.width = widthStr;
      td.style.minWidth = widthStr;
      td.style.maxWidth = widthStr;
    });
  }

  // A column shrunk makes the table narrower: scrolled to its right end, the
  // browser brought the scroll position back with it, and the columns on the
  // left moved right instead of the border following the pointer. The table
  // keeps the width it took (room after its last column) until it is wider.
  if (table) {
    table.style.marginRight = Math.max(0, span - table.offsetWidth) + 'px';
  }

  // Restore scroll position to prevent visual shift
  if (wrapper) {
    wrapper.scrollLeft = scrollLeft;
  }
}

function onEnd() {
  resizeState = null;
  document.body.classList.remove('resizing');
  document.removeEventListener('mousemove', onMove);
  document.removeEventListener('mouseup', onEnd);
}
