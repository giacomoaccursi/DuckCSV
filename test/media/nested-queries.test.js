/**
 * Webview: opening nested columns up (struct → columns, list → rows) from the
 * cell context menu, and suggesting struct fields in the query bar.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { expandFieldsSql, isListType, querySource, structFields, unnestSql } from '../../media/src/query/nested-queries.js';
import { getCompletions } from '../../media/src/query/sql-autocomplete.js';

const CUSTOMER = 'STRUCT("name" VARCHAR, address STRUCT(city VARCHAR, "zip code" VARCHAR), tags VARCHAR[])';

describe('Struct and list types', () => {
  it('struct fields are read from the type, quoted names and nested structs included', () => {
    expect(structFields(CUSTOMER)).toEqual([
      { name: 'name', type: 'VARCHAR' },
      { name: 'address', type: 'STRUCT(city VARCHAR, "zip code" VARCHAR)' },
      { name: 'tags', type: 'VARCHAR[]' },
    ]);
    expect(structFields('STRUCT(city VARCHAR, "zip code" VARCHAR)')).toEqual([{ name: 'city', type: 'VARCHAR' }, { name: 'zip code', type: 'VARCHAR' }]);
    expect(structFields('STRUCT(a INTEGER)[]')).toEqual([]); // a list of structs is a list
    expect(structFields('INTEGER')).toEqual([]);
    expect(isListType('STRUCT(a INTEGER)[]')).toBe(true);
    expect(isListType('INTEGER[3]')).toBe(true);
    expect(isListType(CUSTOMER)).toBe(false);
  });

  it('the fields replace the struct, in its place', () => {
    const sql = expandFieldsSql('"orders"', ['id', 'customer', 'total'], 1, structFields(CUSTOMER));
    expect(sql).toBe('SELECT "id", "customer"."name" AS "customer.name", "customer"."address" AS "customer.address", ' +
      '"customer"."tags" AS "customer.tags", "total" FROM "orders"');
  });

  it('one row per element keeps the column in its place', () => {
    expect(unnestSql('"orders"', ['id', 'items'], 1)).toBe('SELECT * REPLACE (unnest("items") AS "items") FROM "orders"');
  });

  it('with a query shown, the new query reads from it', () => {
    expect(querySource('orders', 'SELECT * FROM orders WHERE id > 1;')).toBe('(SELECT * FROM orders WHERE id > 1)');
    expect(querySource('my "t"', '')).toBe('"my ""t"""');
  });

  it('a query ending with a comment: the parenthesis is not part of it', () => {
    expect(querySource('orders', 'SELECT * FROM orders\n-- WHERE id > 1')).toBe('(SELECT * FROM orders\n-- WHERE id > 1\n)');
    expect(querySource('orders', 'SELECT * FROM orders -- all')).toBe('(SELECT * FROM orders -- all\n)');
  });
});

describe('Struct fields in the query suggestions', () => {
  const schema = {
    tables: ['orders'], tableColumns: { orders: ['id', 'customer'] }, allColumns: ['id', 'customer'],
    columnTypes: { id: 'INTEGER', customer: CUSTOMER },
  };
  const at = (sql) => getCompletions(sql, sql.length, schema);

  it('after "customer." its fields are suggested', () => {
    const { items, kinds } = at('SELECT customer.');
    expect(items).toEqual(['customer.name', 'customer.address', 'customer.tags']);
    expect(kinds['customer.name']).toBe('field');
  });

  it('typing filters them, and nested structs go on', () => {
    expect(at('SELECT customer.ad').items).toEqual(['customer.address']);
    expect(at('SELECT customer.address.').items).toEqual(['customer.address.city', 'customer.address."zip code"']);
  });

  it('the table name still suggests its columns', () => {
    expect(at('SELECT orders.').items).toEqual(['orders.id', 'orders.customer']);
  });
});

describe('Cell context menu of nested columns', () => {
  let mods;
  let sent;

  beforeEach(async () => {
    vi.resetModules();
    const dom = new JSDOM(`
      <div id="app">
        <textarea id="queryInput"></textarea><button id="queryRunBtn"></button>
        <div id="tableContainer"><div class="table-wrapper" style="height:400px;overflow:auto">
          <table><thead id="tableHeader"></thead><tbody id="tableBody"></tbody></table>
        </div></div>
        <div id="loadingContainer"></div><span id="stats"></span><input id="searchInput" />
      </div>`, { pretendToBeVisual: true });
    global.window = dom.window;
    global.document = dom.window.document;
    global.HTMLElement = dom.window.HTMLElement;
    global.Event = dom.window.Event;
    global.requestAnimationFrame = (cb) => setTimeout(cb, 0);
    sent = [];
    global.acquireVsCodeApi = () => ({ postMessage: (m) => sent.push(m), getState: () => undefined, setState: () => {} });
    mods = {
      dataPage: await import('../../media/src/data/data-page.js'),
      renderer: await import('../../media/src/ui/renderer.js'),
      menu: await import('../../media/src/ui/context-menu.js'),
      queries: await import('../../media/src/query/nested-queries.js'),
    };
    // The Run button runs what the query bar holds (as bindQueryBar does)
    document.getElementById('queryRunBtn').addEventListener('click', () => {
      const sql = document.getElementById('queryInput').value;
      mods.queries.rememberInlineQuery(sql);
      sent.push({ type: 'executeQuery', sql, mode: 'inline' });
    });
  });

  function show(extra = {}) {
    mods.dataPage.applyDataPage({
      headers: ['id', 'customer', 'items'],
      columnTypes: ['INTEGER', CUSTOMER, 'STRUCT(sku VARCHAR)[]'],
      rows: [['1', "{'name': Ann}", "[{'sku': X1}]"]], rowids: [0],
      nested: { 1: ['{"name":"Ann","address":null,"tags":null}'], 2: ['[{"sku":"X1"}]'] },
      totalRows: 1, filteredRows: 1, delimiter: 'Comma', fileName: 'orders.parquet', fileSize: 0, tableName: 'orders',
      sort: { columnIndex: -1, direction: 'none' }, filters: {}, searchTerm: '', isDirty: false, ...extra,
    }, { setOriginalHeaders: true });
    mods.renderer.renderHeader();
    mods.renderer.renderRows();
  }
  const menuOf = (rowid, col) => mods.menu.buildContextMenuItems({ target: document.querySelector(`td.editable-cell[data-rowid="${rowid}"][data-column-index="${col}"]`) });
  const labels = (m) => m.items.map(i => i.label);

  it('a struct cell offers to inspect it and to show its fields as columns', () => {
    show();
    expect(labels(menuOf(0, 1))).toEqual(['Copy cell', 'Inspect value', 'Show the fields of customer as columns', 'Delete row']);
    menuOf(0, 1).items.find(i => i.label.startsWith('Show the fields')).action();
    expect(sent.at(-1)).toEqual({
      type: 'executeQuery', mode: 'inline',
      sql: 'SELECT "id", "customer"."name" AS "customer.name", "customer"."address" AS "customer.address", "customer"."tags" AS "customer.tags", "items" FROM "orders"',
    });
  });

  it('a list cell offers one row per element; on a query result it reads from that query', () => {
    show();
    expect(labels(menuOf(0, 2))).toContain('One row per element of items');
    menuOf(0, 2).items.find(i => i.label.startsWith('One row')).action();
    const unnest = sent.at(-1).sql;
    expect(unnest).toBe('SELECT * REPLACE (unnest("items") AS "items") FROM "orders"');

    // The result shown: items is now a struct per row
    show({ isQueryResult: true, columnTypes: ['INTEGER', CUSTOMER, 'STRUCT(sku VARCHAR)'], nested: { 1: ['{"name":"Ann"}'], 2: ['{"sku":"X1"}'] } });
    expect(labels(menuOf(0, 2))).toEqual(['Copy cell', 'Inspect value', 'Show the fields of items as columns']);
    menuOf(0, 2).items.find(i => i.label.startsWith('Show the fields')).action();
    expect(sent.at(-1).sql).toBe(`SELECT "id", "customer", "items"."sku" AS "items.sku" FROM (${unnest})`);
  });

  it('plain cells get no nested entries', () => {
    show();
    expect(labels(menuOf(0, 0))).toEqual(['Copy cell', 'Delete row']);
  });
});
