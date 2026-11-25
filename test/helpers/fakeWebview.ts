/**
 * Fake VS Code webview panels, so real panel classes (CsvPreviewPanel,
 * CsvWorkspacePanel, QueryResultPanel) can be driven from tests by sending
 * webview messages and inspecting what they post back.
 */

import { vi } from 'vitest';
import * as vscode from 'vscode';

type Listener<T> = (e: T) => unknown;

class Emitter<T> {
  private listeners: Listener<T>[] = [];

  readonly event = (cb: Listener<T>, thisArg?: unknown, disposables?: { dispose(): void }[]) => {
    const l: Listener<T> = thisArg ? cb.bind(thisArg) : cb;
    this.listeners.push(l);
    const d = { dispose: () => { this.listeners = this.listeners.filter(x => x !== l); } };
    disposables?.push(d);
    return d;
  };

  /** Fire the event and wait for every (possibly async) listener to settle. */
  async fire(e: T): Promise<void> {
    await Promise.all([...this.listeners].map(l => l(e)));
  }
}

export class FakeWebviewPanel {
  readonly messages: any[] = [];
  title: string;
  visible = true;
  disposed = false;

  private readonly onMessage = new Emitter<any>();
  private readonly onDispose = new Emitter<void>();
  private readonly onViewState = new Emitter<{ webviewPanel: FakeWebviewPanel }>();

  readonly webview = {
    html: '',
    cspSource: 'vscode-resource:',
    asWebviewUri: (u: unknown) => u,
    postMessage: async (m: unknown) => { this.messages.push(m); return true; },
    onDidReceiveMessage: this.onMessage.event,
  };

  readonly onDidDispose = this.onDispose.event;
  readonly onDidChangeViewState = this.onViewState.event;

  constructor(readonly viewType: string, title: string) {
    this.title = title;
  }

  reveal(): void { /* no-op */ }

  /** Send a message from the webview to the extension and wait for the handler. */
  async send(msg: any): Promise<void> {
    await this.onMessage.fire(msg);
  }

  /** Simulate the user hiding/showing the tab. */
  async setVisible(visible: boolean): Promise<void> {
    this.visible = visible;
    await this.onViewState.fire({ webviewPanel: this });
  }

  dispose(): void {
    if (this.disposed) { return; }
    this.disposed = true;
    void this.onDispose.fire();
  }

  ofType(type: string): any[] {
    return this.messages.filter(m => m.type === type);
  }

  last(type: string): any | undefined {
    const all = this.ofType(type);
    return all[all.length - 1];
  }

  clearMessages(): void {
    this.messages.length = 0;
  }

  /** Ask the panel for a page of rows (as the virtual scroller does). */
  async fetchRows(offset = 0, limit = 100): Promise<string[][] | undefined> {
    const requestId = Math.floor(Math.random() * 1e9);
    await this.send({ type: 'fetchPage', requestId, offset, limit });
    const reply = this.ofType('pageData').find(m => m.requestId === requestId);
    return reply?.rows;
  }

  /** Like fetchRows but also returns rowids. */
  async fetchPage(offset = 0, limit = 100): Promise<{ rows: string[][]; rowids: number[] } | undefined> {
    const requestId = Math.floor(Math.random() * 1e9);
    await this.send({ type: 'fetchPage', requestId, offset, limit });
    return this.ofType('pageData').find(m => m.requestId === requestId);
  }
}

/** Replace vscode.window.createWebviewPanel; returns the list of created fake panels. */
export function installFakePanels(): FakeWebviewPanel[] {
  const created: FakeWebviewPanel[] = [];
  vi.spyOn(vscode.window as any, 'createWebviewPanel').mockImplementation((...args: unknown[]) => {
    const p = new FakeWebviewPanel(args[0] as string, args[1] as string);
    created.push(p);
    return p;
  });
  return created;
}

/** Minimal in-memory Memento for QueryHistoryService. */
export function fakeMemento(): any {
  const store = new Map<string, unknown>();
  return {
    get: (k: string, d?: unknown) => (store.has(k) ? store.get(k) : d),
    update: async (k: string, v: unknown) => { store.set(k, v); },
    keys: () => [...store.keys()],
  };
}
