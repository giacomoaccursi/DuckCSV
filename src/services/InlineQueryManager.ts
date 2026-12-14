/**
 * InlineQueryManager — manages the inline query lifecycle.
 *
 * Runs the query into a temp table that the grid pages from, and — when a base
 * (file) table is given — works out which result cells can be edited, i.e. map
 * to exactly one cell of that table (see QueryEditability.ts for the layers).
 * The original query text is always what decides the displayed rows: if it
 * can't be safely rewritten, it runs as-is and the result is read-only.
 */

import { IQueryEngine } from './IQueryEngine';
import { TableManager, TableMeta, uniqueTempName, movesRowsOnUpdate } from './TableManager';
import { SqlBuilder } from './SqlBuilder';
import { isInternalColumn, ORIG_RID_COLUMN, OWN_CATALOGS } from '../shared/internalColumns';
import { ColumnRefresh, planEditableQuery, verifyEditablePlan } from './QueryEditability';
import { multipleStatementsError } from '../shared/singleStatement';

export interface InlineQueryResult {
  tempTableName: string;
  cancelled?: boolean;
  error?: string;
}

/** Where an edit of a result cell must go, and what the user is looking at. */
export interface InlineEditTarget {
  baseTable: string;
  baseColumnIndex: number;
  /** The file row the result row shows. */
  baseRowid: number;
  /** Value displayed in the result cell (null = SQL NULL). */
  shown: string | null;
}

export class InlineEditError extends Error {}

const isCancel = (err: unknown) => err instanceof Error && err.message.includes('cancelled');

/** The editability layers (replaceable in tests to check each layer in isolation). */
export interface EditabilityLayers {
  plan: typeof planEditableQuery;
  verify: typeof verifyEditablePlan;
}
const DEFAULT_LAYERS: EditabilityLayers = { plan: planEditableQuery, verify: verifyEditablePlan };

export class InlineQueryManager {
  private inlineTable: string | null = null;
  /**
   * The last syncRowsFromBase updated a list or map column of the result:
   * its rows may have moved (run the query again to show them in order).
   */
  lastSyncMovedRows = false;
  /** The query shown (as written by the user), to run it again. */
  private query: string | null = null;
  /** Per result column: index of the base column it edits, or null (read-only). */
  private editMap: (number | null)[] | null = null;
  private editBase: string | null = null;
  /** Per result column: how it follows edits of the file (see ColumnRefresh). */
  private refresh: ColumnRefresh[] = [];
  /** Out-of-date columns already reported to the user for this result. */
  private reportedStale = new Set<string>();

  constructor(
    private readonly engine: IQueryEngine,
    private readonly tableManager: TableManager,
    private readonly layers: EditabilityLayers = DEFAULT_LAYERS
  ) {}

  /** Whether an inline query is currently active. */
  isActive(): boolean {
    return this.inlineTable !== null;
  }

  /** The query of the result shown, or null if none. */
  getQuery(): string | null {
    return this.inlineTable ? this.query : null;
  }

  /** Get the active inline table name, or null if none. */
  getActiveTable(): string | null {
    return this.inlineTable;
  }

  /** Get the effective table: inline query table if active, otherwise the given default. */
  getEffectiveTable(defaultTable: string): string {
    return this.inlineTable || defaultTable;
  }

  /** Per result column: can it be edited? undefined when no inline query is shown. */
  getEditableColumns(): boolean[] | undefined {
    if (!this.inlineTable) { return undefined; }
    const meta = this.tableManager.getTableMeta(this.inlineTable);
    const count = meta?.headers.length ?? 0;
    return Array.from({ length: count }, (_, i) => (this.editMap?.[i] ?? null) !== null);
  }

