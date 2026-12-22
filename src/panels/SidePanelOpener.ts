/**
 * SidePanelOpener — interface for opening query result side panels.
 *
 * Decouples BasePanel from QueryResultPanel, eliminating the circular dependency
 * where the parent class (BasePanel) knew about its sibling (QueryResultPanel).
 */

import * as vscode from 'vscode';
import { DuckDbEngine } from '../services/DuckDbEngine';
import { CsvLayout } from '../services/TableManager';
import { QueryResultPanel } from './QueryResultPanel';

/** The file a query is of: its result is saved like it (delimiter, line breaks, quoting). */
export interface QuerySource {
  delimiterChar: string;
  layout?: CsvLayout;
}

export interface ISidePanelOpener {
  open(extensionUri: vscode.Uri, engine: DuckDbEngine, sql: string, sourceFileName?: string, source?: QuerySource): Promise<void>;
}

/**
 * Default implementation that opens a QueryResultPanel.
 */
export const defaultSidePanelOpener: ISidePanelOpener = {
  async open(extensionUri, engine, sql, sourceFileName, source) {
    await QueryResultPanel.open(extensionUri, engine, sql, sourceFileName, source);
  },
};
