/**
 * Minimal vscode mock for unit tests that import modules using vscode APIs.
 */

import { statSync } from 'fs';

export class Uri {
  readonly fsPath: string;
  private constructor(fsPath: string) { this.fsPath = fsPath; }
  static file(path: string): Uri { return new Uri(path); }
  static joinPath(base: Uri, ...segments: string[]): Uri {
    return new Uri([base.fsPath, ...segments].join('/'));
  }
  toString(): string { return `file://${this.fsPath}`; }
}

export class Position {
  constructor(readonly line: number, readonly character: number) {}
}

export class Range {
  readonly start: Position;
  readonly end: Position;
  constructor(startLine: number, startCharacter: number, endLine: number, endCharacter: number) {
    this.start = new Position(startLine, startCharacter);
    this.end = new Position(endLine, endCharacter);
  }
}

/** Settings seen by getConfiguration ("section.key" → value); tests set and clear them. */
export const configuration = new Map<string, unknown>();

export const workspace = {
  openTextDocument: async (uri: Uri) => ({ uri }),
  getConfiguration: (section?: string) => ({
    get: <T>(key: string, defaultValue?: T): T | undefined => {
      const name = section ? `${section}.${key}` : key;
      return configuration.has(name) ? configuration.get(name) as T : defaultValue;
    },
    update: async (key: string, value: unknown, _target?: unknown) => {
      configuration.set(section ? `${section}.${key}` : key, value);
    },
  }),
  fs: {
    stat: async (uri: Uri) => {
      const stats = statSync(uri.fsPath);
      return { mtime: stats.mtimeMs, size: stats.size };
    },
  },
};

export const window = {
  createWebviewPanel: () => ({}),
  registerCustomEditorProvider: () => ({ dispose: () => {} }),
  createOutputChannel: (_name: string) => ({ appendLine: (_line: string) => {}, dispose: () => {} }),
  setStatusBarMessage: (_text: string, _ms?: number) => ({ dispose: () => {} }),
  showInputBox: async (_options?: unknown) => undefined as string | undefined,
  showOpenDialog: async () => undefined,
  showErrorMessage: () => {},
  showWarningMessage: () => {},
  showInformationMessage: () => {},
  showQuickPick: async () => undefined,
  showTextDocument: async () => undefined,
  showSaveDialog: async () => undefined,
  activeTextEditor: undefined,
};

export const env = {
  clipboard: { writeText: async () => {} },
};

export const ViewColumn = { Active: 1, Beside: 2 };

export const commands = {
  registerCommand: () => ({ dispose: () => {} }),
  executeCommand: async () => {},
};

export const ConfigurationTarget = { Global: 1, Workspace: 2, WorkspaceFolder: 3 };
