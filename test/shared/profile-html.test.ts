/**
 * The column profile panel of a nested column.
 *
 * Its header showed the column's full type: for a list of structs of the
 * user's Parquet file, 21,554 characters filling the panel — the statistics
 * pushed out of sight. It shows the short type the grid's header shows
 * (STRUCT[]), not the schema.
 */

import { describe, it, expect } from 'vitest';
import { buildProfileHtml } from '../../src/panels/buildProfileHtml';
import { shortType } from '../../src/shared/columnTypes';
import { shortType as gridShortType } from '../../media/src/ui/nested-format.js';

const webview = { asWebviewUri: (u: unknown) => u, cspSource: 'vscode-resource:' } as any;
const extensionUri = { scheme: 'file', path: '/ext', with: () => extensionUri } as any;

const fields = Array.from({ length: 600 }, (_, i) => `field${i} STRUCT(code VARCHAR, "value" DOUBLE)[]`).join(', ');
const LONG = `STRUCT(${fields})[]`;

function profileOf(columnType: string) {
  return {
    columnName: 'accounts', columnType, totalRows: 2399, nonNullCount: 2399, uniqueCount: 2399, nullPercent: 0, chartType: 'bar' as const,
  };
}

describe('The profile of a nested column', () => {
  it('shows the short type, the statistics in view', () => {
    const html = buildProfileHtml(webview, extensionUri, profileOf(LONG) as any);
    const badge = /<span class="profile-type-badge"[^>]*>([^<]*)<\/span>/.exec(html);
    expect(badge?.[1]).toBe('STRUCT[]');
    expect(html).not.toContain('field0'); // no schema
    expect(html).toContain('Unique');
  });

  it('a simple type stays as it is', () => {
    const html = buildProfileHtml(webview, extensionUri, profileOf('DECIMAL(18,3)') as any);
    expect(/<span class="profile-type-badge"[^>]*>([^<]*)<\/span>/.exec(html)?.[1]).toBe('DECIMAL(18,3)');
  });

  it.each([
    ['INTEGER'], ['VARCHAR[]'], ['INTEGER[3]'], ['STRUCT(a INTEGER)'], ['STRUCT(a STRUCT(b INTEGER[]))[]'],
    ['MAP(VARCHAR, STRUCT(x INTEGER))'], ['UNION(a INTEGER, b VARCHAR)'], ['STRUCT("a(b" VARCHAR)[2]'], [LONG], [''],
  ])('the same short type as the grid header: %s', (type) => {
    expect(shortType(type)).toBe(gridShortType(type));
  });
});
