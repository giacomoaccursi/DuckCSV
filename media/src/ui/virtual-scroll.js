/**
 * Virtual Scroller — renders only visible rows + buffer in the DOM.
 *
 * The scroll container (.table-wrapper) contains a <table> with:
 * - <thead> (sticky header, always visible)
 * - <tbody> with spacer-top, real rows, spacer-bottom
 *
 * The total scrollable height = thead height + totalItems * itemHeight.
 * We compute which rows are visible based on scrollTop minus the thead offset.
 */

const DEFAULT_ROW_HEIGHT = 33;
const DEFAULT_BUFFER_SIZE = 20;

export function createVirtualScroller(options) {
  const {
    scrollContainer,
    tbody,
    totalItems: initialTotal,
    itemHeight = DEFAULT_ROW_HEIGHT,
    bufferSize = DEFAULT_BUFFER_SIZE,
    columnCount,
    renderItem,
    recycleItem,
    onRangeChange,
  } = options;

  let totalItems = initialTotal;
  let currentStart = -1;
  let currentEnd = -1;
  let lockedRow = -1;

  // Create spacer elements
  const spacerTop = document.createElement('tr');
  spacerTop.className = 'vs-spacer-top';
  const spacerTopTd = document.createElement('td');
  spacerTopTd.colSpan = columnCount + 1;
  spacerTopTd.style.cssText = 'padding:0;border:none;height:0px;';
  spacerTop.appendChild(spacerTopTd);

  const spacerBottom = document.createElement('tr');
  spacerBottom.className = 'vs-spacer-bottom';
  const spacerBottomTd = document.createElement('td');
  spacerBottomTd.colSpan = columnCount + 1;
  spacerBottomTd.style.cssText = 'padding:0;border:none;height:0px;';
  spacerBottom.appendChild(spacerBottomTd);

  let pool = [];
  /** Row index each pooled <tr> shows. */
  const rowOf = new Map();
  let cachedHeaderHeight = 0;

  function getHeaderHeight() {
    if (!cachedHeaderHeight) {
      const thead = scrollContainer.querySelector('thead');
      cachedHeaderHeight = thead ? thead.offsetHeight : 0;
    }
    return cachedHeaderHeight;
  }

  function computeRange() {
    const scrollTop = scrollContainer.scrollTop;
    const containerHeight = scrollContainer.clientHeight;
    const headerHeight = getHeaderHeight();

    // How far into the tbody area have we scrolled?
    // The thead is sticky so it doesn't scroll away, but it takes space in the initial layout.
    // scrollTop = 0 means we see the thead + first rows.
    // The tbody starts at scrollTop = 0 visually (thead is sticky overlay).
    // So firstVisible row = scrollTop / itemHeight (the thead doesn't affect row calculation
    // because it's sticky and the spacers control the tbody height).
    const firstVisible = Math.floor(scrollTop / itemHeight);
    const visibleCount = Math.ceil((containerHeight - headerHeight) / itemHeight);

    const start = Math.max(0, firstVisible - bufferSize);
    const end = Math.min(totalItems - 1, firstVisible + visibleCount + bufferSize);
    return { start, end };
  }

  /**
   * Show rows [start, end]. Only rows entering the range are filled
   * (recycleItem/renderItem); rows already shown keep their element, content
   * and place. Refilling every row on every scroll step froze wide tables
   * (a Parquet file with 205 columns: ~70 × 205 cells per step).
   * `all`: refill every row (new data, new column widths).
   */
  function renderRange(start, end, all = false) {
    if (end < start) { return; }
    const kept = new Map();
    const free = [];
    for (const tr of pool) {
      const index = rowOf.get(tr);
      const inRange = index !== undefined && index >= start && index <= end && !kept.has(index);
      if (inRange) { kept.set(index, tr); continue; }
      // The row being edited is never shown as another row: let it go (its blur commits)
      if (index === lockedRow) { tr.remove(); rowOf.delete(tr); continue; }
      tr.remove();
      free.push(tr);
    }
    const next = [];
    for (let index = start; index <= end; index++) {
      let tr = kept.get(index);
      if (tr) {
        if (all && index !== lockedRow) { recycleItem(tr, index); }
      } else {
        tr = free.pop();
        if (tr) { recycleItem(tr, index); } else { tr = renderItem(index); }
        rowOf.set(tr, index);
      }
      next.push(tr);
    }
    for (const tr of free) { rowOf.delete(tr); }
    pool = next;

    // Set spacer heights
    spacerTopTd.style.height = (start * itemHeight) + 'px';
    spacerBottomTd.style.height = (Math.max(0, totalItems - end - 1) * itemHeight) + 'px';

    // Put the rows in order between the spacers, moving only those that aren't
    if (spacerTop.parentNode !== tbody || spacerBottom.parentNode !== tbody) {
      tbody.innerHTML = '';
      tbody.append(spacerTop, spacerBottom);
    }
    let ref = spacerTop.nextSibling;
    for (const tr of next) {
      if (tr === ref) { ref = ref.nextSibling; } else { tbody.insertBefore(tr, ref); }
    }
    // Anything else left between the rows and the bottom spacer goes
    while (ref && ref !== spacerBottom) { const extra = ref; ref = ref.nextSibling; extra.remove(); }

    currentStart = start;
    currentEnd = end;
  }

  function onScroll() {
    const { start, end } = computeRange();
    if (start !== currentStart || end !== currentEnd) {
      renderRange(start, end);
      if (onRangeChange) { onRangeChange(start, end); }
    }
  }

  function initialRender() {
    pool = [];
    rowOf.clear();
    currentStart = -1;
    currentEnd = -1;
    tbody.innerHTML = '';

    if (totalItems === 0) {
      tbody.appendChild(spacerTop);
      tbody.appendChild(spacerBottom);
      spacerTopTd.style.height = '0px';
      spacerBottomTd.style.height = '0px';
      return;
    }

    const { start, end } = computeRange();
    renderRange(start, end);
  }

  // --- Public API ---

  function update(newTotal) {
    const savedScrollTop = scrollContainer.scrollTop;
    totalItems = newTotal;
    pool = [];
    rowOf.clear();
    currentStart = -1;
    currentEnd = -1;
    initialRender();
    // Restore scroll position after data update (insert/delete/sort/filter)
    scrollContainer.scrollTop = savedScrollTop;
    // Trigger a re-render at the restored position
    onScroll();
  }

  function scrollToRow(index) {
    scrollContainer.scrollTop = index * itemHeight;
  }

  function getVisibleRange() {
    return { start: currentStart, end: currentEnd };
  }

  /** Re-render every row (e.g. column widths changed). */
  function refresh() {
    cachedHeaderHeight = 0;
    const { start, end } = computeRange();
    renderRange(start, end, true);
    if (onRangeChange) { onRangeChange(start, end); }
  }

  /**
   * Update the content of visible rows without rebuilding DOM (safe during
   * editing). With `from`/`count`, only the rows in that range (a block that
   * just arrived): the others haven't changed.
   */
  function softRefresh(from, count) {
    if (currentStart < 0 || pool.length === 0) { return; }
    const first = from === undefined ? currentStart : Math.max(currentStart, from);
    const last = from === undefined ? currentStart + pool.length - 1 : Math.min(currentStart + pool.length - 1, from + count - 1);
    for (let rowIndex = first; rowIndex <= last; rowIndex++) {
      if (rowIndex === lockedRow) { continue; }
      recycleItem(pool[rowIndex - currentStart], rowIndex);
    }
  }

  function lockRow(index) { lockedRow = index; }
  function unlockRow() { lockedRow = -1; }

  function destroy() {
    scrollContainer.removeEventListener('scroll', onScroll);
    pool = [];
  }

  // --- Init ---
  scrollContainer.addEventListener('scroll', onScroll, { passive: true });
  initialRender();

  return { update, scrollToRow, getVisibleRange, refresh, softRefresh, lockRow, unlockRow, destroy };
}
