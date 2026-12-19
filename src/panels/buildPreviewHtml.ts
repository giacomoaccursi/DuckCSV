/**
 * HTML template builder for the CSV Preview webview.
 * Thin wrapper around the shared HTML shell.
 */

import * as vscode from 'vscode';
import { HtmlShellBuilder } from './HtmlShellBuilder';

export function buildPreviewHtml(webview: vscode.Webview, extensionUri: vscode.Uri, readOnly = false, json = false): string {
  // A JSON file: a tree, nested tables (the grid), and a list of it as the table
  const viewSwitch = !json ? '' : /* html */ `
        <div class="json-switch" role="group" aria-label="View">
          <button id="jsonTreeBtn" class="btn" data-tooltip="Show the file as a tree">Tree</button>
          <button id="jsonGridBtn" class="btn" data-tooltip="Show the file as nested tables, to change everything in place">Grid</button>
          <button id="jsonTableBtn" class="btn" data-tooltip="Show a list of the file as a table">Table</button>
          <button id="jsonListsBtn" class="btn json-lists-btn" data-tooltip="Choose the list to show as the table" aria-label="Choose the list to show as the table">▾</button>
        </div>`;
  const jsonSections = !json ? '' : /* html */ `
    <div id="jsonBar" class="json-bar">
      <div id="jsonPath" class="json-path"></div>
      <div id="jsonActions" class="json-actions"></div>
      <span id="jsonInfo" class="json-info"></span>
    </div>
    <div id="jsonNotice" class="json-notice hidden" role="alert"></div>
    <div id="jsonResults" class="json-results hidden"></div>
    <div id="jsonTree" class="json-tree" tabindex="0" role="tree" aria-label="JSON tree">
      <div class="json-tree-sizer"><div class="json-tree-rows"></div></div>
    </div>
    <div id="jsonGrid" class="json-grid" tabindex="0" aria-label="JSON as nested tables"></div>`;
  const saveButton = readOnly ? '' : /* html */ `
        <button id="saveBtn" class="btn" data-tooltip="Save to original file (Cmd+S)">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/>
            <polyline points="17 21 17 13 7 13 7 21"/>
            <polyline points="7 3 7 8 15 8"/>
          </svg>
        </button>
        <button id="changesBtn" class="btn changes-btn hidden" data-tooltip="Compare with the file on disk: what Save would change">
          <span class="changes-dot" aria-hidden="true">●</span> Changes
        </button>
        <button id="discardBtn" class="btn hidden" data-tooltip="Discard all changes: read the file again from disk">Discard</button>`;
  const toolbarHtml = /* html */ `
    <div class="toolbar">
      <div class="toolbar-left">
        ${viewSwitch}
        ${saveButton}
        <button id="saveAsBtn" class="btn" data-tooltip="Save to a different file (Cmd+Shift+S)">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v4"/>
            <polyline points="7 3 7 8 15 8"/>
            <path d="M17 18l3 3 3-3"/>
            <line x1="20" y1="14" x2="20" y2="21"/>
          </svg>
        </button>
        <span id="saveStatus" class="save-status" role="status" aria-live="polite"></span>
        <button id="colorBtn" class="btn" data-tooltip="Toggle column colors for better readability">
          <svg width="16" height="16" viewBox="0 0 16 16">
            <rect fill="#e06c75" x="1" y="2" width="3" height="12" rx="0.5"/>
            <rect fill="#e5c07b" x="5" y="2" width="3" height="12" rx="0.5"/>
            <rect fill="#61afef" x="9" y="2" width="3" height="12" rx="0.5"/>
            <rect fill="#98c379" x="13" y="2" width="2" height="12" rx="0.5"/>
          </svg>
        </button>
        <input type="text" id="searchInput" class="search-input" placeholder="Search..." />
        <button id="openWorkspaceBtn" class="btn btn-text" data-tooltip="Open this file in a multi-table workspace">Workspace</button>
      </div>
      <div class="toolbar-right">
        <button id="fileInfoBtn" class="btn btn-icon" data-tooltip="File info: format, schema, metadata">
          <svg width="16" height="16" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.2"/><rect x="7.3" y="7" width="1.4" height="4.5" rx="0.5" fill="currentColor"/><circle cx="8" cy="4.8" r="0.9" fill="currentColor"/></svg>
        </button>
        <button id="shortcutsBtn" class="btn btn-icon" data-tooltip="Keyboard shortcuts">
          <svg width="16" height="16" viewBox="0 0 16 16"><rect x="1" y="4" width="14" height="9" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.2"/><rect x="3" y="6" width="2" height="2" rx="0.3" fill="currentColor"/><rect x="6" y="6" width="2" height="2" rx="0.3" fill="currentColor"/><rect x="9" y="6" width="2" height="2" rx="0.3" fill="currentColor"/><rect x="4" y="9.5" width="7" height="1.5" rx="0.3" fill="currentColor"/></svg>
        </button>
        <span id="stats" class="stats"></span>
      </div>
    </div>`;

  const page = new HtmlShellBuilder(webview, extensionUri)
    .title('CSV Preview')
    .script('script.js')
    .toolbar(toolbarHtml)
    .extraSections(jsonSections)
    .queryBar()
    .loading();
  return (readOnly ? page.readonly() : page).build();
}
