/**
 * BasePanel — shared logic for CSV webview panels.
 *
 * Provides:
 *  - Panel lifecycle (disposables, message routing setup)
 *  - postMessage / postError helpers
 *  - Common message handlers (query, export, columnValues, sort, search, filter, clipboard)
 *  - sendCurrentPage pattern with stale-response handling
 *  - ViewState management
 */

import * as vscode from 'vscode';
import { TableManager, TableMeta } from '../services/TableManager';
import { atLowPriority, DuckDbEngine, QUERY_CANCELLED_MESSAGE, WORKER_CRASHED_MESSAGE } from '../services/DuckDbEngine';
import { EngineRestartReason } from '../services/IQueryEngine';
import { TableExporter } from '../services/TableExporter';
import { InlineQueryManager } from '../services/InlineQueryManager';
import { ISidePanelOpener, QuerySource } from './SidePanelOpener';
import { ViewState } from '../shared/ViewState';
import { BLOCK_SIZE } from '../shared/constants';
import { pickFormatAndSave } from '../shared/formatPicker';
import { exportQueryResultToFile } from '../shared/exportQueryResult';
import { WebviewMessage, ExtensionMessage, DataPagePayload } from '../types';
import { QueryHistoryService } from '../services/QueryHistoryService';
import { ColumnProfilePanel } from './ColumnProfilePanel';
import { baseNameOf } from '../shared/fileName';

export abstract class BasePanel {
  protected readonly panel: vscode.WebviewPanel;
  protected readonly extensionUri: vscode.Uri;
  protected readonly tableManager: TableManager;
  protected readonly engine: DuckDbEngine;
  protected readonly sidePanelOpener: ISidePanelOpener;
  protected readonly disposables: vscode.Disposable[] = [];
  protected readonly viewState = new ViewState();
  protected readonly inlineQuery: InlineQueryManager;
  protected pageRequestId: number = 0;
  private disposed = false;
  protected historyService?: QueryHistoryService;
  protected historyKey: string = '';

  constructor(
    panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    tableManager: TableManager,
    engine: DuckDbEngine,
    sidePanelOpener: ISidePanelOpener,
    html: string
  ) {
    this.panel = panel;
    this.extensionUri = extensionUri;
    this.tableManager = tableManager;
    this.engine = engine;
    this.sidePanelOpener = sidePanelOpener;
    this.inlineQuery = new InlineQueryManager(engine, tableManager);

    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
    this.panel.webview.onDidReceiveMessage(
      (msg: WebviewMessage) => this.handleMessage(msg),
      null,
      this.disposables
    );

    // The engine is shared by every panel: when it restarts (Stop in any panel,
    // or a crash) all tables are gone and each panel must reload its own data.
    this.disposables.push(
      this.engine.onDidRestart(reason => { void this.handleEngineRestart(reason); })
    );

    this.panel.webview.html = html;
    // DuckDB starts while the webview loads (not after it says it is ready)
    this.engine.start?.();
  }

  // ─── Abstract ────────────────────────────────────────────────────────────

  /** Subclass-specific message handling. Return true if handled. */
  protected abstract handleSubclassMessage(message: WebviewMessage): Promise<boolean>;

  /** Get the active table name for queries/data. */
  protected abstract getActiveTableName(): string;

  /** Build the DataPagePayload with subclass-specific fields. */
  protected abstract buildPayload(
    result: { rows: string[][]; rowids: number[]; filteredCount: number },
    meta: { headers: string[]; columnTypes: string[]; delimiter: string; rowCount: number; name: string }
  ): DataPagePayload;

  /** Subclass-specific cleanup on dispose. */
  protected abstract onDispose(): void;

  /**
   * File table that an inline query result may edit (cells that provably map
   * to one of its cells). Undefined (default): inline results are read-only.
   */
  protected getInlineEditBase(): TableMeta | undefined {
    return undefined;
  }

  /**
   * Called after the shared engine restarted: every table is gone.
   * Inline query state and the materialized view are already reset.
   */
  protected abstract onEngineRestart(reason: EngineRestartReason): Promise<void>;

  // ─── Message Router ──────────────────────────────────────────────────────

