/**
 * Internal bookkeeping columns added by DuckCSV to every table loaded from a
 * file. They are never shown to the user nor written when saving.
 *
 *  - ROW_ID_COLUMN:  stable identity of a row. Never changes, survives deletes
 *                    and undo (a deleted row is restored with the same id).
 *                    All mutations address rows by this id (not DuckDB rowid).
 *  - ROW_POS_COLUMN: logical position of a row (DOUBLE). Inserting between two
 *                    rows takes the midpoint, so the table is never rebuilt.
 *
 * Every name starting with INTERNAL_PREFIX is treated as internal (DuckDB adds
 * suffixes like "_1" when a SELECT * over a JOIN duplicates a column), as is
 * the "__orig_rid" column injected into inline query results.
 */

export const INTERNAL_PREFIX = '__duckcsv_';
export const ROW_ID_COLUMN = `${INTERNAL_PREFIX}row_id`;
export const ROW_POS_COLUMN = `${INTERNAL_PREFIX}row_pos`;
export const ORIG_RID_COLUMN = '__orig_rid';

export function isInternalColumn(name: string): boolean {
  return name === ORIG_RID_COLUMN || name.startsWith(INTERNAL_PREFIX);
}

/**
 * For information_schema: DuckCSV's own tables (in memory, temporary ones
 * too) — not those of a database attached, which can have the same names.
 */
export const OWN_CATALOGS = `table_catalog IN (current_database(), 'temp')`;
