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

/**
 * The tallest the rows make the table. Chromium cuts a too tall element:
 * Chrome at 33,554,432 px (measured), VS Code's webview at 2^24, 16,777,216
 * px (the user's 1M-row file stopped at row 508,399, cut in the middle).
 * With rows of 33 px, the rows past the cut could not be shown. Below it,
 * with room for the header and the row saying the grid ends; taller tables
 * scroll faster instead (see ratio).
 */
export const MAX_ROWS_HEIGHT = 15_000_000;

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
    endItem,
  } = options;

  let totalItems = initialTotal;
  let currentStart = -1;
  let currentEnd = -1;
  let currentOffset = 0;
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

  // Rows placed again as it scrolls (see ratio) must not make the browser move the scroll position
  scrollContainer.style.overflowAnchor = 'none';

  /** The row after the last one, saying the grid ends (made again on every update: its counts). */
  let endRow = null;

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

  /** The height the rows take: all of theirs, or at most MAX_ROWS_HEIGHT. */
  function rowsHeight() {
    return Math.min(totalItems * itemHeight, MAX_ROWS_HEIGHT);
  }

  /**
   * Pixels of rows per pixel of scroll: 1, unless the rows are taller than
   * MAX_ROWS_HEIGHT. Then the scroll bar still goes from the first row to the
   * last one, faster (2,000,000 rows: two pixels of rows per pixel).
   */
  function ratio() {
    const full = totalItems * itemHeight;
    if (full <= MAX_ROWS_HEIGHT) { return 1; }
    const view = rowsView();
    return (full - view) / (MAX_ROWS_HEIGHT - view);
  }

  /**
   * The height of the view below the sticky header, measured now (to a
   * fraction of a pixel): scaled, a header measured too short as it was being
   * drawn left the last row out.
   */
  function rowsView() {
    const thead = scrollContainer.querySelector('thead');
    const header = thead ? thead.getBoundingClientRect().height : 0;
    // ...and above the row saying the grid ends: at the end of the scroll bar, the last row is just above it
    const end = endRow && endRow.parentNode === tbody ? endRow.getBoundingClientRect().height : 0;
    return Math.max(0, scrollContainer.clientHeight - header - end);
  }

  /**
   * Rows [start, end] to show and how far above its own place (index ×
   * itemHeight) each is put: none, unless the rows are taller than they can
   * be (see ratio). The tbody starts at scrollTop = 0 visually (the thead is
   * sticky): the first row in view is the one at scrollTop × ratio.
   */
  function computeRange() {
    const scrollTop = scrollContainer.scrollTop;
    const containerHeight = scrollContainer.clientHeight;
    const headerHeight = getHeaderHeight();

    const scale = ratio();
    // Where the view is among the rows. At the end of the scroll bar: the last rows, exactly
    // (scaled, a pixel of scroll short of the end is pixels of rows short of the last one)
    const atEnd = scale > 1 && scrollTop >= scrollContainer.scrollHeight - containerHeight - 1;
    const rowsTop = atEnd ? totalItems * itemHeight - rowsView() : scrollTop * scale;
    const firstVisible = Math.floor(rowsTop / itemHeight);
    const visibleCount = Math.ceil((containerHeight - headerHeight) / itemHeight);
    // Each row is put `offset` px above its own place, so that the first row in view is at
    // the top of the view (near the very top, where the rows above it can't all fit, a little lower)
    const offset = Math.min(firstVisible * itemHeight, rowsTop - scrollTop);

    // Rows are put from 0 to rowsHeight(), give or take a row (the header's height measured
    // to a fraction of a pixel: the last row must not be left out for it)
    const first = Math.ceil(offset / itemHeight);
    const last = Math.floor((rowsHeight() + offset) / itemHeight);
    const start = Math.max(0, first, firstVisible - bufferSize);
    const end = Math.min(totalItems - 1, last, firstVisible + visibleCount + bufferSize);
    return { start, end, offset };
  }

  /**
   * Show rows [start, end]. Only rows entering the range are filled
   * (recycleItem/renderItem); rows already shown keep their element, content
   * and place. Refilling every row on every scroll step froze wide tables
   * (a Parquet file with 205 columns: ~70 × 205 cells per step).
   * `all`: refill every row (new data, new column widths).
   */
  function renderRange(start, end, offset, all = false) {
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

    placeRows(start, end, offset);

    // Put the rows in order between the spacers, moving only those that aren't
    if (spacerTop.parentNode !== tbody || spacerBottom.parentNode !== tbody) {
      tbody.innerHTML = '';
      tbody.append(spacerTop, spacerBottom);
    }
    if (endRow && endRow.parentNode !== tbody) { tbody.append(endRow); }
    let ref = spacerTop.nextSibling;
    for (const tr of next) {
      if (tr === ref) { ref = ref.nextSibling; } else { tbody.insertBefore(tr, ref); }
    }
    // Anything else left between the rows and the bottom spacer goes
    while (ref && ref !== spacerBottom) { const extra = ref; ref = ref.nextSibling; extra.remove(); }

    currentStart = start;
    currentEnd = end;
  }

  /** The spacers around rows [start, end], put `offset` px above their place (see computeRange). */
  function placeRows(start, end, offset) {
    spacerTopTd.style.height = (start * itemHeight - offset) + 'px';
    spacerBottomTd.style.height = Math.max(0, rowsHeight() - (end + 1) * itemHeight + offset) + 'px';
    currentOffset = offset;
  }

  function onScroll() {
    const { start, end, offset } = computeRange();
    if (start !== currentStart || end !== currentEnd) {
      renderRange(start, end, offset);
      if (onRangeChange) { onRangeChange(start, end); }
    } else if (offset !== currentOffset) {
      placeRows(start, end, offset);
    }
  }

  function initialRender() {
    pool = [];
    rowOf.clear();
    currentStart = -1;
    currentEnd = -1;
    tbody.innerHTML = '';
    // The row saying the grid ends, with the counts of now
    endRow = endItem ? endItem() : null;
    tbody.append(spacerTop, spacerBottom);
    if (endRow) { tbody.append(endRow); }

    if (totalItems === 0) {
      spacerTopTd.style.height = '0px';
      spacerBottomTd.style.height = '0px';
      return;
    }

    const { start, end, offset } = computeRange();
    renderRange(start, end, offset);
  }

  // --- Public API ---

  function update(newTotal) {
    // Where the rows in view are (in pixels of rows: a scroll position means other rows with another total)
    const rowsTop = scrollContainer.scrollTop * ratio();
    totalItems = newTotal;
    pool = [];
    rowOf.clear();
    currentStart = -1;
    currentEnd = -1;
    initialRender();
    // Restore scroll position after data update (insert/delete/sort/filter)
    scrollContainer.scrollTop = rowsTop / ratio();
    // Trigger a re-render at the restored position
    onScroll();
  }

  function scrollToRow(index) {
    scrollContainer.scrollTop = (index * itemHeight) / ratio();
  }

  /** Scroll the rows by `pixels` (more rows than pixels of scroll, see ratio). */
  function scrollRowsBy(pixels) {
    scrollContainer.scrollTop += pixels / ratio();
  }

  function getVisibleRange() {
    return { start: currentStart, end: currentEnd };
  }

  /** Re-render every row (e.g. column widths changed). */
  function refresh() {
    cachedHeaderHeight = 0;
    const { start, end, offset } = computeRange();
    renderRange(start, end, offset, true);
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

  return { update, scrollToRow, scrollRowsBy, getVisibleRange, refresh, softRefresh, lockRow, unlockRow, destroy };
}