  private async handleMessage(message: WebviewMessage): Promise<void> {
    // Let subclass handle first
    const handled = await this.handleSubclassMessage(message);
    if (handled) { return; }

    // Common handlers
    switch (message.type) {
      case 'sort':
        this.viewState.applySort(message.columnIndex, message.direction);
        return this.sendCurrentPage();

      case 'search':
        this.viewState.applySearch(message.term);
        return this.sendCurrentPage();

      case 'getColumnValues':
        return this.handleGetColumnValues(message.columnIndex, message.afterValue);

      case 'searchColumnValues':
        return this.handleSearchColumnValues(message.columnIndex, message.term, message.afterValue);

      case 'setFilters':
        this.viewState.applyFilters(message.filters);
        return this.sendCurrentPage();

      case 'executeQuery':
        return this.handleQuery(message.sql, message.mode);

      case 'exportQueryResult':
        return this.handleExportQueryResult(message.headers, message.rows);

      case 'clearQuery':
        return this.handleClearQuery();

      case 'copyToClipboard':
        await vscode.env.clipboard.writeText(message.text);
        return;

      case 'saveHistory':
        if (this.historyService && this.historyKey) {
          this.historyService.saveHistory(this.historyKey, message.history);
        }
        return;

      case 'fetchPage':
        // Pages read ahead while scrolling: after whatever the user does (see atLowPriority)
        return atLowPriority(() => this.handleFetchPage(message.requestId, message.offset, message.limit));

      case 'profileColumn':
        return this.handleProfileColumn(message.columnIndex);

      case 'selectionStats':
        return this.handleSelectionStats(message.columns, message.startRow, message.endRow);

      // Whole values: the grid only holds the start of long cells
      case 'cellValue':
        return this.handleCellValue(message.rowid, message.columnIndex);

      case 'copyCells':
        return this.handleCopyCells(message);

      default:
        return;
    }
  }

  // ─── Engine Restart ──────────────────────────────────────────────────────

  private async handleEngineRestart(reason: EngineRestartReason): Promise<void> {
    if (this.disposed) { return; }
    // The query's result goes with the engine: the table's view is back
    if (this.inlineQuery.isActive()) { this.viewState.leaveQuery(); }
    this.inlineQuery.reset();
    this.tableManager.resetViewState();
    this.pageRequestId++; // discard pages requested before the restart
    try {
      await this.onEngineRestart(reason);
    } catch (error: unknown) {
      this.postError(error);
    }
  }

  /** Human-readable reason for messages shown to the user. */
  protected describeRestart(reason: EngineRestartReason): string {
    return reason === 'cancelled' ? 'a running query was stopped' : 'DuckDB stopped unexpectedly';
  }

  /**
   * Errors expected while the engine restarts (tables momentarily missing,
   * queries rejected by the terminated worker). The restart handler reloads.
   */
  protected isTransientEngineError(error: unknown): boolean {
    const msg = error instanceof Error ? error.message : '';
    return msg.includes('does not exist') || msg.includes(QUERY_CANCELLED_MESSAGE) || msg.includes(WORKER_CRASHED_MESSAGE);
  }

  // ─── Shared Data Flow ────────────────────────────────────────────────────

  /** The effective table: inline query table if active, otherwise the panel's table. */
  private getEffectiveTable(): string {
    return this.inlineQuery.getEffectiveTable(this.getActiveTableName());
  }

  /**
   * After loading a file, once its first page is shown: compact the tables
   * in memory if they take a lot (see TableManager.compactMemory). Not
   * awaited — the user already sees the data; it is only an optimization.
   */
  protected compactAfterLoad(): void {
    this.tableManager.compactMemory().catch(() => { /* only an optimization */ });
  }

  protected async sendCurrentPage(): Promise<void> {
    const tableName = this.getEffectiveTable();
    if (!tableName) { return; }

    const requestId = ++this.pageRequestId;

    try {
      // Fetch only the first block — frontend will request more via fetchPage.
      // Tables with slow rows have smaller blocks (see getPageSize)
      const pageSize = await this.tableManager.getPageSize(tableName);
      const result = await this.tableManager.getDataPage(tableName, {
        filters: this.viewState.filters,
        sort: this.viewState.sort,
        searchTerm: this.viewState.searchTerm,
        offset: 0,
        limit: pageSize,
      }, () => requestId === this.pageRequestId);

      // Discard stale response if a newer request was issued
      if (requestId !== this.pageRequestId) { return; }

      const meta = this.tableManager.getTableMeta(tableName);
      if (!meta) { return; }

      const payload = this.buildPayload(result, meta);
      payload.nested = result.nested;
      if (pageSize !== BLOCK_SIZE) { payload.pageSize = pageSize; }
      // A query result panel is always a query result; other panels when an inline query is shown
      payload.isQueryResult = payload.isQueryResult || this.inlineQuery.isActive();
      payload.editableColumns = this.inlineQuery.getEditableColumns();
      this.postMessage({ type: 'dataPage', data: payload });
    } catch (error: unknown) {
      // Suppress transient errors while the engine restarts: the restart
      // handler reloads the tables and sends a fresh page.
      if (this.isTransientEngineError(error)) { return; }
      this.postError(error);
    }
  }

