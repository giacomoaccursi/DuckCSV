/**
 * DataWindow — block-based cache for lazy-loaded row data.
 *
 * Divides the dataset into fixed-size blocks. Blocks are fetched on-demand
 * from the backend and evicted (LRU) when the cache exceeds maxBlocks.
 *
 * The virtual scroller reads rows via getRow(index). If the row isn't cached,
 * it returns null (caller shows placeholder) and triggers a fetch.
 */

const DEFAULT_BLOCK_SIZE = 500;
const DEFAULT_MAX_BLOCKS = 20;
const DEFAULT_PREFETCH_THRESHOLD = 100;

/**
 * @param {object} options
 * @param {number} options.totalRows - total rows in the dataset
 * @param {number} [options.blockSize=500] - rows per block
 * @param {number} [options.maxBlocks=20] - max blocks in cache
 * @param {number} [options.prefetchThreshold=100] - rows from block edge to trigger prefetch
 * @param {function(offset: number, limit: number): void} options.fetchBlock - request data from backend
 * @param {function(offset: number, count: number): void} options.onDataReady - called when new rows arrive (to refresh those visible)
 */
export function createDataWindow(options) {
  const {
    totalRows: initialTotal,
    blockSize = DEFAULT_BLOCK_SIZE,
    maxBlocks = DEFAULT_MAX_BLOCKS,
    prefetchThreshold = DEFAULT_PREFETCH_THRESHOLD,
    fetchBlock,
    onDataReady,
  } = options;

  let totalRows = initialTotal;

  // Cache: Map<blockIndex, { rows: string[][], rowids: number[], lastAccess: number }>
  const cache = new Map();
  // Track in-flight requests to avoid duplicate fetches
  const pending = new Set();
  let accessCounter = 0;

  // ─── Public API ──────────────────────────────────────────────────────────

  function getRow(index) {
    if (index < 0 || index >= totalRows) { return null; }
    const blockIdx = Math.floor(index / blockSize);
    const block = cache.get(blockIdx);
    if (!block) {
      requestBlock(blockIdx);
      return null;
    }
    block.lastAccess = ++accessCounter;
    const localIdx = index - blockIdx * blockSize;
    return block.rows[localIdx] || null;
  }

  /**
   * JSON of a nested cell (list, struct, map), or undefined when the column
   * isn't nested or the value isn't known (e.g. right after an edit).
   */
  function getNested(index, columnIndex) {
    if (index < 0 || index >= totalRows) { return undefined; }
    const blockIdx = Math.floor(index / blockSize);
    const block = cache.get(blockIdx);
    const column = block?.nested?.[columnIndex];
    return column ? column[index - blockIdx * blockSize] : undefined;
  }

  function getRowid(index) {
    if (index < 0 || index >= totalRows) { return -1; }
    const blockIdx = Math.floor(index / blockSize);
    const block = cache.get(blockIdx);
    if (!block) { return -1; }
    block.lastAccess = ++accessCounter;
    const localIdx = index - blockIdx * blockSize;
    return block.rowids[localIdx] ?? -1;
  }

  function isLoaded(index) {
    if (index < 0 || index >= totalRows) { return false; }
    const blockIdx = Math.floor(index / blockSize);
    return cache.has(blockIdx);
  }

  /** Call `visit(index, row)` for every row loaded. */
  function forEachLoaded(visit) {
    for (const [blockIdx, block] of cache) {
      block.rows.forEach((row, i) => visit(blockIdx * blockSize + i, row));
    }
  }

  function getTotalRows() {
    return totalRows;
  }

  function setTotalRows(n) {
    totalRows = n;
  }

  function invalidate() {
    cache.clear();
    pending.clear();
  }

  /**
   * Pre-fetch blocks that cover the given range.
   * Called by the virtual scroller when the visible range changes.
   */
  function prefetch(start, end) {
    const startBlock = Math.floor(Math.max(0, start - prefetchThreshold) / blockSize);
    const endBlock = Math.floor(Math.min(totalRows - 1, end + prefetchThreshold) / blockSize);

    for (let b = startBlock; b <= endBlock; b++) {
      if (!cache.has(b) && !pending.has(b)) {
        requestBlock(b);
      }
    }
  }

  /**
   * Receive data from backend for a specific offset.
   * Called by the message handler when pageData arrives.
   */
  function receiveBlock(offset, rows, rowids, nested) {
    const blockIdx = Math.floor(offset / blockSize);
    pending.delete(blockIdx);

    cache.set(blockIdx, {
      rows,
      rowids,
      nested,
      lastAccess: ++accessCounter,
    });

    evictIfNeeded();

    if (onDataReady) { onDataReady(offset, rows.length); }
  }

  /**
   * Seed the cache with initial data (from the first dataPage).
   */
  function seedInitialData(rows, rowids, offset = 0, nested) {
    // Split into blocks
    for (let i = 0; i < rows.length; i += blockSize) {
      const blockIdx = Math.floor((offset + i) / blockSize);
      const blockRows = rows.slice(i, i + blockSize);
      const blockRowids = rowids.slice(i, i + blockSize);
      const blockNested = nested
        ? Object.fromEntries(Object.entries(nested).map(([column, values]) => [column, values.slice(i, i + blockSize)]))
        : undefined;
      cache.set(blockIdx, {
        rows: blockRows,
        rowids: blockRowids,
        nested: blockNested,
        lastAccess: ++accessCounter,
      });
    }
  }

  function destroy() {
    cache.clear();
    pending.clear();
  }

  /**
   * Update a cell value in the cache by rowid.
   * Scans cached blocks to find the row with the given rowid.
   */
  function updateCell(rowid, columnIndex, value, nestedJson) {
    for (const block of cache.values()) {
      const idx = block.rowids.indexOf(rowid);
      if (idx !== -1) {
        if (block.rows[idx]) {
          block.rows[idx][columnIndex] = value;
        }
        // A nested cell: its new JSON, or (unknown) the text until the next fetch
        if (block.nested?.[columnIndex]) { block.nested[columnIndex][idx] = nestedJson; }
        return true;
      }
    }
    return false;
  }

  // ─── Internal ────────────────────────────────────────────────────────────

  function requestBlock(blockIdx) {
    if (pending.has(blockIdx)) { return; }
    pending.add(blockIdx);

    const offset = blockIdx * blockSize;
    const limit = Math.min(blockSize, totalRows - offset);
    fetchBlock(offset, limit);
  }

  function evictIfNeeded() {
    while (cache.size > maxBlocks) {
      // Find LRU block
      let oldestKey = null;
      let oldestAccess = Infinity;
      for (const [key, block] of cache) {
        if (block.lastAccess < oldestAccess) {
          oldestAccess = block.lastAccess;
          oldestKey = key;
        }
      }
      if (oldestKey !== null) {
        cache.delete(oldestKey);
      } else {
        break;
      }
    }
  }

  return {
    getRow,
    getNested,
    getRowid,
    isLoaded,
    forEachLoaded,
    getTotalRows,
    setTotalRows,
    invalidate,
    prefetch,
    receiveBlock,
    seedInitialData,
    updateCell,
    destroy,
  };
}
