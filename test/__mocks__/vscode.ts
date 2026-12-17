/**
 * Minimal vscode mock for unit tests that import modules using vscode APIs.
 */

import { statSync } from 'fs';

export class Uri {
  readonly fsPath: string;
  readonly path: string;
  private constructor(fsPath: string, readonly scheme = 'file') { this.fsPath = fsPath; this.path = fsPath; }
  static file(path: string): Uri { return new Uri(path); }
  static from(parts: { scheme: string; path: string }): Uri { return new Uri(parts.path, parts.scheme); }
  static joinPath(base: Uri, ...segments: string[]): Uri {
    return new Uri([base.fsPath, ...segments].join('/'), base.scheme);
  }
  toString(): string { return this.scheme === 'file' ? `file://${this.fsPath}` : `${this.scheme}:${this.path}`; }
}

export class EventEmitter<T> {
  private listeners: ((value: T) => void)[] = [];
  readonly event = (listener: (value: T) => void) => {
    this.listeners.push(listener);
    return { dispose: () => { this.listeners = this.listeners.filter(l => l !== listener); } };
  };
  fire(value: T): void { for (const listener of this.listeners) { listener(value); } }
  dispose(): void { this.listeners = []; }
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
  registerTextDocumentContentProvider: (_scheme: string, _provider: unknown) => ({ dispose: () => {} }),
  onDidCloseTextDocument: (_listener: unknown) => ({ dispose: () => {} }),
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
  withProgress: async <T>(_options: unknown, task: (progress: { report: (value: unknown) => void }) => Promise<T>): Promise<T> =>
    task({ report: () => {} }),
  activeTextEditor: undefined,
};

export const ProgressLocation = { SourceControl: 1, Window: 10, Notification: 15 };

export const env = {
  clipboard: { writeText: async () => {} },
};

export const ViewColumn = { Active: 1, Beside: 2 };

export const commands = {
  registerCommand: () => ({ dispose: () => {} }),
  executeCommand: async () => {},
};

export const ConfigurationTarget = { Global: 1, Workspace: 2, WorkspaceFolder: 3 };