  // ─── Common Handlers ─────────────────────────────────────────────────────

  protected async handleGetColumnValues(columnIndex: number, afterValue?: string): Promise<void> {
    const tableName = this.getEffectiveTable();
    if (!tableName) { return; }

    try {
      const values = await this.tableManager.getUniqueValues(
        tableName, columnIndex, this.viewState.filters, this.viewState.searchTerm, afterValue
      );
      this.postMessage({
        type: 'columnValues',
        data: { columnIndex, values, totalCount: values.length, isAppend: afterValue !== undefined },
      });
    } catch (error: unknown) {
      this.postError(error);
    }
  }

  protected async handleSearchColumnValues(columnIndex: number, term: string, afterValue?: string): Promise<void> {
    const tableName = this.getEffectiveTable();
    if (!tableName) { return; }

    try {
      const values = await this.tableManager.searchUniqueValues(
        tableName, columnIndex, term, this.viewState.filters, this.viewState.searchTerm, afterValue
      );
      // The search answered: the dropdown keeps its matches apart from the column's values
      this.postMessage({
        type: 'columnValues',
        data: { columnIndex, values, totalCount: values.length, term, isAppend: afterValue !== undefined },
      });
    } catch (error: unknown) {
      this.postError(error);
    }
  }

  protected async handleQuery(sql: string, mode: 'inline' | 'side'): Promise<void> {
    const tableName = this.getActiveTableName();
    try {
      await this.tableManager.openTablesNamedIn(sql);
    } catch (error: unknown) {
      this.postMessage({ type: 'queryError', message: error instanceof Error ? error.message : String(error) });
      return;
    }

    if (mode === 'side') {
      const meta = this.tableManager.getTableMeta(tableName || '');
      const sourceFileName = meta?.filePath ? baseNameOf(meta.filePath) : 'query';
      await this.sidePanelOpener.open(this.extensionUri, this.engine, sql, sourceFileName, this.sourceOfQuery(sql, meta));
      return;
    }

    const result = await this.inlineQuery.executeInline(sql, this.getInlineEditBase());
    if (result.cancelled) { return; }
    if (result.error) {
      this.postMessage({ type: 'queryError', message: result.error });
      return;
    }

    this.viewState.enterQuery();
    await this.sendCurrentPage();
  }

  /**
   * The files a query is of — those of the CSV and TSV tables it names, else the table looked at — and how its
   * result is saved like them: with their delimiter, line breaks, byte order mark and quoting when they all
   * have the same; otherwise (a ; file joined to a tab one) as DuckDB writes.
   */
  protected sourceOfQuery(sql: string | undefined, active: TableMeta | undefined): QuerySource | undefined {
    const named = sql ? this.tableManager.csvTablesNamedIn(sql) : [];
    const metas = named.length > 0 ? named : active ? [active] : [];
    if (metas.length === 0) { return undefined; }
    const [first] = metas;
    if (metas.some(m => m.delimiterChar !== first.delimiterChar)) { return undefined; }
    const layout = first.layout;
    const same = metas.every(m => m.layout?.newline === layout?.newline && m.layout?.bom === layout?.bom
      && m.layout?.quote === layout?.quote && m.layout?.escape === layout?.escape && m.layout?.encoding === layout?.encoding);
    return { delimiterChar: first.delimiterChar, layout: same ? layout : undefined };
  }

  protected async handleExportQueryResult(_headers: string[], _rows: string[][]): Promise<void> {
    // If inline query is active, export from the temp table
    const inlineTable = this.inlineQuery.getActiveTable();
    if (inlineTable) {
      const meta = this.tableManager.getTableMeta(this.getActiveTableName());
      const baseName = meta?.filePath ? baseNameOf(meta.filePath) : 'query';
      const target = await pickFormatAndSave({ defaultName: `${baseName}_query_result` });
      if (!target) { return; }
      try {
        const exporter = new TableExporter(this.engine, this.tableManager);
        // Written like the file(s) the query is of (the result's own table has no layout): ; stays ;, CRLF stays CRLF
        const source = this.sourceOfQuery(this.inlineQuery.getQuery() ?? undefined, meta);
        const delimiter = source ? TableExporter.delimiterFor(target.uri.fsPath, source.delimiterChar) : undefined;
        await exporter.exportAuto(inlineTable, target.uri.fsPath, { compression: target.compression, delimiter, like: source?.layout });
        vscode.window.showInformationMessage(`Exported to ${target.uri.fsPath}`);
      } catch (error: unknown) {
        this.postError(error);
      }
      return;
    }
    await exportQueryResultToFile(_headers, _rows);
  }

