/**
 * Integration tests: the side panel showing a query result (QueryResultPanel).
 *
 *  - a failing query shows an error page in which the SQL and the error text
 *    are escaped (a query like `a < b` must be shown as text, not as HTML)
 *  - a successful query shows its rows, read-only
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as vscode from 'vscode';
import { createRealEngine, flush } from '../helpers/realEngine';
import { FakeWebviewPanel, installFakePanels } from '../helpers/fakeWebview';
import { DuckDbEngine } from '../../src/services/DuckDbEngine';
import { QueryResultPanel } from '../../src/panels/QueryResultPanel';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const extUri = vscode.Uri.file('/fake-extension');

describe('Query result panel', () => {
  let engine: DuckDbEngine;
  let created: FakeWebviewPanel[];

  beforeEach(() => {
    engine = createRealEngine();
    created = installFakePanels();
  });

  afterEach(async () => {
    for (const c of created) { c.dispose(); }
    try { await flush(engine); } catch { /* ignore */ }
    engine.dispose();
    vi.restoreAllMocks();
  });

  describe('error page', () => {
    it('shows the SQL as text, not as HTML', async () => {
      await QueryResultPanel.open(extUri as any, engine, `SELECT <b>bold</b> FROM nowhere WHERE a < 1`);
      const html = created[created.length - 1].webview.html;
      expect(html).not.toContain('<b>bold</b>');
      expect(html).toContain('&lt;b&gt;bold&lt;/b&gt;');
      expect(html).toContain('a &lt; 1');
    });

    it('shows the error message as text', async () => {
      await QueryResultPanel.open(extUri as any, engine, `SELECT * FROM "<img src=x>"`);
      const html = created[created.length - 1].webview.html;
      expect(html).not.toContain('<img src=x>');
      expect(html).toContain('&lt;img src=x&gt;');
      expect(html).toMatch(/does not exist|not found/i);
    });
  });

  describe('result', () => {
    it('shows the rows of a successful query, read-only', async () => {
      await QueryResultPanel.open(extUri as any, engine, `SELECT 1 AS a, 'x' AS b UNION ALL SELECT 2, 'y' ORDER BY a`);
      const panel = created[created.length - 1];
      await panel.send({ type: 'ready' });
      const data = panel.last('dataPage').data;
      expect(data.headers).toEqual(['a', 'b']);
      expect(data.isQueryResult).toBe(true);
      expect((await panel.fetchRows())).toEqual([['1', 'x'], ['2', 'y']]);
    });
  });
});
