/**
 * CSV Workspace Panel — multi-table environment with JOIN support.
 * Extends BasePanel with: table management, table switching, tables bar.
 */

import * as vscode from 'vscode';
import { TableManager, TableMeta } from '../services/TableManager';
import { showReadIssues } from './readIssues';
import { DuckDbEngine } from '../services/DuckDbEngine';
import { Services } from '../services/Services';
import { defaultSidePanelOpener } from './SidePanelOpener';
import { WebviewMessage, DataPagePayload, TableInfo } from '../types';
import { EngineRestartReason } from '../services/IQueryEngine';
import { buildWorkspaceHtml } from './buildWorkspaceHtml';
import { BasePanel } from './BasePanel';
import { fileNameOf } from '../shared/fileName';
import { DATABASE_EXTENSIONS, EXCEL_EXTENSIONS, databaseKind } from '../services/databaseSource';
import { TABLE_EXTENSIONS } from '../shared/fileFormat';
import { TableExporter } from '../services/TableExporter';
import { pickFormatAndSave } from '../shared/formatPicker';
import { samePath } from '../shared/samePath';
import { basename, dirname, extname, join } from 'path';

export class CsvWorkspacePanel extends BasePanel {
  private static readonly viewType = 'csvWorkspace';

  private activeTable: string = '';
  private pendingInitialUri?: vscode.Uri;
  /** Sheets whose rows left out were told about (once). */
  private readonly toldSkipped = new Set<string>();

  // ─── Public API ──────────────────────────────────────────────────────────