  private async handleClearQuery(): Promise<void> {
    await this.inlineQuery.clear();
    this.viewState.leaveQuery();
    await this.sendCurrentPage();
  }

  /**
   * The query's result goes (the tables changed): dropped from DuckDB — only
   * forgotten, it kept the whole result in memory — and the table's view is back.
   */
  protected async dropInlineQuery(): Promise<void> {
    if (!this.inlineQuery.isActive()) { return; }
    await this.inlineQuery.clear();
    this.viewState.leaveQuery();
  }

  protected async handleFetchPage(requestId: number, offset: number, limit: number): Promise<void> {
    const tableName = this.getEffectiveTable();
    if (!tableName) { return; }

    // The grid this page belongs to: a newer grid (sendCurrentPage) replaces
    // the webview's page cache, so a page of an older one must not reach it
    const grid = this.pageRequestId;
    const current = () => grid === this.pageRequestId;
    try {
      const result = await this.tableManager.getDataPage(tableName, {
        filters: this.viewState.filters,
        sort: this.viewState.sort,
        searchTerm: this.viewState.searchTerm,
        offset,
        limit,
      }, current);
      if (!current()) { return; }

      this.postMessage({
        type: 'pageData',
        requestId,
        offset,
        rows: result.rows,
        rowids: result.rowids,
        nested: result.nested,
      });
    } catch (error: unknown) {
      if (this.isTransientEngineError(error)) { return; }
      this.postError(error);
    }
  }

  protected async handleProfileColumn(columnIndex: number): Promise<void> {
    const tableName = this.getEffectiveTable();
    if (!tableName) { return; }

    try {
      const profile = await this.tableManager.getColumnProfile(tableName, columnIndex);
      ColumnProfilePanel.open(this.extensionUri, profile);
    } catch (error: unknown) {
      this.postError(error);
    }
  }

  protected async handleCellValue(rowid: number, columnIndex: number): Promise<void> {
    const tableName = this.getEffectiveTable();
    if (!tableName) { return; }
    try {
      const value = await this.tableManager.getCellValue(tableName, rowid, columnIndex);
      this.postMessage({ type: 'cellValue', data: { rowid, columnIndex, ...value } });
    } catch (error: unknown) {
      this.postError(error);
    }
  }

  protected async handleCopyCells(
    { rowids, startRow, endRow, columns, header, delimiter }: Extract<WebviewMessage, { type: 'copyCells' }>
  ): Promise<void> {
    const tableName = this.getEffectiveTable();
    if (!tableName) { return; }
    try {
      const text = startRow !== undefined && endRow !== undefined
        ? await this.tableManager.getRangeCopyText(tableName, startRow, endRow, columns, header, delimiter || ',', this.viewState)
        : await this.tableManager.getCopyText(tableName, rowids ?? [], columns, header, delimiter || ',');
      await vscode.env.clipboard.writeText(text);
    } catch (error: unknown) {
      this.postError(error);
    }
  }

  protected async handleSelectionStats(columns: number[], startRow: number, endRow: number): Promise<void> {
    const tableName = this.getEffectiveTable();
    if (!tableName) { return; }

    const grid = this.pageRequestId;
    const current = () => grid === this.pageRequestId;
    try {
      const stats = await this.tableManager.getSelectionStats(
        tableName, columns, startRow, endRow,
        this.viewState.filters, this.viewState.sort, this.viewState.searchTerm, current
      );
      if (!current()) { return; } // rows of an older grid
      this.postMessage({ type: 'selectionStatsResult', data: stats });
    } catch {
      // Silently ignore — stats bar is non-critical
    }
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────

  protected postMessage(message: ExtensionMessage): void {
    if (this.disposed) { return; }
    try { this.panel.webview.postMessage(message); } catch { /* panel disposed */ }
  }

  protected postError(error: unknown): void {
    const msg = error instanceof Error ? error.message : 'An unexpected error occurred';
    this.postMessage({ type: 'error', message: msg });
  }

  protected sendHistory(): void {
    if (this.historyService && this.historyKey) {
      const history = this.historyService.getHistory(this.historyKey);
      this.postMessage({ type: 'queryHistory', history });
    }
  }

  protected formatSize(bytes: number): string {
    if (bytes < 1024) { return `${bytes} B`; }
    if (bytes < 1024 * 1024) { return `${(bytes / 1024).toFixed(1)} KB`; }
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  private dispose(): void {
    this.disposed = true;
    this.onDispose();

    while (this.disposables.length) {
      const d = this.disposables.pop();
      d?.dispose();
    }
  }
}
