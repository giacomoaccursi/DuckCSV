/**
 * CSV Preview Panel — single-file viewer with editing and manual save.
 * Always editable. Save writes to original file, Save As to a new file.
 */

import * as vscode from 'vscode';
import { basename, extname, join } from 'path';
import { mkdtemp, open, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { samePath } from '../shared/samePath';
import { rejectedRowsSavePrompt } from '../shared/rejectedRows';
import { showReadIssues } from './readIssues';
import { TableExporter } from '../services/TableExporter';
import { TableManager, TableMeta, isNestedType } from '../services/TableManager';
import { InlineEditError } from '../services/InlineQueryManager';
import { EngineRestartReason } from '../services/IQueryEngine';
import { Services } from '../services/Services';
import { defaultSidePanelOpener } from './SidePanelOpener';
import {
  CommandHistory, Command, EditCellCommand, InsertRowCommand, DeleteRowsCommand, BatchCommand,
  InsertColumnCommand, RenameColumnCommand, MoveColumnCommand, DeleteColumnCommand, RevertChangeCommand,
} from '../services/CommandHistory';
import { pickFormatAndSave } from '../shared/formatPicker';
import { WebviewMessage, DataPagePayload, RowMutationPayload } from '../types';
import { buildPreviewHtml } from './buildPreviewHtml';
import { BasePanel } from './BasePanel';
import { log } from '../shared/log';
import { fileFormat } from '../shared/fileFormat';
import { TextEncoding, UnencodableError } from '../shared/textEncoding';
import { ChangesPanel } from './ChangesPanel';
import { RevertPlan } from '../changes/revertPlans';
import { JsonPreview } from './JsonPreview';
import { JsonNode, JsonPath, pathText } from '../json/JsonDocument';
import { patchJson } from '../json/patchJson';

/** The editor DuckCSV is for Parquet files (see ParquetEditorProvider, package.json customEditors). */
export const PARQUET_EDITOR = 'duckcsv.parquet';

const RELOAD_FROM_DISK = 'Reload from Disk';
const DISCARD_CHANGES = 'Discard Changes';
/** Files larger than this (bytes) are compared with their progress in a notification. */
const LARGE_COMPARE = 30 * 1024 * 1024;
const KEEP_MY_CHANGES = 'Keep My Changes';
const OVERWRITE = 'Overwrite';
const SAVE_ANYWAY = 'Save Anyway';
const SAVE_AS_UTF8 = 'Save as UTF-8';

/** What a copy to look at only refuses (see readOnlyOf). */
const READ_ONLY_REFUSED = new Set<WebviewMessage['type']>([
  'save', 'undo', 'redo', 'jsonEdit', 'editCell', 'addRow', 'addRowAt', 'deleteRow', 'deleteRows', 'pasteCells', 'columnAction',
]);


export class CsvPreviewPanel extends BasePanel {
  private static readonly viewType = 'csvPreview';
  private static panels = new Map<string, CsvPreviewPanel>();

  private readonly tableExporter: TableExporter;
  private readonly commandHistory = new CommandHistory();

  private currentUri: vscode.Uri;
  private tableName: string = '';
  private fileName: string = '';
  private fileSize: number = 0;
  private isDirty: boolean = false;
  private lastMtime: number = 0;
  private reloading: boolean = false;
  /** mtime of an external change the user chose not to reload (don't ask again for it). */
  private acknowledgedMtime: number | undefined;
  private mutationQueue: Promise<void> = Promise.resolve();
  /** A JSON file: its tree; the list shown as the table (null: none, undefined: not chosen yet). */
  private readonly json: JsonPreview | undefined;
  private jsonTable: JsonPath | null | undefined;
  /** Its nested columns opened up; each column's keys then (by its name). */
  private jsonFlat = false;
  private jsonColumns: Map<string, string[]> | undefined;
  private jsonRoot: JsonNode | undefined;

  // ─── Public API ──────────────────────────────────────────────────────────

  /**
   * `readOnlyOf`: the file is a copy of something else to look at only (a
   * CSV's column of JSON): its name, and the folder to remove when it closes.
   */
  static createOrShow(
    extensionUri: vscode.Uri,
    services: Services,
    uri: vscode.Uri,
    viewColumn: vscode.ViewColumn | undefined,
    readOnlyOf?: { label: string; dir: string }
  ): void {
    const column = viewColumn || vscode.ViewColumn.Beside;
    const key = uri.toString();

    const existing = CsvPreviewPanel.panels.get(key);
    if (existing) {
      existing.panel.reveal(column);
      existing.reloadIfChanged();
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      CsvPreviewPanel.viewType,
      `Preview: ${basename(uri.fsPath)}`,
      column,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'media')],
      }
    );

    const instance = new CsvPreviewPanel(panel, extensionUri, services, uri, readOnlyOf);
    CsvPreviewPanel.panels.set(key, instance);
  }

  /** Show `uri` in the panel VS Code made as its editor (a Parquet file, see ParquetEditorProvider). */
  static showInEditor(panel: vscode.WebviewPanel, extensionUri: vscode.Uri, services: Services, uri: vscode.Uri): void {
    // Before the page: its script must be allowed to run
    panel.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'media')] };
    const instance = new CsvPreviewPanel(panel, extensionUri, services, uri);
    CsvPreviewPanel.panels.set(uri.toString(), instance);
  }

  // ─── Constructor ─────────────────────────────────────────────────────────

  private constructor(
    panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    private readonly services: Services,
    uri: vscode.Uri,
    private readonly readOnlyOf?: { label: string; dir: string }
  ) {
    // Each preview owns its TableManager (tables + materialized view): sharing
    // one between previews let mutations in one panel touch another's view.
    const tableManager = new TableManager(services.engine);
    const json = fileFormat(uri.fsPath) === 'json';
    super(panel, extensionUri, tableManager, services.engine, defaultSidePanelOpener, buildPreviewHtml(panel.webview, extensionUri, !!readOnlyOf, json));
    this.tableExporter = new TableExporter(services.engine, tableManager);
    this.currentUri = uri;
    if (json) { this.json = new JsonPreview(uri.fsPath, message => this.postMessage(message), dirty => this.jsonChanged(dirty)); }
    this.historyService = services.queryHistory;
    this.historyKey = uri.fsPath;

    // Reload when the panel becomes visible again (user switches back to this tab).
    this.panel.onDidChangeViewState(
      async (e) => {
        if (e.webviewPanel.visible) {
          await this.reloadIfChanged();
        }
      },
      null,
      this.disposables
    );
  }

  // ─── BasePanel Implementation ────────────────────────────────────────────

  protected getActiveTableName(): string {
    return this.tableName;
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
      // A Parquet file has no delimiter: its format and compression instead
      delimiter: this.fileFormatLabel() ?? meta.delimiter,
      fileName: this.fileName,
      // A JSON file's list inside it: the SQL hint names its path, not the file
      sourceName: this.json && this.jsonTable && this.jsonTable.length > 0 ? this.fileName + pathText(this.jsonTable).slice(1) : undefined,
      jsonTables: this.tableManager.jsonTablesOf(this.tableName),
      fileSize: this.fileSize,
      sort: this.viewState.sort,
      filters: this.viewState.filters,
      searchTerm: this.viewState.searchTerm,
      isDirty: this.isDirty,
      tableName: this.tableName,
      // A JSON file: a nested value is read from the file when inspected (see 'cellValue')
      nestedOnDemand: this.json ? true : undefined,
    };
  }

  /** "Parquet · SNAPPY" for a Parquet file, "JSON", undefined for a CSV (its delimiter is shown). */
  private fileFormatLabel(): string | undefined {
    const file = this.tableManager.getTableMeta(this.tableName);
    if (file?.format === 'json') { return 'JSON'; }
    return file?.format === 'parquet' ? `Parquet · ${file.parquet?.compression ?? 'ZSTD'}` : undefined;
  }

  protected async handleSubclassMessage(message: WebviewMessage): Promise<boolean> {
    // A copy to look at only (a CSV's column of JSON): changes go to where it comes from
    if (this.readOnlyOf && READ_ONLY_REFUSED.has(message.type)) {
      const refused = `This is ${this.readOnlyOf.label}, to look at only: change it in its table.`;
      if (message.type === 'jsonEdit') {
        this.postMessage({ type: 'jsonFailed', requestId: message.requestId, message: refused });
      } else {
        this.postError(new Error(refused));
      }
      return true;
    }
    // A JSON file: changed from its tree and from its table, both changes in the file's history
    if (this.json) {
      const json = this.json;
      switch (message.type) {
        case 'save':
          await this.serialize(() => this.saveJson());
          return true;
        case 'undo':
        case 'redo': {
          const direction = message.type;
          await this.serialize(() => this.stepJson(direction));
          return true;
        }
        case 'jsonEdit':
          await this.serialize(() => json.handle(message).then(() => undefined));
          return true;
        case 'editCell':
          await this.serialize(() => this.jsonEditCell(message.rowid, message.columnIndex, message.value));
          return true;
        case 'addRow':
          await this.serialize(() => this.jsonAddRow());
          return true;
        case 'addRowAt':
          await this.serialize(() => this.jsonAddRow({ rowid: message.rowid, position: message.position }));
          return true;
        case 'deleteRow':
          await this.serialize(() => this.jsonDeleteRows({ type: 'deleteRows', rowids: [message.rowid] }));
          return true;
        case 'deleteRows':
          await this.serialize(() => this.jsonDeleteRows(message));
          return true;
        case 'pasteCells':
          await this.serialize(() => this.handlePaste(message));
          return true;
        case 'columnAction':
          this.postError(new Error("The columns of a JSON file's table are its keys: rename or remove them in the tree."));
          return true;
        case 'cellValue': {
          // A nested value of the file's table, as the file has it: DuckDB's has every key
          // of its column, null where an item has none (shown, then written back, as null)
          const types = this.tableManager.getTableMeta(this.tableName)?.columnTypes ?? [];
          if (!this.jsonTable || this.inlineQuery.isActive() || !isNestedType(types[message.columnIndex])) { break; }
          const text = await this.rowPath(message.rowid, message.columnIndex).then(path => json.valueAt(path), () => undefined);
          if (text === undefined) { break; }
          this.postMessage({ type: 'cellValue', data: { rowid: message.rowid, columnIndex: message.columnIndex, text, json: text } });
          return true;
        }
        case 'jsonShowRow':
          try {
            this.postMessage({ type: 'jsonRevealPath', path: await this.rowPath(message.rowid, message.columnIndex) });
          } catch (error: unknown) {
            this.postMessage({ type: 'jsonFailed', message: this.json!.named(error).message });
          }
          return true;
      }
      if (await json.handle(message)) { return true; }
    }
    switch (message.type) {
      case 'ready':
        await this.loadDocument('open');
        this.sendHistory();
        return true;
      case 'jsonShowTable':
        if (message.flat !== undefined) { this.jsonFlat = message.flat; }
        await this.serialize(() => this.showJsonTable(message.path));
        return true;
      // Mutations run one at a time, in the order they were requested
      case 'editCell':
        await this.serialize(() => this.handleEditCell(message.rowid, message.columnIndex, message.value));
        return true;
      case 'addRow':
        await this.serialize(() => this.handleAddRow());
        return true;
      case 'addRowAt':
        await this.serialize(() => this.handleAddRowAt(message.rowid, message.position));
        return true;
      case 'deleteRow':
        await this.serialize(() => this.handleDeleteRow(message.rowid));
        return true;
      case 'deleteRows':
        await this.serialize(() => this.handleDeleteRows(message));
        return true;
      case 'pasteCells':
        await this.serialize(() => this.handlePaste(message));
        return true;
      case 'columnAction':
        await this.serialize(() => this.handleColumnAction(message.action, message.columnIndex));
        return true;
      case 'openColumnAsJson':
        await this.openColumnAsJson(message.columnIndex);
        return true;
      case 'save':
        await this.serialize(() => this.handleSave());
        return true;
      case 'saveAs':
        await this.serialize(() => this.handleSaveAs());
        return true;
      case 'showChanges':
        // After the changes asked for before it
        await this.serialize(() => this.showChanges());
        return true;
      case 'discardChanges':
        await this.serialize(() => this.discardChanges());
        return true;
      case 'cancelQuery':
        // Restarts the shared engine; every panel (this one included) reloads
        // its tables in onEngineRestart.
        this.engine.cancel();
        return true;
      case 'undo':
        await this.serialize(() => this.handleUndo());
        return true;
      case 'redo':
        await this.serialize(() => this.handleRedo());
        return true;
      case 'fileInfo':
        try {
          this.postMessage({ type: 'fileInfo', data: await this.tableManager.getFileInfo(this.tableName) });
        } catch (error: unknown) {
          this.postError(error);
        }
        return true;
      case 'openWorkspace':
        await vscode.commands.executeCommand('duckcsv.workspace', this.currentUri);
        return true;
      default:
        return false;
    }
  }

  protected onDispose(): void {
    // Rows kept for undoing deletes go with the history
    this.commandHistory.clear();
    if (this.readOnlyOf) { rm(this.readOnlyOf.dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => { /* best effort */ }); }
    this.json?.dispose().catch(() => { /* best effort */ });
    // Only our own entry: after Save As another preview may own this key
    if (CsvPreviewPanel.panels.get(this.currentUri.toString()) === this) {
      CsvPreviewPanel.panels.delete(this.currentUri.toString());
    }

    ChangesPanel.previewClosed(this.currentUri.fsPath, this.isDirty);
    if (this.isDirty) {
      // Can't show async dialog in dispose — just warn
      vscode.window.showWarningMessage('DuckCSV: Unsaved changes were lost.');
    }

    if (this.tableName) {
      this.tableManager.dropTable(this.tableName).catch(() => { /* best-effort cleanup on dispose */ });
    }
  }

  protected async onEngineRestart(reason: EngineRestartReason): Promise<void> {
    if (!this.tableName) { return; }
    // A JSON file's changes are in its tree, not in DuckDB: only its table is loaded again
    if (this.json) { await this.loadDocument('restart'); return; }
    if (this.isDirty) {
      vscode.window.showWarningMessage(this.saving
        ? `DuckCSV: ${this.fileName} was NOT saved (the file on disk is unchanged), and its unsaved changes were lost because ${this.describeRestart(reason)} while saving.`
        : `DuckCSV: unsaved changes to ${this.fileName} were lost because ${this.describeRestart(reason)}.`
      );
    }
    // The edits are gone as of now, not when the reload finishes
    this.setDirty(false);
    ChangesPanel.outOfDate(this.currentUri.fsPath, 'changed');
    this.commandHistory.clear();
    await this.loadDocument('restart');
  }

  // ─── Save ────────────────────────────────────────────────────────────────

  private async handleSave(): Promise<void> {
    await this.doExport(this.currentUri.fsPath);
  }

  private async handleSaveAs(): Promise<void> {
    const target = await pickFormatAndSave({
      defaultName: this.currentUri.fsPath,
      defaultExtension: this.currentUri.fsPath.endsWith('.tsv') ? 'tsv' : 'csv',
      compression: this.tableManager.getTableMeta(this.tableName)?.parquet?.compression,
      jsonExtension: this.json ? extname(this.currentUri.fsPath).slice(1).toLowerCase() || 'json' : undefined,
    });
    if (!target) { return; }
    if (target.format === 'json') {
      await this.saveJsonCopy(target.uri.fsPath);
      return;
    }
    if (!this.tableName) {
      this.postMessage({ type: 'saveFailed', message: 'No list of the file is shown as the table: choose one, or save the file as JSON.' });
      return;
    }
    await this.doExport(target.uri.fsPath, target.compression);
  }

  /** Save As JSON: the file with its changes, written elsewhere (or saved, over itself); the tab stays on it. */
  private async saveJsonCopy(outputPath: string): Promise<void> {
    if (await samePath(outputPath, this.currentUri.fsPath)) {
      await this.saveJson();
      return;
    }
    this.postMessage({ type: 'saving', saving: true });
    try {
      await this.json!.saveCopy(outputPath);
      this.postMessage({ type: 'savedCopy', fileName: basename(outputPath) });
      vscode.window.setStatusBarMessage(`$(check) Saved a copy: ${basename(outputPath)}`, 5000);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.postMessage({ type: 'saveFailed', message });
      vscode.window.showErrorMessage(`DuckCSV: ${basename(outputPath)} was not saved: ${message.split('\n')[0]}`);
    } finally {
      this.postMessage({ type: 'saving', saving: false });
    }
  }

  /** A save is being written (an engine restart meanwhile means it was not). */
  private saving = false;

  private async doExport(outputPath: string, compression?: string, encoding?: TextEncoding): Promise<void> {
    const toSource = await samePath(outputPath, this.currentUri.fsPath);
    if (toSource && this.json) {
      this.postError(new Error(`Save As writes the table as a CSV or Parquet file, not over ${this.fileName}: use Save to save the JSON file.`));
      return;
    }
    if (toSource && !(await this.confirmOverwriteSource())) { return; }

    // A copy follows its extension (.tsv → tabs); saving in place keeps the file's delimiter
    const meta = this.tableManager.getTableMeta(this.tableName);
    const delimiter = toSource || !meta ? undefined : TableExporter.delimiterFor(outputPath, meta.delimiterChar);

    this.postMessage({ type: 'saving', saving: true });
    this.saving = true;
    const started = Date.now();
    try {
      await this.tableExporter.exportAuto(this.tableName, outputPath, { delimiter, compression, encoding });

      // Save As another file writes a copy (a CSV file saved as Parquet…): the
      // preview stays on its file, with its changes still to save there; the
      // copy is not opened (it became the preview: the file was gone from it)
      if (!toSource) {
        this.postMessage({ type: 'savedCopy', fileName: basename(outputPath) });
        vscode.window.setStatusBarMessage(`$(check) Saved a copy: ${basename(outputPath)}`, 5000);
        log(`saved a copy of ${this.fileName} as ${basename(outputPath)} in ${Date.now() - started} ms`);
        return;
      }

      // The file now holds exactly the table: no unreadable rows / quote issues
      // left, and its mtime is the one we know (no "changed on disk" prompt)
      const stat = await vscode.workspace.fs.stat(this.currentUri).then(st => st, () => undefined);
      if (stat) {
        this.lastMtime = stat.mtime;
        this.fileSize = stat.size;
      }
      this.acknowledgedMtime = undefined;
      this.tableManager.markSavedTo(this.tableName, this.currentUri.fsPath, stat?.mtime ?? this.lastMtime, delimiter, encoding);

      this.commandHistory.markSaved();
      this.setDirty(false);
      ChangesPanel.outOfDate(this.currentUri.fsPath, 'saved');
      this.postMessage({ type: 'saved', fileName: this.fileName });
      vscode.window.setStatusBarMessage(`$(check) Saved ${this.fileName}`, 5000);
      log(`saved ${this.fileName} in ${Date.now() - started} ms`);
      await this.sendCurrentPage();
    } catch (error: unknown) {
      // Characters its encoding (Windows-1252) can't hold: saved as UTF-8, if the user wants
      if (error instanceof UnencodableError && encoding === undefined) {
        this.saving = false;
        this.postMessage({ type: 'saving', saving: false });
        const choice = await vscode.window.showWarningMessage(
          `${basename(outputPath)} is written in Windows-1252, which can't hold ${error.characters.map(c => JSON.stringify(c)).join(', ')}. ` +
          'Save it as UTF-8 instead? (Excel reads it too.)',
          { modal: true }, SAVE_AS_UTF8
        );
        if (choice === SAVE_AS_UTF8) { await this.doExport(outputPath, compression, 'utf-8'); return; }
        this.postMessage({ type: 'saveFailed', message: `Not saved: Windows-1252 can't hold ${error.characters.join(' ')}` });
        return;
      }
      const msg = error instanceof Error ? error.message : 'Failed to save file';
      // The engine stopped while writing: its restart has already reloaded the
      // file (and said the edits were lost); the file itself was not written
      const reason = this.isTransientEngineError(error) ? 'DuckDB stopped while writing it' : msg;
      this.postMessage({ type: 'saveFailed', message: reason });
      vscode.window.showErrorMessage(`DuckCSV: ${basename(outputPath)} was not saved: ${reason.split('\n')[0]}`);
      log(`not saved ${basename(outputPath)}: ${msg.split('\n')[0]}`);
    } finally {
      this.saving = false;
      this.postMessage({ type: 'saving', saving: false });
    }
  }

  /**
   * Before overwriting the source file: ask if it changed on disk since it was
   * loaded, or if saving would remove/rewrite parts DuckCSV could not read.
   */
  private async confirmOverwriteSource(): Promise<boolean> {
    const onDisk = await vscode.workspace.fs.stat(this.currentUri).then(st => st.mtime, () => undefined);
    if (onDisk !== undefined && onDisk !== this.lastMtime) {
      const choice = await vscode.window.showWarningMessage(
        `${this.fileName} changed on disk since it was loaded. Overwrite it with your version?`,
        { modal: true }, OVERWRITE
      );
      if (choice !== OVERWRITE) { return false; }
    }
    const meta = this.tableManager.getTableMeta(this.tableName);
    const prompt = meta && rejectedRowsSavePrompt(this.fileName, meta);
    if (prompt) {
      const choice = await vscode.window.showWarningMessage(prompt, { modal: true }, SAVE_ANYWAY);
      if (choice !== SAVE_ANYWAY) { return false; }
    }
    return true;
  }

  // ─── Data Loading ────────────────────────────────────────────────────────

  /**
   * Load the file (`open`: first, `changed`: again after it changed on disk,
   * `restart`: into the engine started again).
   */
  private async loadDocument(reason: 'open' | 'changed' | 'restart'): Promise<void> {
    this.postMessage({ type: 'loading', loading: true });
    const started = Date.now();

    try {
      const stat = await vscode.workspace.fs.stat(this.currentUri);
      this.fileSize = stat.size;
      this.fileName = basename(this.currentUri.fsPath);
      this.lastMtime = stat.mtime;

      this.postMessage({ type: 'loading', loading: true, message: `Loading ${this.fileName} (${this.formatSize(this.fileSize)})...` });

      if (this.json) {
        await this.loadJson(reason);
        this.panel.title = this.readOnlyOf ? `${this.readOnlyOf.label} (read-only)` : this.fileName;
        log(`opened ${this.fileName} (${this.formatSize(this.fileSize)}) in ${Date.now() - started} ms`);
        return;
      }

      // Reuse our table name on reload; on first load the TableManager adds a
      // suffix if another panel already uses the name derived from the file.
      const tableName = this.tableName || TableManager.baseTableName(this.currentUri);
      const meta = await this.tableManager.loadTable(this.currentUri, tableName, stat.mtime);
      this.tableName = meta.name;
      // New data: the undo history (and an acknowledged external change) no longer apply
      this.commandHistory.clear();
      this.acknowledgedMtime = undefined;

      showReadIssues(this.currentUri, meta);

      this.panel.title = `${this.fileName}`;
      const loaded = Date.now();
      await this.sendCurrentPage();
      this.compactAfterLoad();
      log(`opened ${this.fileName} (${this.formatSize(this.fileSize)}, ${meta.rowCount.toLocaleString('en-US')} rows) in ${Date.now() - started} ms: loading ${loaded - started} ms, first page ${Date.now() - loaded} ms`);
    } catch (error: unknown) {
      this.postError(error);
    } finally {
      this.postMessage({ type: 'loading', loading: false });
    }
  }

  // ─── JSON ────────────────────────────────────────────────────────────────

  /**
   * A JSON file: its tree, and the list chosen as the table (at first the
   * one its shape suggests, see JsonDocument.tableToOpen). After an engine
   * restart only the table is loaded again; after a change on disk the file
   * is read again, and its table too if its list is still there.
   */
  private async loadJson(reason: 'open' | 'changed' | 'restart'): Promise<void> {
    const json = this.json!;
    if (reason !== 'restart' || !this.jsonRoot) {
      const { root, table } = await json.open();
      this.jsonRoot = root;
      if (this.jsonTable === undefined || (this.jsonTable && !(await json.isList(this.jsonTable)))) {
        this.jsonTable = table;
      }
    }
    const path = this.jsonTable ?? null;
    // Opened in the tree: its list's table is read when asked for (Table); read again only if it was
    const loaded = path !== null && reason !== 'open' && this.tableName !== '';
    if (loaded) {
      await this.loadJsonTable(path, reason === 'changed');
    } else if (path === null) {
      await this.dropJsonTable();
    }
    await this.postJsonView(path, reason === 'open' ? 'tree' : undefined, reason !== 'restart', loaded);
    if (loaded) {
      await this.sendCurrentPage();
      this.compactAfterLoad();
    }
  }

  /** After a change in the tree (or its undo): the tab's title says whether there is something to save. */
  private jsonChanged(dirty: boolean): void {
    this.edits++;
    this.setDirty(dirty);
    ChangesPanel.outOfDate(this.currentUri.fsPath, 'changed');
  }

  /** Write the tree's changes to the JSON file (only the bytes changed differ). */
  private async saveJson(): Promise<void> {
    this.postMessage({ type: 'saving', saving: true });
    try {
      await this.json!.save();
      // Our own change on disk: not one to reload
      const stat = await vscode.workspace.fs.stat(this.currentUri);
      this.lastMtime = stat.mtime;
      this.fileSize = stat.size;
      this.acknowledgedMtime = undefined;
      ChangesPanel.outOfDate(this.currentUri.fsPath, 'saved');
      this.postMessage({ type: 'saved', fileName: this.fileName });
      vscode.window.setStatusBarMessage(`$(check) Saved ${this.fileName}`, 5000);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.postMessage({ type: 'saveFailed', message });
      vscode.window.showErrorMessage(`DuckCSV: ${this.fileName} was not saved: ${message.split('\n')[0]}`);
    } finally {
      this.postMessage({ type: 'saving', saving: false });
    }
  }

  /** Undo or redo the JSON file's last change; one made from the table changes it back too. */
  private async stepJson(direction: 'undo' | 'redo'): Promise<void> {
    try {
      const change = await this.json!.step(direction);
      const command = change?.table;
      if (!command) { return; }
      if (command instanceof EditCellCommand) {
        await this.confirmCell(command.rowid, command.columnIndex);
      } else if (command instanceof InsertRowCommand || command instanceof DeleteRowsCommand) {
        this.postMessage({ type: 'rowMutation', data: await this.rowCounts() });
      } else {
        await this.sendCurrentPage();
      }
    } catch (error: unknown) {
      this.postError(error);
    }
  }

  /**
   * The list the table shows, to change from it: not a query's result, nor
   * the lists of every item (a table of several lists).
   */
  private jsonTablePath(): JsonPath {
    if (this.inlineQuery.isActive()) {
      throw new Error("A query's result is read-only: clear the query to change the table (and the file).");
    }
    const path = this.jsonTable;
    if (!path) { throw new Error('No list of the file is shown as the table.'); }
    if (path.includes('*')) {
      throw new Error(`The table of ${this.fileName}${pathText(path).slice(1)} puts together the lists of every item: it is read-only. Change them in the tree, or show one of them as a table.`);
    }
    return path;
  }

  /**
   * Where a row of the table is in the file (and its cell, with a column):
   * its item of the list; in the lists of every item, through the index of
   * its item (parent_index) and its place among that item's rows.
   */
  private async rowPath(rowid: number, columnIndex?: number): Promise<JsonPath> {
    const path = this.jsonTable;
    if (!path || this.inlineQuery.isActive()) { throw new Error("A query's result is not in the file as such: clear the query to find its rows in the tree."); }
    const headers = this.tableManager.getTableMeta(this.tableName)?.headers ?? [];
    const key = columnIndex === undefined ? undefined : headers[columnIndex];
    const keys = key === undefined ? [] : this.columnKeys(key);
    const star = path.indexOf('*');
    let itemPath: JsonPath;
    if (star < 0) {
      const place = (await this.tableManager.rowPlaces(this.tableName, [rowid])).get(rowid);
      if (place === undefined) { throw new Error('This row is no longer in the table.'); }
      itemPath = [...path, place];
    } else {
      // The index at each "*": parent_index, parent_index_2…
      const stars = path.filter(p => p === '*').length;
      const groups = Array.from({ length: stars }, (_, i) => (i === 0 ? 'parent_index' : `parent_index_${i + 1}`));
      const found = await this.tableManager.rowPlaceInGroup(this.tableName, rowid, groups);
      if (!found) { throw new Error('This row is no longer in the table.'); }
      let level = 0;
      itemPath = [...path.map(p => (p === '*' ? Number(found.groups[level++]) : p)), found.place];
      // Its own columns: not those the table added
      if (key === 'parent_id' || key === 'value' || (key !== undefined && groups.includes(key))) { return itemPath; }
    }
    return [...itemPath, ...keys];
  }

  /** The keys of a column's value in its item (a nested column opened up: several). */
  private columnKeys(column: string): string[] {
    return this.jsonColumns?.get(column) ?? [column];
  }

  /** The value of a cell, as the JSON to write in the file (`typed`: what was typed, kept as written). */
  private async cellJson(rowid: number, columnIndex: number, typed: string): Promise<string> {
    const meta = this.tableManager.getTableMeta(this.tableName)!;
    const type = (meta.columnTypes[columnIndex] ?? '').toUpperCase();
    if (isNestedType(type)) {
      // As typed, if JSON (the inspector's): what DuckDB keeps has every key of its column, null where none was
      try {
        JSON.parse(typed);
        return typed.trim();
      } catch { /* DuckDB's own way of writing it: as DuckDB read it */ }
      const json = await this.tableManager.getCellJson(this.tableName, rowid, columnIndex);
      return json ? json : 'null';
    }
    const { text } = await this.tableManager.getCellValue(this.tableName, rowid, columnIndex);
    if (text === null) { return 'null'; }
    // A column of numbers or booleans (text written in it made it a text column:
    // its numbers and booleans stay numbers and booleans in the file)
    const types = `${type} ${(meta.originalTypes[columnIndex] ?? '').toUpperCase()}`;
    const number = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;
    if (/INT|DOUBLE|FLOAT|REAL|DECIMAL|NUMERIC/.test(types) && number.test(typed.trim())) { return typed.trim(); }
    if (/BOOLEAN/.test(types) && /^(true|false)$/i.test(text)) { return text.toLowerCase(); }
    if (type === 'JSON') {
      try { JSON.parse(typed); return typed.trim(); } catch { return JSON.stringify(typed); }
    }
    // Text, dates and times: as typed (a date stays written as it was typed)
    return JSON.stringify(typed);
  }

  /** A cell changed in the table: in the table, and in the file (that key of that item). */
  private async jsonEditCell(rowid: number, columnIndex: number, value: string): Promise<void> {
    let previous = '';
    try {
      previous = await this.tableManager.getCellText(this.tableName, rowid, columnIndex);
      value = this.keptJsonText(this.tableName, columnIndex, previous, value);
      const path = this.jsonTablePath();
      const key = this.tableManager.getTableMeta(this.tableName)!.headers[columnIndex];
      const command = new EditCellCommand(this.tableManager, this.tableName, rowid, columnIndex, value);
      await command.execute();
      try {
        const place = (await this.tableManager.rowPlaces(this.tableName, [rowid])).get(rowid)!;
        const json = await this.cellJson(rowid, columnIndex, value);
        const keys = this.columnKeys(key);
        await this.json!.fromTable(async (doc, done) => { done.push(...await doc.setKeys([...path, place], keys, json)); }, command, [...path, place], [...path, place, ...keys]);
      } catch (error) {
        await command.undo();
        throw error;
      }
      await this.confirmCell(rowid, columnIndex, value);
    } catch (error: unknown) {
      this.rejectEdit(rowid, columnIndex, previous, error);
    }
  }

  /** A row added to the table: an empty object added to the list, at the row's place. */
  private async jsonAddRow(at?: { rowid: number; position: 'above' | 'below' }): Promise<void> {
    try {
      const path = this.jsonTablePath();
      if (at) {
        const { sort, filters, searchTerm } = this.viewState;
        if (sort.direction !== 'none' || Object.values(filters).some(v => v.length > 0) || searchTerm) {
          throw new Error('Rows can be inserted above or below only in the file order: clear the sort, filters and search first (or add the row at the end).');
        }
      } else {
        // Appending clears filters/search so the new row is visible
        this.viewState.applyFilters({});
        this.viewState.applySearch('');
      }
      const command = new InsertRowCommand(this.tableManager, this.tableName, at);
      await command.execute();
      try {
        const id = command.rowids[0];
        const place = (await this.tableManager.rowPlaces(this.tableName, [id])).get(id)!;
        await this.json!.fromTable(async (doc, done) => { done.push(await doc.insert(path, place, '{}')); }, command, path, [...path, place]);
      } catch (error) {
        await command.undo();
        throw error;
      }
      this.postMessage({ type: 'rowMutation', data: await this.rowCounts() });
    } catch (error: unknown) {
      this.postError(error);
    }
  }

  /** Rows deleted from the table: their items removed from the list. */
  private async jsonDeleteRows({ rowids, startRow, endRow }: Extract<WebviewMessage, { type: 'deleteRows' }>): Promise<void> {
    try {
      const path = this.jsonTablePath();
      const ids = startRow !== undefined && endRow !== undefined
        ? await this.tableManager.displayedRowIds(this.tableName, startRow, endRow, this.viewState)
        : rowids ?? [];
      if (ids.length === 0) { return; }
      // From the last one up: the places of those before stay the same
      const places = [...(await this.tableManager.rowPlaces(this.tableName, ids)).values()].sort((a, b) => b - a);
      const command = new DeleteRowsCommand(this.tableManager, this.tableName, ids);
      await command.execute();
      try {
        await this.json!.fromTable(async (doc, done) => {
          for (const place of places) { done.push(await doc.remove([...path, place])); }
        }, command, path, path);
      } catch (error) {
        await command.undo();
        throw error;
      }
      this.postMessage({ type: 'rowMutation', data: await this.rowCounts() });
    } catch (error: unknown) {
      this.postError(error);
    }
  }

  /** The tree's root, the list shown as the table and the lists around it (to show one of them instead). */
  /** `loaded`: the table of `table` is read (else it is when the Table view is asked for). */
  private async postJsonView(table: JsonPath | null, view: 'tree' | 'table' | undefined, reset: boolean, loaded = true): Promise<void> {
    const tableLists = table ? await this.json!.listsAround(table) : [];
    this.postMessage({
      type: 'jsonView', root: this.jsonRoot!, fileName: this.fileName, fileSize: this.fileSize, table, tableLists, flat: this.jsonFlat, view, reset,
      tableLater: table !== null && !loaded ? true : undefined,
    });
  }

  /** Show the list at `path` as the table (asked from the tree). */
  private async showJsonTable(path: JsonPath): Promise<void> {
    this.postMessage({ type: 'loading', loading: true, message: `Reading ${this.fileName}${pathText(path).slice(1)}...` });
    try {
      await this.loadJsonTable(path, true);
      await this.postJsonView(path, 'table', false);
      await this.sendCurrentPage();
      this.compactAfterLoad();
    } catch (error: unknown) {
      // Back to the tree; the table shown before may be gone
      await this.postJsonView(this.tableName ? this.jsonTable ?? null : null, 'tree', false).catch(() => { /* the file is gone */ });
      this.postMessage({ type: 'jsonFailed', message: this.json!.named(error).message });
    } finally {
      this.postMessage({ type: 'loading', loading: false });
    }
  }

  /** Load the list at `path` as the table, in place of the one shown (`fresh`: its sort, filters and search cleared). */
  private async loadJsonTable(path: JsonPath, fresh: boolean): Promise<void> {
    const source = await this.json!.tableSource(path, this.jsonFlat);
    const same = this.jsonTable !== undefined && this.jsonTable !== null && pathText(this.jsonTable) === pathText(path);
    await this.dropJsonTable();
    // The changes made from the old table no longer change this one
    this.json!.forgetTable();
    if (fresh || !same) { this.viewState.reset(); }
    const meta = await this.tableManager.loadTable(source.uri, source.name);
    this.jsonColumns = source.columns;
    this.tableName = meta.name;
    this.jsonTable = path;
  }

  private async dropJsonTable(): Promise<void> {
    // A query's result was of the table replaced
    await this.inlineQuery.clear();
    this.commandHistory.clear();
    if (this.tableName) {
      const name = this.tableName;
      this.tableName = '';
      this.jsonTable = null;
      await this.tableManager.dropTable(name);
    }
  }

  // ─── Edit Handlers ───────────────────────────────────────────────────────

  private async handleEditCell(rowid: number, columnIndex: number, value: string): Promise<void> {
    if (this.inlineQuery.isActive()) {
      return this.handleInlineEdit(rowid, columnIndex, value);
    }
    let previousValue = '';
    try {
      previousValue = await this.tableManager.getCellText(this.tableName, rowid, columnIndex);
      value = this.keptJsonText(this.tableName, columnIndex, previousValue, value);
      // (the command keeps the cell as it was, for undo)
      const cmd = new EditCellCommand(this.tableManager, this.tableName, rowid, columnIndex, value);
      await this.commandHistory.execute(cmd);

      this.markDirty();
      await this.confirmCell(rowid, columnIndex, value);
    } catch (error: unknown) {
      this.rejectEdit(rowid, columnIndex, previousValue, error);
    }
  }

  /**
   * A cell of JSON (a CSV file's column of JSON, a JSON file's of objects)
   * changed from the inspector, which sends its whole value: the value put
   * in the text the cell had, so only what changed changes (its spaces,
   * line breaks, key order kept).
   */
  private keptJsonText(tableName: string, columnIndex: number, before: string, value: string): string {
    const meta = this.tableManager.getTableMeta(tableName);
    if (!meta || !this.tableManager.keepsJsonText(meta, columnIndex) || before.trim() === '' || value.trim() === '') { return value; }
    return patchJson(before, value);
  }

  /**
   * Send the grid one cell as stored (and the column types: an edit can
   * change them). `typed`: what was just typed, when it is what is stored
   * (a nested value typed as JSON is stored in DuckDB's form, read back).
   */
  private async confirmCell(rowid: number, columnIndex: number, typed?: string): Promise<void> {
    const updatedMeta = this.tableManager.getTableMeta(this.tableName);
    const nested = isNestedType(updatedMeta?.columnTypes[columnIndex]);
    const stored = nested || typed === undefined ? await this.tableManager.getCellText(this.tableName, rowid, columnIndex) : typed;
    const json = nested ? await this.tableManager.getCellJson(this.tableName, rowid, columnIndex) : undefined;
    this.postMessage({ type: 'cellEditConfirm', data: { rowid, columnIndex, value: stored, columnTypes: updatedMeta?.columnTypes, nested: json } });
  }

  /**
   * Edit of a cell of an inline query result. Allowed only when the result
   * column maps to a file column (InlineQueryManager) AND the file cell still
   * holds the value shown (layer 3): otherwise nothing is written.
   */
  private async handleInlineEdit(rowid: number, columnIndex: number, value: string): Promise<void> {
    try {
      const target = await this.inlineQuery.resolveEdit(rowid, columnIndex);
      const current = await this.tableManager.getCellState(target.baseTable, target.baseRowid, target.baseColumnIndex);
      if (current === undefined) {
        throw new InlineEditError('This row no longer exists in the file. Run the query again.');
      }
      if (current !== target.shown) {
        throw new InlineEditError('The file changed since the query ran: this cell no longer holds the value shown. Run the query again.');
      }

      const before = await this.tableManager.getCellText(target.baseTable, target.baseRowid, target.baseColumnIndex);
      value = this.keptJsonText(target.baseTable, target.baseColumnIndex, before, value);
      const cmd = new EditCellCommand(this.tableManager, target.baseTable, target.baseRowid, target.baseColumnIndex, value);
      await this.commandHistory.execute(cmd);
      this.reportStaleColumns(await this.inlineQuery.syncRowsFromBase([target.baseRowid]));
      if (await this.rerunIfResultRowsMoved()) { return; }

      this.markDirty();
      // The file row shown more than once: its other rows change too
      if (this.inlineQuery.rowsByOwnId()) { await this.sendCurrentPage(); return; }
      const inlineMeta = this.tableManager.getTableMeta(this.inlineQuery.getActiveTable() ?? '');
      this.postMessage({ type: 'cellEditConfirm', data: { rowid, columnIndex, value, columnTypes: inlineMeta?.columnTypes } });
    } catch (error: unknown) {
      // Put back exactly what the result shows (nothing was written)
      const displayed = await this.inlineQuery.displayedText(rowid, columnIndex).catch(() => '');
      this.rejectEdit(rowid, columnIndex, displayed, error);
    }
  }

  /** Computed columns of the query result that couldn't follow the edit. */
  private reportStaleColumns(columns: string[]): void {
    if (columns.length === 0) { return; }
    vscode.window.showInformationMessage(
      `DuckCSV: ${columns.length === 1 ? 'column' : 'columns'} ${columns.join(', ')} of the query result may be out of date ` +
      `after the edit (${columns.length === 1 ? 'it depends' : 'they depend'} on other rows or can't be recomputed). Run the query again to refresh.`
    );
  }

  /** Tell the webview to put the cell back as it was, and why. */
  private rejectEdit(rowid: number, columnIndex: number, value: string, error: unknown): void {
    this.postMessage({ type: 'cellEditRejected', data: { rowid, columnIndex, value } });
    this.postError(error);
  }

  /** Run mutations one at a time (edits, inserts, deletes, undo/redo, save). */
  private serialize(task: () => Promise<void>): Promise<void> {
    const run = this.mutationQueue.then(task, task);
    this.mutationQueue = run.catch(() => { /* errors are reported by each task */ });
    return run;
  }

  protected getInlineEditBase(): TableMeta | undefined {
    // A query's result on a JSON file's table is read-only
    return this.json ? undefined : this.tableManager.getTableMeta(this.tableName);
  }

  private async handleAddRow(): Promise<void> {
    if (this.rejectRowChangeDuringQuery()) { return; }
    // Appending clears filters/search so the new row is visible
    this.viewState.applyFilters({});
    this.viewState.applySearch('');
    await this.runRowCommand(new InsertRowCommand(this.tableManager, this.tableName));
  }

  private async handleAddRowAt(rowid: number, position: 'above' | 'below'): Promise<void> {
    // A position only means something in the file order: under a sort the row
    // would be placed by the sort, under a filter/search it would be hidden
    const { sort, filters, searchTerm } = this.viewState;
    if (sort.direction !== 'none' || Object.values(filters).some(v => v.length > 0) || searchTerm) {
      this.postError(new Error('Rows can be inserted above or below only in the file order: clear the sort, filters and search first (or add the row at the end).'));
      return;
    }
    await this.runRowCommand(new InsertRowCommand(this.tableManager, this.tableName, { rowid, position }));
  }

  private async handleDeleteRow(rowid: number): Promise<void> {
    await this.runRowCommand(new DeleteRowsCommand(this.tableManager, this.tableName, [rowid]));
  }

  private async handleDeleteRows({ rowids, startRow, endRow }: Extract<WebviewMessage, { type: 'deleteRows' }>): Promise<void> {
    if (this.rejectRowChangeDuringQuery()) { return; }
    try {
      // A selection larger than the rows the grid holds: the rows displayed in it, all of them
      const ids = startRow !== undefined && endRow !== undefined
        ? await this.tableManager.displayedRowIds(this.tableName, startRow, endRow, this.viewState)
        : rowids ?? [];
      if (ids.length === 0) { return; }
      await this.runRowCommand(new DeleteRowsCommand(this.tableManager, this.tableName, ids));
    } catch (error: unknown) {
      this.postError(error);
    }
  }

  /** Rows can't be inserted/deleted while a query result is shown (positions are the result's). */
  private rejectRowChangeDuringQuery(): boolean {
    if (!this.inlineQuery.isActive()) { return false; }
    this.postError(new Error("Rows can't be inserted or deleted while a query result is shown. Clear the query to edit the table."));
    return true;
  }

  /** Run an insert/delete through the undo history and report the real row counts. */
  private async runRowCommand(cmd: Command): Promise<void> {
    if (this.rejectRowChangeDuringQuery()) { return; }
    try {
      await this.commandHistory.execute(cmd);
      this.markDirty();
      this.postMessage({ type: 'rowMutation', data: await this.rowCounts() });
    } catch (error: unknown) {
      this.postError(error);
    }
  }

  private async rowCounts(): Promise<RowMutationPayload> {
    const meta = this.tableManager.getTableMeta(this.tableName);
    const totalRows = meta?.rowCount ?? 0;
    const filteredRows = await this.tableManager.getFilteredCount(this.tableName, this.viewState);
    const { filters, searchTerm } = this.viewState;
    return { totalRows, filteredRows, filters, searchTerm };
  }

  // ─── Columns ─────────────────────────────────────────────────────────────

  /** Insert, rename, delete or move a column: each one undo step. */
  private async handleColumnAction(action: Extract<WebviewMessage, { type: 'columnAction' }>['action'], index: number): Promise<void> {
    try {
      if (this.inlineQuery.isActive()) {
        throw new Error("A query's result has no columns to change: clear the query to change the table's.");
      }
      const meta = this.tableManager.getTableMeta(this.tableName);
      if (!meta || index < 0 || index >= meta.headers.length) { return; }
      const moved = (position: (old: number) => number | undefined) => this.moveViewColumns(position);
      let command: Command | undefined;
      switch (action) {
        case 'insertLeft':
        case 'insertRight': {
          let n = meta.headers.length + 1;
          while (meta.headers.some(h => h.toLowerCase() === `column${n}`)) { n++; }
          const name = await vscode.window.showInputBox({
            title: 'Insert Column', prompt: 'The new column\'s name', value: `column${n}`,
            validateInput: value => this.tableManager.checkColumnName(this.tableName, value),
          });
          if (name === undefined) { return; }
          command = new InsertColumnCommand(this.tableManager, this.tableName, action === 'insertLeft' ? index : index + 1, name, moved);
          break;
        }
        case 'rename': {
          const name = await vscode.window.showInputBox({
            title: 'Rename Column', prompt: `A new name for "${meta.headers[index]}"`, value: meta.headers[index],
            validateInput: value => this.tableManager.checkColumnName(this.tableName, value, index),
          });
          if (name === undefined || name === meta.headers[index]) { return; }
          command = new RenameColumnCommand(this.tableManager, this.tableName, index, meta.headers[index], name);
          break;
        }
        case 'delete':
          command = new DeleteColumnCommand(this.tableManager, this.tableName, index, moved);
          break;
        case 'moveLeft':
        case 'moveRight': {
          const to = action === 'moveLeft' ? index - 1 : index + 1;
          if (to < 0 || to >= meta.headers.length) { return; }
          command = new MoveColumnCommand(this.tableManager, this.tableName, index, to, moved);
          break;
        }
      }
      await this.commandHistory.execute(command);
      this.markDirty();
      await this.sendCurrentPage();
    } catch (error: unknown) {
      this.postError(error);
    }
  }

  /**
   * A CSV's column of JSON, opened in the JSON viewer (tree, its lists as
   * tables): its cells written as one JSON list to a file of its own, looked
   * at only.
   */
  private async openColumnAsJson(index: number): Promise<void> {
    try {
      const column = this.tableManager.getTableMeta(this.tableName)?.headers[index];
      if (column === undefined) { return; }
      const dir = await mkdtemp(join(tmpdir(), 'duckcsv-column-'));
      const name = `${basename(this.fileName, extname(this.fileName))}.${column.replace(/[^\p{L}\p{N}_-]/gu, '_')}.json`;
      const file = join(dir, name);
      const out = await open(file, 'w');
      try {
        await this.tableManager.writeJsonColumn(this.tableName, index, text => out.write(text).then(() => undefined));
      } finally {
        await out.close();
      }
      CsvPreviewPanel.createOrShow(this.extensionUri, this.services, vscode.Uri.file(file), vscode.ViewColumn.Beside, { label: `${this.fileName} › ${column}`, dir });
    } catch (error: unknown) {
      this.postError(error);
    }
  }

  /** The sort and filters follow their columns (a deleted column's are dropped). */
  private moveViewColumns(position: (old: number) => number | undefined): void {
    const view = this.viewState;
    if (view.sort.columnIndex >= 0) {
      const to = position(view.sort.columnIndex);
      view.applySort(to === undefined ? -1 : to, to === undefined ? 'none' : view.sort.direction);
    }
    const filters: Record<number, string[]> = {};
    for (const [index, values] of Object.entries(view.filters)) {
      const to = position(Number(index));
      if (to !== undefined) { filters[to] = values; }
    }
    view.applyFilters(filters);
  }

  // ─── Paste ───────────────────────────────────────────────────────────────

  /**
   * Cells pasted (from Excel, another table, this one): written from the
   * cell at displayed row `startRow`, column `startCol`, down and right;
   * rows added at the end when the table has too few; columns past its last
   * left out. One value over a selection fills it. All of it one undo step
   * (for a JSON file, in the file too).
   */
  private async handlePaste({ startRow, startCol, rows, fill }: Extract<WebviewMessage, { type: 'pasteCells' }>): Promise<void> {
    try {
      if (this.inlineQuery.isActive()) {
        throw new Error("Cells can't be pasted into a query's result: clear the query to paste into the table.");
      }
      const jsonPath = this.json ? this.jsonTablePath() : undefined;
      const meta = this.tableManager.getTableMeta(this.tableName);
      if (!meta || rows.length === 0) { return; }
      const block = fill && rows.length === 1 && rows[0].length === 1
        ? Array.from({ length: fill.rows }, () => Array<string>(fill.cols).fill(rows[0][0]))
        : rows;
      const width = Math.max(...block.map(r => r.length));
      const columns = Math.min(width, meta.headers.length - startCol);
      if (columns <= 0) { return; }
      const ids = await this.tableManager.displayedRowIds(this.tableName, startRow, startRow + block.length - 1, this.viewState);
      const commands: Command[] = [];
      const added: number[] = [];
      try {
        for (let i = ids.length; i < block.length; i++) {
          const insert = new InsertRowCommand(this.tableManager, this.tableName);
          await insert.execute();
          commands.push(insert);
          ids.push(insert.rowids[0]);
          added.push(insert.rowids[0]);
        }
        for (let r = 0; r < block.length; r++) {
          for (let c = 0; c < columns; c++) {
            const edit = new EditCellCommand(this.tableManager, this.tableName, ids[r], startCol + c, block[r][c] ?? '');
            await edit.execute();
            commands.push(edit);
          }
        }
        const batch = new BatchCommand(`Paste ${block.length} × ${columns}`, commands);
        if (jsonPath) {
          // The file: the items added, then each cell at its key
          const places = await this.tableManager.rowPlaces(this.tableName, ids);
          const cells: { place: number; keys: string[]; json: string }[] = [];
          for (let r = 0; r < block.length; r++) {
            for (let c = 0; c < columns; c++) {
              cells.push({ place: places.get(ids[r])!, keys: this.columnKeys(meta.headers[startCol + c]), json: await this.cellJson(ids[r], startCol + c, block[r][c] ?? '') });
            }
          }
          await this.json!.fromTable(async (doc, done) => {
            for (const id of added) { done.push(await doc.insert(jsonPath, places.get(id)!, '{}')); }
            for (const cell of cells) { done.push(...await doc.setKeys([...jsonPath, cell.place], cell.keys, cell.json)); }
          }, batch, jsonPath, jsonPath);
        } else {
          this.commandHistory.record(batch);
          this.markDirty();
        }
      } catch (error) {
        for (const command of [...commands].reverse()) { await command.undo().catch(() => { /* best effort */ }); }
        throw error;
      }
      if (width > columns) {
        vscode.window.showInformationMessage(`DuckCSV: ${width - columns} pasted ${width - columns === 1 ? 'column' : 'columns'} past the table's last ${width - columns === 1 ? 'was' : 'were'} left out.`);
      }
      await this.sendCurrentPage();
    } catch (error: unknown) {
      this.postError(error);
    }
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────

  /** Changes made so far (see showChanges: what was compared is what there is now). */
  private edits = 0;

  /** After a command (done, undone or redone): there is something to save unless every one since the last save is undone. */
  private markDirty(): void {
    this.edits++;
    this.setDirty(!this.commandHistory.isAtSaved());
    ChangesPanel.outOfDate(this.currentUri.fsPath, 'changed');
  }

  /** Whether there are changes to save: in the tab's title, and the Changes button shown. */
  private setDirty(dirty: boolean): void {
    if (dirty === this.isDirty) { return; }
    this.isDirty = dirty;
    this.panel.title = dirty ? `● ${this.fileName}` : this.fileName;
    this.postMessage({ type: 'dirty', dirty, comparable: this.comparable() });
  }

  /** The file's changes can be shown next to it: a file of the user's (not a copy to look at only). */
  private comparable(): boolean {
    return !this.readOnlyOf;
  }

  /**
   * The changes not saved, next to the file on disk: what Save would write
   * to it — exactly that, a CSV file's quoting or a dropped unreadable row
   * too — in a view of our own (ChangesPanel), where they can be put back
   * one by one: a text file's line by line, a Parquet file's row by row and
   * cell by cell.
   */
  private async showChanges(): Promise<void> {
    if (!this.comparable()) { return; }
    if (!this.isDirty) {
      vscode.window.showInformationMessage(`DuckCSV: ${this.fileName} has no changes to save.`);
      return;
    }
    const filePath = this.currentUri.fsPath;
    const parquet = fileFormat(filePath) === 'parquet';
    const large = parquet || this.fileSize > LARGE_COMPARE;
    const dir = await mkdtemp(join(tmpdir(), 'duckcsv-changes-'));
    let handedOver = false;
    const refresh = () => { this.serialize(() => this.showChanges()).catch(error => this.postError(error)); };
    const discard = () => { this.serialize(() => this.discardChanges()).catch(error => this.postError(error)); };
    // Compared, and it holds what the file does (the changes put back, an edit undone by hand): nothing to save
    const edits = this.edits;
    const identical = () => { if (this.edits === edits) { this.commandHistory.markSaved(); this.setDirty(false); } };
    // Its changes put back one by one (in turn with the edits: none made since it compared)
    const revert = (plan: RevertPlan, current: () => boolean) => this.serialize(() => this.revertChange(plan, current));
    try {
      const location = large ? vscode.ProgressLocation.Notification : vscode.ProgressLocation.Window;
      await vscode.window.withProgress({ location, title: `Comparing ${this.fileName}` }, async () => {
        if (parquet) {
          // Written as Save would (its compression, row groups and metadata), under a plain name DuckDB reads
          const copy = join(dir, 'not-saved.parquet');
          await this.tableExporter.exportAuto(this.tableName, copy);
          handedOver = true;
          await ChangesPanel.show(this.extensionUri, { kind: 'table', filePath, copyPath: copy, copyDir: dir, engine: this.engine, refresh, discard, revert, identical });
          return;
        }
        // What Save would write, written to a copy and read as the file is
        const copy = join(dir, this.fileName);
        const meta = this.json ? undefined : this.tableManager.getTableMeta(this.tableName);
        const layout = meta?.layout;
        const encoding = layout?.encoding;
        let written: TextEncoding | undefined = encoding;
        if (this.json) {
          await this.json.saveCopy(copy);
        } else {
          try {
            await this.tableExporter.exportTable(this.tableName, copy);
          } catch (error: unknown) {
            // Characters its encoding can't hold (Save asks to write it as UTF-8)
            if (!(error instanceof UnencodableError)) { throw error; }
            await this.tableExporter.exportTable(this.tableName, copy, { encoding: 'utf-8' });
            written = 'utf-8';
          }
        }
        handedOver = true;
        await ChangesPanel.show(this.extensionUri, {
          kind: 'text', filePath, copyPath: copy, copyDir: dir, savedEncoding: encoding, nowEncoding: written,
          header: !!layout?.header, refresh, discard, revert, identical, json: !!this.json,
          csv: layout && meta
            ? { delimiter: meta.delimiterChar, quote: layout.quote ?? '"', escape: layout.escape, header: layout.header, skip: layout.skipRows ?? 0 }
            : undefined,
        });
      });
    } catch (error: unknown) {
      this.postError(error);
    } finally {
      if (!handedOver) { rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => { /* best effort */ }); }
    }
  }

  /**
   * Put one change of the file back (from the Changes view), one step to
   * undo: a table's rows made the file's again (its columns must be the
   * file's), a JSON file's text. Not if the file changed since it was
   * compared (`current`: it hasn't).
   */
  private async revertChange(plan: RevertPlan, current: () => boolean): Promise<void> {
    if (!current()) { throw new Error('Changed since: compare again first.'); }
    // A JSON file's: its text (one change in its history)
    if (plan.kind === 'text') {
      if (!this.json) { throw new Error('Not a JSON file.'); }
      await this.json.revertText(plan.start, plan.end, plan.bytes);
      return;
    }
    const meta = this.tableManager.getTableMeta(this.tableName);
    if (!meta) { throw new Error('No table to put the change back in.'); }
    const names = meta.layout?.headerNames ?? meta.headers;
    if (plan.columns && !(plan.columns.length === names.length && plan.columns.every((name, i) => name === names[i]))) {
      throw new Error('Its columns changed since it was saved: undo the column changes, or discard all changes.');
    }
    // A row of another length: one the file was read without (it couldn't be), or columns added or removed
    const odd = plan.rows.find(row => row.length !== names.length);
    if (odd) {
      throw new Error(`A row of this change has ${odd.length} values, the table ${names.length} columns: undo, or discard all changes.`);
    }
    const command = new RevertChangeCommand(this.tableManager, this.tableName, plan);
    await this.commandHistory.execute(command);
    // Shown as after an undo (a query result shown brought up to date too)
    await this.showUndoRedo(command);
  }

  /**
   * Discard every change not saved: the file read again from disk, as it
   * is there (after asking: it can't be undone).
   */
  private async discardChanges(): Promise<void> {
    if (!this.isDirty || this.readOnlyOf) { return; }
    const choice = await vscode.window.showWarningMessage(
      `Discard all changes to ${this.fileName}? It is read again from disk; this can't be undone.`,
      { modal: true }, DISCARD_CHANGES
    );
    if (choice !== DISCARD_CHANGES) { return; }
    this.viewState.reset();
    // A query's result was of the rows discarded
    await this.inlineQuery.clear();
    this.commandHistory.clear();
    this.setDirty(false);
    // Nothing left to compare
    ChangesPanel.close(this.currentUri.fsPath);
    await this.loadDocument('changed');
  }

  private async handleUndo(): Promise<void> {
    if (!this.commandHistory.canUndo()) { return; }
    try {
      // The view needs no rebuild: values are read from the table, and each
      // command keeps the view's rows up to date (see TableManager)
      await this.showUndoRedo(await this.commandHistory.undo());
    } catch (error: unknown) {
      this.postError(error);
    }
  }

  private async handleRedo(): Promise<void> {
    if (!this.commandHistory.canRedo()) { return; }
    try {
      await this.showUndoRedo(await this.commandHistory.redo());
    } catch (error: unknown) {
      this.postError(error);
    }
  }

  /**
   * The grid after an undo or redo: no more than what changed, like the
   * edit, delete or insert itself — the whole page took 0.1–0.5 s to read on
   * a large Parquet file. A query result shown is brought up to date first.
   */
  private async showUndoRedo(cmd: Command | null): Promise<void> {
    // A query result shown (even one closed now, as it no longer runs): the whole grid
    const query = this.inlineQuery.isActive();
    await this.followRowsInResult(cmd);
    this.markDirty();
    if (!query && cmd instanceof EditCellCommand && cmd.tableName === this.tableName) {
      await this.confirmCell(cmd.rowid, cmd.columnIndex);
      return;
    }
    if (!query && (cmd instanceof InsertRowCommand || cmd instanceof DeleteRowsCommand)) {
      // The grid reads its rows again (low priority)
      this.postMessage({ type: 'rowMutation', data: await this.rowCounts() });
      return;
    }
    await this.sendCurrentPage();
  }

  /**
   * Reload when the file changed on disk. Queued with the mutations: a Save in
   * progress has already changed the file's mtime but not yet recorded it, and
   * a reload must not replace the table under a running edit.
   */
  private reloadIfChanged(): Promise<void> {
    return this.serialize(() => this.reloadIfChangedNow());
  }

  /**
   * After undo/redo changed the file while a query result is shown: rows
   * edited → copy their new values into the result; rows added or removed →
   * run the query again, so the result holds exactly the rows the query
   * selects now (WHERE, ORDER BY, LIMIT…), not a removed row left empty.
   * The grid's sort, filters and search on the result are kept.
   */
  private async followRowsInResult(cmd: Command | null): Promise<void> {
    if (!cmd || !this.inlineQuery.isActive()) { return; }
    const rowsChanged = cmd instanceof InsertRowCommand || cmd instanceof DeleteRowsCommand || (cmd instanceof RevertChangeCommand && cmd.movesRows);
    if (!rowsChanged) {
      this.reportStaleColumns(await this.inlineQuery.syncRowsFromBase(cmd.rowids));
      if (!this.inlineQuery.lastSyncMovedRows) { return; }
    }
    const sql = this.inlineQuery.getQuery()!;
    const result = await this.inlineQuery.executeInline(sql, this.getInlineEditBase());
    if (result.error) {
      // The query no longer runs: back to the table data (and its view), and say why
      await this.dropInlineQuery();
      this.postMessage({ type: 'queryError', message: result.error });
    }
  }

  /**
   * After an edit of a list / map column of a query result: DuckDB moved the
   * edited rows in the result table, so the query runs again (same rows,
   * in the query's order) and the grid is refreshed. Returns whether it did.
   */
  private async rerunIfResultRowsMoved(): Promise<boolean> {
    if (!this.inlineQuery.lastSyncMovedRows) { return false; }
    const sql = this.inlineQuery.getQuery();
    if (!sql) { return false; }
    const result = await this.inlineQuery.executeInline(sql, this.getInlineEditBase());
    if (result.error) {
      await this.dropInlineQuery();
      this.postMessage({ type: 'queryError', message: result.error });
    }
    this.markDirty();
    await this.sendCurrentPage();
    return true;
  }

  private async reloadIfChangedNow(): Promise<void> {
    // Skip if the document hasn't been loaded yet (initial load in progress)
    if (!this.tableName) { return; }
    // Prevent concurrent reloads (reveal + onDidChangeViewState can both trigger this)
    if (this.reloading) { return; }
    this.reloading = true;
    try {
      const stat = await vscode.workspace.fs.stat(this.currentUri).then(st => st, () => undefined);
      if (!stat || stat.mtime === this.lastMtime || stat.mtime === this.acknowledgedMtime) { return; }

      // Never discard unsaved edits without asking
      if (this.isDirty) {
        const choice = await vscode.window.showWarningMessage(
          `${this.fileName} changed on disk. Reload it and discard your unsaved changes?`,
          { modal: true }, RELOAD_FROM_DISK, KEEP_MY_CHANGES
        );
        if (choice !== RELOAD_FROM_DISK) {
          // Keep editing (dismissing counts as keeping): don't ask again for this version
          this.acknowledgedMtime = stat.mtime;
          return;
        }
      }
      this.viewState.reset();
      this.setDirty(false);
      ChangesPanel.outOfDate(this.currentUri.fsPath, 'changed');
      // A query's result was of the old rows: shown, an edit through it went
      // to the reloaded row with that id (another one, if it held the same value)
      await this.inlineQuery.clear();
      await this.loadDocument('changed');
    } finally {
      this.reloading = false;
    }
  }
}