  /**
   * Execute a SQL query inline into a temp table.
   * @param editBase the panel's file table: when given, edits of the result may
   *   be allowed for cells that provably map to one of its cells.
   */
  async executeInline(sql: string, editBase?: TableMeta): Promise<InlineQueryResult> {
    const tempName = uniqueTempName('__inline_qr_');
    const tempQ = SqlBuilder.quote(tempName);
    const original = sql.trim();
    let map: (number | null)[] | null = null;

    // Several statements would all run (e.g. "SELECT 1; DROP TABLE t"): refuse
    try {
      const refused = await multipleStatementsError(this.engine, original);
      if (refused) { return { tempTableName: '', error: refused }; }
    } catch (err: unknown) {
      if (isCancel(err)) { return { tempTableName: '', cancelled: true }; }
      return { tempTableName: '', error: err instanceof Error ? err.message : 'Query failed' };
    }

    // Layers 1/1b: analyze and run the rewritten query (row id appended)
    const plan = editBase ? await this.layers.plan(this.engine, original, editBase) : null;
    let created = false;
    if (plan) {
      try {
        await this.engine.query(`CREATE TEMP TABLE ${tempQ} AS ${plan.sql}`);
        created = true;
      } catch (err: unknown) {
        if (isCancel(err)) { return { tempTableName: '', cancelled: true }; }
        await this.engine.query(`DROP TABLE IF EXISTS ${tempQ}`).catch(() => { /* best effort */ });
      }
    }

    let visible = created ? await this.visibleColumns(tempName) : [];
    if (created && plan && editBase) {
      // Layers 1c/2: same rows as the original query, values match the file
      // (never throws: any error, including a cancel, means "not verified")
      map = await this.layers.verify(this.engine, tempName, original, editBase, visible.map(c => c.name), plan.candidates);
      if (!map) {
        await this.engine.query(`DROP TABLE IF EXISTS ${tempQ}`).catch(() => { /* best effort */ });
        created = false;
      }
    }

    // Read-only path: the original query, exactly as written
    if (!created) {
      try {
        await this.engine.query(`CREATE TEMP TABLE ${tempQ} AS ${original}`);
      } catch (err: unknown) {
        if (isCancel(err)) { return { tempTableName: '', cancelled: true }; }
        return { tempTableName: '', error: err instanceof Error ? err.message : 'Query failed' };
      }
      visible = await this.visibleColumns(tempName);
      map = null;
    }

    const countResult = await this.engine.query(`SELECT COUNT(*) FROM ${tempQ}`);
    // The grid knows rows by the id of their file row, unless a file row
    // appears more than once (SELECT unnest(accounts), customerCode …): the
    // inspector and copying read the first row with that id, whichever was
    // clicked. Such a result's rows are known by their own ids.
    const fileIds = map !== null && map.some(c => c !== null) && Number(countResult.rows[0][0]) > 0
      ? String((await this.engine.query(
        `SELECT count(DISTINCT ${SqlBuilder.quote(ORIG_RID_COLUMN)}) = count(*) FROM ${tempQ}`
      )).rows[0][0]) === 'true'
      : true;

    // Drop previous inline query table
    await this.clear();

    this.inlineTable = tempName;
    this.query = original;
    this.editMap = map && map.some(c => c !== null) ? map : null;
    this.editBase = this.editMap ? editBase!.name : null;
    // A column the data check turned read-only can't follow edits either
    this.refresh = this.editMap && plan
      ? this.editMap.map((c, i) => {
        const r = plan.refresh?.[i] ?? { kind: 'stale' as const };
        return c === null && r.kind === 'mapped' ? { kind: 'stale' as const } : r;
      })
      : [];
    this.reportedStale = new Set();
    this.tableManager.registerTable({
      name: tempName, filePath: '', delimiter: 'Comma', delimiterChar: ',',
      headers: visible.map(c => c.name),
      columnTypes: visible.map(c => c.type),
      originalTypes: visible.map(c => c.type),
      rowCount: Number(countResult.rows[0][0]),
      useOrigRid: this.editMap !== null && fileIds,
    });

    return { tempTableName: tempName };
  }

  /**
   * Resolve an edit of result cell (rowid, columnIndex) to a file cell.
   * Throws InlineEditError with a user-facing message when it isn't allowed.
   */
  async resolveEdit(rowid: number, columnIndex: number): Promise<InlineEditTarget> {
    if (!this.inlineTable || !this.editMap || !this.editBase) {
      throw new InlineEditError(
        "This query result is read-only: it doesn't map row by row to the file. Clear the query to edit the table."
      );
    }
    const baseColumnIndex = this.editMap[columnIndex];
    if (baseColumnIndex === null || baseColumnIndex === undefined) {
      throw new InlineEditError(
        "This column of the query result can't be edited: it isn't a column of the file (computed, renamed ambiguously, or replaced)."
      );
    }
    const meta = this.tableManager.getTableMeta(this.inlineTable)!;
    const col = SqlBuilder.quote(meta.headers[columnIndex]);
    const shown = await this.engine.query(
      `SELECT CAST(${col} AS VARCHAR), ${col} IS NULL, ${SqlBuilder.quote(ORIG_RID_COLUMN)} FROM ${SqlBuilder.quote(this.inlineTable)} ` +
      `WHERE ${this.rowIdOf(meta)} = ${rowid} LIMIT 1`
    );
    if (shown.rows.length === 0) {
      throw new InlineEditError('This row is no longer part of the query result. Run the query again.');
    }
    return {
      baseTable: this.editBase,
      baseColumnIndex,
      baseRowid: Number(shown.rows[0][2]),
      shown: shown.rows[0][1] === 'true' ? null : shown.rows[0][0],
    };
  }

  /** Text currently displayed in a result cell ('' for NULL or unknown). */
  async displayedText(rowid: number, columnIndex: number): Promise<string> {
    const meta = this.inlineTable ? this.tableManager.getTableMeta(this.inlineTable) : undefined;
    if (!meta || columnIndex < 0 || columnIndex >= meta.headers.length) { return ''; }
    const result = await this.engine.query(
      `SELECT CAST(${SqlBuilder.quote(meta.headers[columnIndex])} AS VARCHAR) FROM ${SqlBuilder.quote(this.inlineTable!)} WHERE ${this.rowIdOf(meta)} = ${rowid} LIMIT 1`
    );
    return result.rows[0]?.[0] ?? '';
  }

