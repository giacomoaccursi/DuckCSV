/**
 * HTML template for the CSV Workspace webview.
 * Thin wrapper around the shared HTML shell.
 * Adds tables bar, table dropdown, and empty state.
 */

import * as vscode from 'vscode';
import { HtmlShellBuilder } from './HtmlShellBuilder';

export function buildWorkspaceHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const toolbarHtml = /* html */ `
    <div class="toolbar">
      <div class="toolbar-left">
        <button id="addTableBtn" class="btn" data-tooltip="Add files to the workspace: CSV, Parquet, JSON, Excel, DuckDB and SQLite databases">
          <svg width="16" height="16" viewBox="0 0 16 16">
            <path fill="currentColor" d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.5" fill="none" stroke-linecap="round"/>
          </svg>
          Add Table
        </button>
        <select id="tableDropdown" class="table-dropdown" data-tooltip="Select table to view">
          <option value="">No tables loaded</option>
        </select>
        <button id="saveAsBtn" class="btn" data-tooltip="Save the table shown as a CSV or Parquet file">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v4"/>
            <polyline points="7 3 7 8 15 8"/>
            <path d="M17 18l3 3 3-3"/>
            <line x1="20" y1="14" x2="20" y2="21"/>
          </svg>
        </button>
        <span id="saveStatus" class="save-status" role="status" aria-live="polite"></span>
        <input type="text" id="searchInput" class="search-input" placeholder="Search..." />
      </div>
      <div class="toolbar-right">
        <span id="stats" class="stats"></span>
      </div>
    </div>`;

  const extraSectionsHtml = /* html */ `
    <div id="tablesBar" class="tables-bar">
      <span class="tables-bar-label">Tables:</span>
      <div id="tablesBarList" class="tables-bar-list"></div>
    </div>
`;

  return new HtmlShellBuilder(webview, extensionUri)
    .title('CSV Workspace')
    .script('workspace.js')
    .toolbar(toolbarHtml)
    .extraSections(extraSectionsHtml)
    .queryBar()
    .loading()
    .build();
}
