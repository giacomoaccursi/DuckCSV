/**
 * Column resize via drag on header border.
 */

import { dom } from '../core/dom.js';
import { setColumnWidth } from './column-widths.js';
import { cellText } from './renderer.js';
import { getDataWindow } from '../data/data-page.js';

let resizeState = null;

/** The header of the column whose border `handle` is (in the header, or in the letters above it). */
function columnHeader(handle) {
  const th = handle.parentElement;
  if (!th.classList.contains('column-select-cell')) { return th; }
  return dom.tableHeader.querySelector(`tr:last-child th[data-column-index="${th.dataset.columnIndex}"]`) || th;
}

/** The width the table takes, with the room left after its last column (see setWidth). */
function tableSpan(table) {
  return table ? table.offsetWidth + (parseFloat(table.style.marginRight) || 0) : 0;
}

export function initResize(e) {
  e.preventDefault();
  e.stopPropagation();

  const th = columnHeader(e.target);
  const wrapper = document.querySelector('.table-wrapper');
  const table = th.closest('table');

  resizeState = {
    th,
    wrapper,
    table,
    startX: e.pageX,
    startWidth: th.offsetWidth,
    span: tableSpan(table),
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
  setWidth({ th, wrapper, table, span }, startWidth + (e.pageX - startX));
}

/** Make a column `width` px wide (at least 40); `span`: the width its table took before. */
function setWidth({ th, wrapper, table, span }, width) {
  const widthStr = Math.max(40, width) + 'px';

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

/**
 * Double-click on a column's border: the column as wide as its longest value,
 * or as its header with its buttons. Among the rows loaded (those far from
 * the ones looked at are not here), and at most as wide as the view: a value
 * can be thousands of pixels long.
 */
export function autoFitColumn(e) {
  const th = columnHeader(e.target);
  const index = Number(th.dataset.columnIndex);
  const wrapper = document.querySelector('.table-wrapper');
  const table = th.closest('table');
  const rowNumbers = dom.tableHeader.querySelector('tr:last-child .row-number-header')?.offsetWidth || 0;
  const widest = Math.max(headerWidth(th), valuesWidth(index));
  setWidth({ th, wrapper, table, span: tableSpan(table) }, Math.min(Math.ceil(widest), wrapper.clientWidth - rowNumbers));
}

/** Padding and border on the right of `el`, and on both its sides. */
function sides(el) {
  const style = getComputedStyle(el);
  const px = (name) => parseFloat(style[name]) || 0;
  const right = px('paddingRight') + px('borderRightWidth');
  return { right, both: right + px('paddingLeft') + px('borderLeftWidth'), style };
}

/** The width a header needs: up to its last button. */
function headerWidth(th) {
  const last = th.querySelector('.profile-btn');
  return last ? last.getBoundingClientRect().right - th.getBoundingClientRect().left + sides(th).right : 0;
}

/** The width the longest value loaded of column `index` needs, measured without drawing it. */
function valuesWidth(index) {
  const td = dom.tableBody.querySelector(`td[data-column-index="${index}"]`);
  const dw = getDataWindow();
  if (!td || !dw) { return 0; }
  const { both, style } = sides(td);
  const pen = document.createElement('canvas').getContext('2d');
  pen.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  let widest = 0;
  dw.forEachLoaded((row, values) => {
    // Line breaks and runs of spaces show as one space
    const text = cellText(dw, row, index, values[index] || '').shown.trim().replace(/\s+/g, ' ');
    if (text) { widest = Math.max(widest, pen.measureText(text).width); }
  });
  // A pixel more: drawn a fraction wider than measured, the value would end with …
  return widest + both + 1;
}