  /** How the grid knows the result's rows: by their file row's id, or their own (see executeInline). */
  private rowIdOf(meta: TableMeta): string {
    return meta.useOrigRid ? SqlBuilder.quote(ORIG_RID_COLUMN) : 'rowid';
  }

  /** Whether the grid knows the result's rows by their own ids (a file row shown more than once). */
  rowsByOwnId(): boolean {
    const meta = this.inlineTable ? this.tableManager.getTableMeta(this.inlineTable) : undefined;
    return !!meta && this.editMap !== null && !meta.useOrigRid;
  }

  /**
   * After the base table changed for some rows (edit, undo, redo), copy the new
   * values into the displayed result so it keeps showing what will be saved:
   * file columns are copied, computed columns recomputed for those rows.
   * Returns the names of columns that could not follow and are now out of date
   * (each reported once per result).
   */
  async syncRowsFromBase(rowids: number[]): Promise<string[]> {
    this.lastSyncMovedRows = false;
    if (!this.inlineTable || !this.editMap || !this.editBase || rowids.length === 0) { return []; }
    const inlineMeta = this.tableManager.getTableMeta(this.inlineTable);
    const baseMeta = this.tableManager.getTableMeta(this.editBase);
    if (!inlineMeta || !baseMeta?.rowIdColumn) { return []; }

    const q = SqlBuilder.quote;
    const temp = q(this.inlineTable);
    const rid = `${temp}.${q(ORIG_RID_COLUMN)}`;
    const inIds = SqlBuilder.idsIn(rid, rowids);
    const inRefreshed = SqlBuilder.idsIn('__rid', rowids);
    const stale: string[] = [];

    for (let i = 0; i < inlineMeta.headers.length; i++) {
      const resultCol = q(inlineMeta.headers[i]);
      const baseIndex = this.editMap[i];
      const refresh = this.refresh[i] ?? { kind: 'stale' };
      let update: string | null = null;
      if (baseIndex !== null && baseIndex !== undefined) {
        update = `UPDATE ${temp} SET ${resultCol} = t.${q(baseMeta.headers[baseIndex])} FROM ${q(this.editBase)} t ` +
          `WHERE t.${q(baseMeta.rowIdColumn)} = ${rid} AND ${inIds}`;
      } else if (refresh.kind === 'computed') {
        update = `UPDATE ${temp} SET ${resultCol} = r.__v FROM (SELECT * FROM (${refresh.sql}) WHERE ${inRefreshed}) r ` +
          `WHERE r.__rid = ${rid}`;
      }
      if (update === null) {
        stale.push(inlineMeta.headers[i]);
        continue;
      }
      // A list / map value moves its row in the result table (see movesRowsOnUpdate)
      if (movesRowsOnUpdate(inlineMeta.columnTypes[i])) { this.lastSyncMovedRows = true; }
      if (!(await this.runUpdate(update, temp, resultCol, inlineMeta, i))) {
        // e.g. the expression no longer applies (text typed into a number)
        this.refresh[i] = { kind: 'stale' };
        stale.push(inlineMeta.headers[i]);
      }
    }
    // The view needs no rebuild: it maps positions to rows (values are read
    // from the result table) and UPDATE / ALTER TYPE keep rowids; the rows
    // stay where they are, like edits of the table itself

    const toReport = stale.filter(name => !this.reportedStale.has(name));
    toReport.forEach(name => this.reportedStale.add(name));
    return toReport;
  }

  /** Run an UPDATE of the result, widening the result column to text if needed. */
  private async runUpdate(update: string, temp: string, resultCol: string, inlineMeta: TableMeta, i: number): Promise<boolean> {
    try {
      await this.engine.query(update);
      return true;
    } catch {
      try {
        await this.engine.query(`ALTER TABLE ${temp} ALTER COLUMN ${resultCol} TYPE VARCHAR`);
        await this.engine.query(update);
        inlineMeta.columnTypes[i] = 'VARCHAR';
        return true;
      } catch {
        return false;
      }
    }
  }

  /** Drop the inline query temp table and unregister it. */
  async clear(): Promise<void> {
    if (this.inlineTable) {
      await this.engine.query(`DROP TABLE IF EXISTS ${SqlBuilder.quote(this.inlineTable)}`);
      this.tableManager.unregisterTable(this.inlineTable);
      this.inlineTable = null;
    }
    this.query = null;
    this.editMap = null;
    this.editBase = null;
    this.refresh = [];
  }

  /** Reset state without dropping (used after engine cancel/restart). */
  reset(): void {
    if (this.inlineTable) {
      this.tableManager.unregisterTable(this.inlineTable);
      this.inlineTable = null;
    }
    this.query = null;
    this.editMap = null;
    this.editBase = null;
    this.tableManager.invalidateView();
  }

  private async visibleColumns(table: string): Promise<{ name: string; type: string }[]> {
    const escaped = table.replace(/'/g, "''");
    const schema = await this.engine.query(
      `SELECT column_name, data_type FROM information_schema.columns WHERE table_name = '${escaped}' AND ${OWN_CATALOGS} ORDER BY ordinal_position`
    );
    return schema.rows.filter(r => !isInternalColumn(r[0])).map(r => ({ name: r[0], type: r[1] }));
  }
}