  static createOrShow(
    extensionUri: vscode.Uri,
    services: Services,
    initialUri?: vscode.Uri
  ): void {
    const panel = vscode.window.createWebviewPanel(
      CsvWorkspacePanel.viewType,
      'CSV Workspace',
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        enableForms: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'media')],
      }
    );

    const tableManager = new TableManager(services.engine);
    new CsvWorkspacePanel(panel, extensionUri, tableManager, services.engine, initialUri);
  }

  /** Show the database `uri` in the panel VS Code made as its editor (see DatabaseEditorProvider). */
  static showInEditor(panel: vscode.WebviewPanel, extensionUri: vscode.Uri, services: Services, uri: vscode.Uri): void {
    // Before the page: its script must be allowed to run
    panel.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'media')] };
    new CsvWorkspacePanel(panel, extensionUri, new TableManager(services.engine), services.engine, uri);
  }

  // ─── Constructor ─────────────────────────────────────────────────────────

  private constructor(
    panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    tableManager: TableManager,
    engine: DuckDbEngine,
    initialUri?: vscode.Uri
  ) {
    super(panel, extensionUri, tableManager, engine, defaultSidePanelOpener, buildWorkspaceHtml(panel.webview, extensionUri));
    if (initialUri) { this.pendingInitialUri = initialUri; }

    // Reload tables when the panel becomes visible again (user switches back to this tab).
    // This ensures edited files are re-read from disk.
    this.panel.onDidChangeViewState(
      async (e) => {
        if (e.webviewPanel.visible) {
          await this.reloadAllIfChanged();
        }
      },
      null,
      this.disposables
    );
  }

  // ─── BasePanel Implementation ────────────────────────────────────────────

  protected getActiveTableName(): string {
    return this.activeTable;
  }

  protected buildPayload(
    result: { rows: string[][]; rowids: number[]; filteredCount: number },
    meta: { headers: string[]; columnTypes: string[]; delimiter: string; rowCount: number; name: string }
  ): DataPagePayload {
    return {
      headers: meta.headers,
      columnTypes: meta.columnTypes,
      rows: result.rows,
      rowids: result.rowids,
      totalRows: meta.rowCount,
      filteredRows: result.filteredCount,
      delimiter: meta.delimiter,
      fileName: meta.name,
      // The grid keeps column widths and the selection per table (tables with the same columns included)
      tableName: meta.name,
      fileSize: 0,
      sort: this.viewState.sort,
      filters: this.viewState.filters,
      searchTerm: this.viewState.searchTerm,
      isDirty: false,
    };
  }

  protected async handleSubclassMessage(message: WebviewMessage): Promise<boolean> {
    switch (message.type) {
      case 'ready':
        if (this.pendingInitialUri) {
          await this.addTableFromUri(this.pendingInitialUri);
          this.pendingInitialUri = undefined;
        }
        this.sendTableList();
        return true;

      case 'addTable':
        await this.handleAddTable(message.filePath);
        return true;

      case 'removeTable':
        await this.handleRemoveTable(message.tableName);
        return true;

      case 'switchTable':
        await this.handleSwitchTable(message.tableName);
        return true;

      case 'saveAs':
        await this.handleSaveAs();
        return true;

      case 'cancelQuery':
        // Restarts the shared engine; every panel reloads in onEngineRestart.
        this.engine.cancel();
        return true;

      default:
        return false;
    }
  }

  protected onDispose(): void {
    this.tableManager.dropAllTables().catch(() => { /* best-effort cleanup on dispose */ });
  }

  protected async onEngineRestart(reason: EngineRestartReason): Promise<void> {
    if (this.tableManager.getLoadedTables().length === 0) { return; }
    this.postMessage({ type: 'loading', loading: true });
    try {
      const failed = await this.tableManager.reloadAfterRestart();
      if (failed.length > 0) {
        vscode.window.showWarningMessage(
          `DuckCSV: could not reload ${failed.map(t => t.name).join(', ')} after ${this.describeRestart(reason)}.`
        );
      }
      if (!this.tableManager.getTableMeta(this.activeTable)) {
        const tables = this.tableManager.getLoadedTables();
        this.activeTable = tables.length > 0 ? tables[0].name : '';
        this.viewState.reset();
      }
      this.sendTableList();
      if (this.activeTable) {
        await this.sendCurrentPage();
      } else {
        this.postMessage({ type: 'dataPage', data: this.emptyPayload() });
      }
    } finally {
      this.postMessage({ type: 'loading', loading: false });
    }
  }

  // ─── Workspace-specific Logic ────────────────────────────────────────────

  private async addTableFromUri(uri: vscode.Uri): Promise<void> {
    const fileName = fileNameOf(uri.fsPath) || 'file';
    await this.dropInlineQuery();
    this.postMessage({ type: 'loading', loading: true, message: `Loading ${fileName}...` });

    try {
      const name = await this.loadFile(uri);
      if (!this.activeTable) {
        await this.openDatabaseTable(name);
        this.activeTable = name;
        this.viewState.reset();
      }
      this.sendTableList();
      await this.sendCurrentPage();
      this.compactAfterLoad();
    } catch (error: unknown) {
      this.postError(error);
    } finally {
      this.postMessage({ type: 'loading', loading: false });
    }
  }

  /** Load a file: its table, or every table of a database. Returns the (first) table's name. */
  private async loadFile(uri: vscode.Uri): Promise<string> {
    const kind = await databaseKind(uri.fsPath).catch(() => undefined);
    if (!kind) {
      const extension = extname(uri.fsPath).slice(1).toLowerCase();
      if (DATABASE_EXTENSIONS.includes(extension)) {
        throw new Error(`"${fileNameOf(uri.fsPath)}" is not a DuckDB or SQLite database.`);
      }
      if (EXCEL_EXTENSIONS.includes(extension)) { throw new Error(`"${fileNameOf(uri.fsPath)}" is not an Excel workbook.`); }
      const meta = await this.tableManager.loadTable(uri);
      this.warnAboutRejectedRows(uri, meta);
      return meta.name;
    }
    const names = await this.tableManager.loadDatabase(uri);
    if (names.length === 0) { throw new Error(`"${fileNameOf(uri.fsPath)}" ${kind === 'excel' ? 'is empty' : 'has no tables'}.`); }
    return names[0];
  }

  private async handleAddTable(filePath: string): Promise<void> {
    if (filePath) {
      await this.addTableFromUri(vscode.Uri.file(filePath));
      return;
    }

    const uris = await vscode.window.showOpenDialog({
      canSelectMany: true,
      filters: { 'Data Files': [...TABLE_EXTENSIONS, ...EXCEL_EXTENSIONS, ...DATABASE_EXTENSIONS] },
      title: 'Add tables to workspace',
    });
    if (!uris || uris.length === 0) { return; }

    await this.dropInlineQuery();
    this.postMessage({ type: 'loading', loading: true });
    const looking = this.activeTable;
    try {
      for (const uri of uris) {
        // One that can't be read doesn't stop the others (they were loaded but not listed)
        try {
          const name = await this.loadFile(uri);
          if (!this.activeTable) {
            await this.openDatabaseTable(name);
            this.activeTable = name;
          }
        } catch (error: unknown) {
          this.postError(error);
        }
      }
      // The table looked at keeps its sort, filters and search
      if (this.activeTable !== looking) { this.viewState.reset(); }
      this.sendTableList();
      if (this.activeTable) { await this.sendCurrentPage(); }
      this.compactAfterLoad();
    } catch (error: unknown) {
      this.postError(error);
    } finally {
      this.postMessage({ type: 'loading', loading: false });
    }
  }

  private async handleRemoveTable(tableName: string): Promise<void> {
    await this.tableManager.dropTable(tableName);
    await this.dropInlineQuery();

    if (this.activeTable === tableName) {
      const tables = this.tableManager.getLoadedTables();
      const next = tables.length > 0 ? tables[0].name : '';
      this.activeTable = next && await this.openTable(next) ? next : '';
      this.viewState.reset();
    }

    this.sendTableList();

    if (this.activeTable) {
      await this.sendCurrentPage();
    } else {
      this.postMessage({ type: 'dataPage', data: this.emptyPayload() });
    }
  }

  private async handleSwitchTable(tableName: string): Promise<void> {
    const meta = this.tableManager.getTableMeta(tableName);
    if (!meta) { return; }
    if (!(await this.openTable(tableName))) {
      this.sendTableList(); // the list back on the table shown
      return;
    }
    await this.dropInlineQuery();
    this.activeTable = tableName;
    this.viewState.reset();
    this.sendTableList();
    await this.sendCurrentPage();
  }

  /** Make a table ready to be shown (a database's: see openDatabaseTable); says why when it can't be. */
  private async openTable(name: string): Promise<boolean> {
    const database = this.tableManager.getTableMeta(name)?.database;
    if (!database || database.opened) { return true; }
    this.postMessage({ type: 'loading', loading: true, message: `Opening ${name}...` });
    try {
      await this.openDatabaseTable(name);
      return true;
    } catch (error: unknown) {
      this.postError(error);
      return false;
    } finally {
      this.postMessage({ type: 'loading', loading: false });
    }
  }

  /** Save the table shown, all of it, as a CSV or Parquet file. */
  private async handleSaveAs(): Promise<void> {
    const meta = this.tableManager.getTableMeta(this.activeTable);
    if (!meta) { return; }
    const target = await pickFormatAndSave({
      defaultName: join(dirname(meta.filePath), `${meta.name.replace(/[\\/:*?"<>|]/g, '_')}.csv`),
      compression: meta.parquet?.compression,
    });
    if (!target) { return; }
    const path = target.uri.fsPath;
    for (const { filePath } of this.tableManager.getLoadedTables()) {
      if (await samePath(path, filePath)) {
        this.postError(new Error(`"${basename(path)}" is open in this workspace: choose another name.`));
        return;
      }
    }
    this.postMessage({ type: 'saving', saving: true });
    try {
      await new TableExporter(this.engine, this.tableManager).exportAuto(meta.name, path, {
        delimiter: TableExporter.delimiterFor(path, meta.delimiterChar), compression: target.compression,
      });
      this.postMessage({ type: 'savedCopy', fileName: basename(path) });
      vscode.window.setStatusBarMessage(`$(check) Saved a copy: ${basename(path)}`, 5000);
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : 'Failed to save file';
      this.postMessage({ type: 'saveFailed', message: reason });
      vscode.window.showErrorMessage(`DuckCSV: ${basename(path)} was not saved: ${reason.split('\n')[0]}`);
    } finally {
      this.postMessage({ type: 'saving', saving: false });
    }
  }

  private async openDatabaseTable(name: string): Promise<void> {
    await this.tableManager.openDatabaseTable(name);
    const meta = this.tableManager.getTableMeta(name);
    if (!meta?.skippedRows || this.toldSkipped.has(name)) { return; }
    this.toldSkipped.add(name);
    const rows = meta.skippedRows === 1 ? '1 row above the table is' : `${meta.skippedRows} rows above the table are`;
    void vscode.window.showInformationMessage(`DuckCSV: ${name}: ${rows} not shown.`);
  }

  /** Parts of the file that could not be read exactly: say so (and offer to show them). */
  private warnAboutRejectedRows(uri: vscode.Uri, meta: TableMeta): void {
    showReadIssues(uri, meta);
  }

  private sendTableList(): void {
    const tables: TableInfo[] = this.tableManager.getLoadedTables().map(meta => ({
      name: meta.name,
      headers: meta.headers,
      rowCount: meta.rowCount,
      // A database's table not shown yet: DuckDB's estimate, none for a view
      ...(meta.database && !meta.database.opened && !meta.database.counted ? { rows: meta.database.isView ? 'unknown' as const : 'estimated' as const } : {}),
      filePath: meta.filePath,
    }));
    this.postMessage({ type: 'tableList', tables, activeTable: this.activeTable });
  }

  private emptyPayload(): DataPagePayload {
    return {
      headers: [], columnTypes: [], rows: [], rowids: [],
      totalRows: 0, filteredRows: 0, delimiter: '', fileName: '',
      fileSize: 0, sort: { columnIndex: -1, direction: 'none' },
      filters: {}, searchTerm: '', isDirty: false,
    };
  }

  /**
   * Check all loaded tables for file changes on disk.
   * If any file was modified, reload it so the workspace shows fresh data.
   */
  private async reloadAllIfChanged(): Promise<void> {
    const tables = this.tableManager.getLoadedTables();
    if (tables.length === 0) { return; }

    // Find which files have changed
    const changed: { filePath: string; name: string; database: boolean }[] = [];
    for (const meta of tables) {
      try {
        const stat = await vscode.workspace.fs.stat(vscode.Uri.file(meta.filePath));
        if (meta.mtime !== undefined && stat.mtime !== meta.mtime) {
          changed.push({ filePath: meta.filePath, name: meta.name, database: !!meta.database });
        }
      } catch { /* file may not exist */ }
    }

    if (changed.length === 0) { return; }

    // Only reload the changed files (loadTable re-reads them from disk;
    // other tables and other panels are not touched).
    this.postMessage({ type: 'loading', loading: true });
    try {
      for (const t of changed.filter(c => !c.database)) {
        await this.tableManager.loadTable(vscode.Uri.file(t.filePath), t.name);
      }
      const databases = new Set(changed.filter(c => c.database).map(c => c.filePath));
      if (databases.size > 0) {
        await this.dropInlineQuery();
        for (const path of databases) { await this.tableManager.loadDatabase(vscode.Uri.file(path)); }
        // The table shown can be gone from the database
        if (!this.tableManager.getTableMeta(this.activeTable)) {
          this.activeTable = this.tableManager.getLoadedTables()[0]?.name ?? '';
          this.viewState.reset();
        }
        if (this.activeTable) { await this.openDatabaseTable(this.activeTable); }
      }
      this.sendTableList();
      if (this.activeTable) { await this.sendCurrentPage(); } else { this.postMessage({ type: 'dataPage', data: this.emptyPayload() }); }
    } catch (error: unknown) {
      this.postError(error);
    } finally {
      this.postMessage({ type: 'loading', loading: false });
    }
  }
}
