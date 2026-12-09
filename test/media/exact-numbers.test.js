/**
 * Webview: numbers inside nested values, exactly as stored.
 *
 * A nested value's JSON was read with JSON.parse: a number JavaScript can't
 * hold (a BIGINT id of 19 digits, a DECIMAL(38,9)) came out rounded —
 * 1234567890123456789 shown as 1234567890123456800 in the cell and the
 * inspector, copied that way by Copy JSON, and written back that way by
 * Edit / Edit as JSON: editing another field of the value changed the id in
 * the file. Such numbers now keep their text from the JSON to the screen,
 * the clipboard and the edit sent.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { formatCompact, parseNested } from '../../media/src/ui/nested-format.js';

const ID = '1234567890123456789';
const AMOUNT = '12345678901234567890.123456789';
const JSON_TEXT = `{"id":${ID},"name":"Ann","amount":${AMOUNT},"n":3,"x":0.1,"tags":[${ID},-0.5]}`;

describe('Numbers in nested values, exactly', () => {
  it('the compact form shows them as stored; numbers JavaScript holds stay numbers', () => {
    const parsed = parseNested(JSON_TEXT);
    expect(formatCompact(parsed.value)).toBe(`{id: ${ID}, name: "Ann", amount: ${AMOUNT}, n: 3, x: 0.1, tags: [${ID}, -0.5]}`);
    expect(parsed.value.n).toBe(3);
    expect(parsed.value.x).toBe(0.1);
    expect(JSON.stringify(parsed.value)).toBe(JSON_TEXT);
  });

  describe('in the grid and the inspector', () => {
    let mods;
    let sent;

    beforeEach(async () => {
      vi.resetModules();
      const dom = new JSDOM(`
        <div id="app">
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
        cells: await import('../../media/src/ui/nested-cells.js'),
      };
      mods.dataPage.applyDataPage({
        headers: ['customer'],
        columnTypes: ['STRUCT(id BIGINT, "name" VARCHAR, amount DECIMAL(38,9), n INTEGER, x DOUBLE, tags DOUBLE[])'],
        rows: [['{…}']], rowids: [0], nested: { 0: [JSON_TEXT] },
        totalRows: 1, filteredRows: 1, delimiter: 'Comma', fileName: 'c.parquet', fileSize: 0, tableName: 'c',
        sort: { columnIndex: -1, direction: 'none' }, filters: {}, searchTerm: '', isDirty: false,
      }, { setOriginalHeaders: true });
      mods.renderer.renderHeader();
      mods.renderer.renderRows();
    });

    const cell = () => document.querySelector('td.editable-cell[data-rowid="0"][data-column-index="0"]');
    const panel = () => document.querySelector('.nested-inspector');
    const click = (label) => [...panel().querySelectorAll('button')].find(b => b.textContent === label).click();
    const edits = () => sent.filter(m => m.type === 'editCell');

    it('the cell and the inspector show them as stored; Copy JSON copies them so', () => {
      expect(cell().textContent).toContain(`id: ${ID}`);
      mods.cells.inspectCell(cell(), { canEdit: true });
      const numbers = [...panel().querySelectorAll('.nested-number')].map(n => n.textContent);
      expect(numbers).toEqual([ID, AMOUNT, '3', '0.1', ID, '-0.5']);
      click('Copy JSON');
      const copied = sent.filter(m => m.type === 'copyToClipboard').at(-1).text;
      expect(copied).toContain(`"id": ${ID}`);
      expect(copied).toContain(`"amount": ${AMOUNT}`);
    });

    it('Edit: changing another field writes them back unchanged; a large number typed is sent as typed', () => {
      mods.cells.inspectCell(cell(), { canEdit: true });
      click('Edit');
      const input = (label) => panel().querySelector(`.nested-input[aria-label="${label}"]`);
      expect(input('id').value).toBe(ID);
      input('name').value = 'Bea';
      input('name').dispatchEvent(new window.Event('input'));
      input('tags › 1').value = '98765432109876543210';
      input('tags › 1').dispatchEvent(new window.Event('input'));
      click('Save');
      expect(edits().at(-1).value).toBe(`{"id":${ID},"name":"Bea","amount":${AMOUNT},"n":3,"x":0.1,"tags":[${ID},98765432109876543210]}`);
    });

    it('Edit as JSON: the text shows them as stored and sends them unchanged', () => {
      mods.cells.inspectCell(cell(), { canEdit: true });
      click('Edit as JSON');
      const textarea = panel().querySelector('textarea');
      expect(textarea.value).toContain(`"id": ${ID}`);
      textarea.value = textarea.value.replace('"Ann"', '"Bea"');
      click('Save');
      expect(edits().at(-1).value).toBe(JSON_TEXT.replace('"Ann"', '"Bea"'));
    });
  });
});
