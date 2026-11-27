/**
 * Shared constants — centralizes magic numbers used across the codebase.
 * IMPORTANT: Frontend constants in media/src/constants.js must stay in sync.
 */

/** Number of rows per block for lazy loading (frontend DataWindow + backend first page). */
export const BLOCK_SIZE = 2000;

/** Maximum number of blocks kept in the frontend DataWindow cache. */
export const MAX_BLOCKS = 50;

/** Rows from block edge before triggering a prefetch. */
export const PREFETCH_THRESHOLD = 1000;

/** Maximum number of queries stored in history per file. */
export const MAX_QUERY_HISTORY = 50;

/**
 * Most characters of a cell a page carries (one more means "there is more").
 * The grid shows far fewer; whole values are read on demand (inspector,
 * editing, copying). Without a limit, a page of a file with huge values
 * (whole API payloads in a Parquet map) needed GBs.
 */
export const CELL_TEXT_LIMIT = 500;

/** Nested cells carry their JSON (for display) only up to this many characters. */
export const NESTED_JSON_LIMIT = 4000;
