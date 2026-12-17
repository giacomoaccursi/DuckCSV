/**
 * The changes view of a Parquet file (see changes-main.js): rows of cells
 * under the columns' names. Side by side each side has its own columns;
 * unified, the new file's, then those removed. A row changed marks the
 * cells that differ from the row facing it; "Only changed columns" keeps
 * those, the columns added and removed, and the first (to tell rows apart).
 */

/** A NULL cell (see tableDiff.NULL_CELL). */
export const NULL_CELL = '';
/** Characters of a cell's text read (see tableDiff.CELL_TEXT): longer, it was cut. */
const CELL_TEXT = 500;

/**
 * The columns shown: `{ a, b }` side by side, `{ all }` unified; each
 * `{ name, type, state }` (state: 'added', 'removed', 'retyped' (with
 * the types it `was` and is `now`), 'changed' or '').
 */
export function tableColumns(table, mode, onlyChanged) {
  const before = new Map(table.columns.a.map(c => [c.name, c]));
  const after = new Map(table.columns.b.map(c => [c.name, c]));
  const changed = new Set(table.changedColumns || []);
  const describe = (column, side) => {
    const other = side === 'a' ? after.get(column.name) : before.get(column.name);
    if (!other) { return { ...column, state: side === 'a' ? 'removed' : 'added' }; }
    if (other.type !== column.type) { return { ...column, state: 'retyped', was: before.get(column.name).type, now: after.get(column.name).type }; }
    return { ...column, state: changed.has(column.name) ? 'changed' : '' };
  };
  const keep = (columns) => {
    if (!onlyChanged || !table.changedColumns) { return columns; }
    return columns.filter((column, i) => i === 0 || column.state !== '');
  };
  const a = table.columns.a.map(c => describe(c, 'a'));
  const b = table.columns.b.map(c => describe(c, 'b'));
  if (mode === 'split') { return { a: keep(a), b: keep(b) }; }
  return { all: keep([...b, ...a.filter(c => c.state === 'removed')]) };
}

/** Both files have the same columns, in the same order (a row the same is read once). */
export function sameColumns(table) {
  const { a, b } = table.columns;
  return a.length === b.length && a.every((c, i) => c.name === b[i].name);
}

/** A column's width (px), from its name. */
export function columnWidth(name) {
  return Math.max(80, Math.min(260, name.length * 7 + 34));
}

/** Where each column starts (px), and past the last where they end. */
export function offsetsOf(columns) {
  const offsets = [0];
  for (const column of columns) { offsets.push(offsets[offsets.length - 1] + columnWidth(column.name)); }
  return offsets;
}

/** The columns [first, end) in [left, left + width) px (at least one, when there are any). */
export function columnRange(offsets, left, width) {
  const count = offsets.length - 1;
  let first = 0;
  while (first < count - 1 && offsets[first + 1] <= left) { first++; }
  let end = first + 1;
  while (end < count && offsets[end] < left + width) { end++; }
  return [first, Math.min(end, count)];
}

/** The names of the columns whose cells differ between two rows (by name; both have them, read). */
export function changedCells(rowA, columnsA, rowB, columnsB) {
  const at = new Map(columnsB.map((c, i) => [c.name, i]));
  const changed = new Set();
  columnsA.forEach((column, i) => {
    const j = at.get(column.name);
    if (j !== undefined && rowA[i] !== undefined && rowB[j] !== undefined && rowA[i] !== rowB[j]) { changed.add(column.name); }
  });
  return changed;
}

/** Space for columns not drawn (out of sight across). */
function spacer(width) {
  return width > 0 ? `<span class="cv-spacer" style="width:${width}px"></span>` : '';
}

/** The column header's cells (`range`: those drawn, [first, end)). */
export function headerCells(columns, range = [0, columns.length]) {
  const offsets = offsetsOf(columns);
  return spacer(offsets[range[0]]) + columns.slice(range[0], range[1]).map(column => {
    const title = column.state === 'added' ? 'Column added'
      : column.state === 'removed' ? 'Column removed'
        : column.state === 'retyped' ? `Type changed: ${column.was} → ${column.now}`
          : column.state === 'changed' ? 'Cells changed in this column' : '';
    return `<span class="cv-cell cv-col${column.state ? ` cv-col-${column.state}` : ''}" style="width:${columnWidth(column.name)}px" title="${escape(title || column.type)}">` +
      `${escape(column.name)} <span class="cv-type">${escape(column.type)}</span></span>`;
  }).join('') + spacer(offsets[columns.length] - offsets[range[1]]);
}

/**
 * A row's cells under `columns` (`range`: those drawn, [first, end)): its
 * values (`row`, under the columns of its file, `rowColumns`; a cell
 * undefined: not read yet). The cells named in `marks` are marked changed.
 */
export function rowCells(columns, row, rowColumns, marks, range = [0, columns.length]) {
  const at = new Map(rowColumns.map((c, i) => [c.name, i]));
  const offsets = offsetsOf(columns);
  return spacer(offsets[range[0]]) + columns.slice(range[0], range[1]).map(column => {
    const width = columnWidth(column.name);
    const i = at.get(column.name);
    if (i === undefined) { return `<span class="cv-cell cv-cell-none" style="width:${width}px"></span>`; }
    const value = row ? row[i] : undefined;
    if (value === undefined) { return `<span class="cv-cell cv-waiting" style="width:${width}px"></span>`; }
    let html;
    if (value === NULL_CELL) {
      html = '<span class="cv-null">NULL</span>';
    } else {
      const cut = value.length > CELL_TEXT;
      html = escape(cut ? value.slice(0, CELL_TEXT) : value) + (cut ? '…' : '');
    }
    if (marks && marks.has(column.name)) { html = `<mark>${html}</mark>`; }
    // Its whole text on hover, when the column may be too narrow for it
    const title = value === NULL_CELL ? '' : value.length * 7 + 12 > width ? value.slice(0, 1000) : '';
    return `<span class="cv-cell" style="width:${width}px"${title ? ` title="${escape(title)}"` : ''}>${html}</span>`;
  }).join('') + spacer(offsets[columns.length] - offsets[range[1]]);
}

function escape(text) {
  return String(text).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}
