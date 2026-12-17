import { describe, it, expect, afterEach } from 'vitest';
import { writeFileSync } from 'fs';
import { join } from 'path';
import { makeTempDir } from '../helpers/tempDirs';
import { JsonDocument, JsonSyntaxError, CHECKPOINT, pathText, previewOf } from '../../src/json/JsonDocument';
import { Flattener } from '../../src/json/flatten';

const opened: JsonDocument[] = [];
afterEach(async () => {
  for (const doc of opened.splice(0)) { await doc.close(); }
});

async function docOf(text: string, name = 'data.json', lines = false): Promise<JsonDocument> {
  const file = join(makeTempDir('json-doc-'), name);
  writeFileSync(file, text);
  const doc = await JsonDocument.open(file, lines);
  opened.push(doc);
  return doc;
}

async function listOf(doc: JsonDocument, path: (string | number)[]): Promise<unknown> {
  let text = '';
  await doc.writeList(path, async t => { text += t; });
  return JSON.parse(text);
}

const orders = [
  { id: 1, cliente: { nome: 'Anna', indirizzo: { citta: 'Forlì' } }, righe: [{ p: 'Tazza', q: 2 }, { p: 'Zaino', q: 1 }], note: null, pagato: true },
  { id: 2, cliente: { nome: 'Luca', indirizzo: { citta: 'Bari' } }, righe: [], note: 'al portiere', pagato: false },
  { id: 3, cliente: { nome: 'Sara', indirizzo: { citta: 'Milano' } }, righe: [{ p: 'Cuffie', q: 1 }, 'omaggio'], note: null, pagato: true },
];

describe('JsonDocument: the tree', () => {
  it('lists the items of the root list, with kinds, sizes and first keys', async () => {
    const doc = await docOf(JSON.stringify(orders, null, 2));
    expect(doc.rootKind).toBe('array');
    expect(await doc.rootNode()).toEqual({ key: '$', kind: 'array', count: 3, itemKind: 'object' });
    const { count, nodes } = await doc.children([], 0, 10);
    expect(count).toBe(3);
    expect(nodes[0]).toEqual({ key: 0, kind: 'object', count: 5, keys: ['id', 'cliente', 'righe'] });
    expect((await doc.children([0], 0, 10)).nodes).toEqual([
      { key: 'id', kind: 'number', value: '1' },
      { key: 'cliente', kind: 'object', count: 2, keys: ['nome', 'indirizzo'] },
      { key: 'righe', kind: 'array', count: 2, itemKind: 'object' },
      { key: 'note', kind: 'null', value: 'null' },
      { key: 'pagato', kind: 'boolean', value: 'true' },
    ]);
    expect((await doc.children([1, 'righe'], 0, 10))).toEqual({ count: 0, nodes: [] });
    expect((await doc.children([2, 'cliente', 'indirizzo'], 0, 10)).nodes).toEqual([{ key: 'citta', kind: 'string', value: 'Milano' }]);
  });

  it('reads an object root, and keys that need decoding', async () => {
    const doc = await docOf('{"a \\"b\\"": "x\\ny", "è": [1, "2", {"k": [] }], "empty": {}, "n": -1.5e3}');
    expect(await doc.rootNode()).toEqual({ key: '$', kind: 'object', count: 4, keys: ['a "b"', 'è', 'empty'] });
    expect((await doc.children([], 0, 10)).nodes).toEqual([
      { key: 'a "b"', kind: 'string', value: 'x\ny' },
      { key: 'è', kind: 'array', count: 3, itemKind: 'number' },
      { key: 'empty', kind: 'object', count: 0, keys: [] },
      { key: 'n', kind: 'number', value: '-1.5e3' },
    ]);
    expect((await doc.children(['è', 2, 'k'], 0, 5)).count).toBe(0);
    expect(await doc.valueText(['è'], 1000)).toBe('[1, "2", {"k": [] }]');
  });

  it('takes a file of several values (NDJSON) as a list of them', async () => {
    const doc = await docOf('{"a":1}\n{"a":2,"b":[3]}\n\n[4]\n"five"\n6\n', 'data.ndjson');
    expect(doc.rootKind).toBe('lines');
    const { count, nodes } = await doc.children([], 0, 10);
    expect(count).toBe(5);
    expect(nodes.map(n => n.kind)).toEqual(['object', 'object', 'array', 'string', 'number']);
    expect((await doc.children([1, 'b'], 0, 5)).nodes).toEqual([{ key: 0, kind: 'number', value: '3' }]);
    expect(JSON.parse((await doc.valueText([], 10_000))!)).toEqual([{ a: 1 }, { a: 2, b: [3] }, [4], 'five', 6]);
  });

  it('takes a .ndjson file of one value as a list of one', async () => {
    const doc = await docOf('{"a":1}\n', 'one.jsonl', true);
    expect(doc.rootKind).toBe('lines');
    expect((await doc.children([], 0, 5)).count).toBe(1);
  });

  it('skips a byte order mark', async () => {
    expect((await (await docOf('\uFEFF[{"a": 1}]')).children([], 0, 5)).nodes).toEqual([{ key: 0, kind: 'object', count: 1, keys: ['a'] }]);
    const lines = await docOf('\uFEFF{"a": 1}\n{"a": 2}', 'x.ndjson');
    expect((await lines.children([], 0, 5)).count).toBe(2);
    expect((await lines.search('2', 5)).matches.map(m => m.path)).toEqual([[1, 'a']]);
  });

  it('reads a scalar root', async () => {
    const doc = await docOf(' "only" ');
    expect(await doc.rootNode()).toEqual({ key: '$', kind: 'string', value: 'only' });
  });

  it('pages through a long list from its checkpoints', async () => {
    const items = Array.from({ length: CHECKPOINT * 3 + 17 }, (_, i) => ({ i, s: `v${i}` }));
    const doc = await docOf(JSON.stringify({ meta: 1, items }));
    expect((await doc.children(['items'], 0, 1)).count).toBe(items.length);
    const { nodes } = await doc.children(['items'], CHECKPOINT * 2 - 1, 3);
    expect(nodes.map(n => n.key)).toEqual([CHECKPOINT * 2 - 1, CHECKPOINT * 2, CHECKPOINT * 2 + 1]);
    expect((await doc.children(['items', CHECKPOINT * 3 + 16], 0, 5)).nodes[1]).toEqual({ key: 's', kind: 'string', value: `v${CHECKPOINT * 3 + 16}` });
    expect((await doc.children(['items'], items.length - 1, 10)).nodes.map(n => n.key)).toEqual([items.length - 1]);
  });

  it('cuts long values, keeping their size', async () => {
    const long = 'é'.repeat(5000);
    const doc = await docOf(JSON.stringify({ long, big: 12345 }));
    const [node] = (await doc.children([], 0, 1)).nodes;
    expect(node.bytes).toBe(Buffer.byteLength(JSON.stringify(long)));
    expect(node.value!.length).toBeGreaterThan(100);
    expect(long.startsWith(node.value!)).toBe(true);
  });

  it('says where a file stops being JSON', async () => {
    // Brackets are checked on opening; the rest of a list or object when it is read
    const rootItems = async (text: string) => (await docOf(text)).children([], 0, 10);
    await expect(docOf('[1, 2')).rejects.toThrow(/can't be read as JSON: the list at line 1, column 1 is not closed\./);
    await expect(docOf('{"a": 1}\n{"b": [1,\n{"c": 3}\n')).rejects.toThrow(/the object at line 2, column 1 is not closed/);
    await expect(docOf('{"a": "x\n')).rejects.toThrow(/the string at line 1, column 7 is not closed/);
    await expect(docOf('{"a": 1]')).rejects.toThrow(JsonSyntaxError);
    await expect(rootItems('[1 2]')).rejects.toThrow(/expected "," or "\]" at line 1, column 4\./);
    await expect(rootItems('[\n  "è",\n  "à" x]')).rejects.toThrow(/expected "," or "\]" at line 3, column 7\./);
    await expect(rootItems('{"a" 1}')).rejects.toThrow(/expected ":"/);
    await expect(rootItems('[1,]')).rejects.toThrow(/unexpected "\]"/);
    await expect(docOf('  ')).rejects.toThrow(/holds no JSON value/);
  });

  it('says when a path is not in the file', async () => {
    const doc = await docOf(JSON.stringify(orders));
    await expect(doc.children([7], 0, 1)).rejects.toThrow('$[7] is not in the file.');
    await expect(doc.children([0, 'missing'], 0, 1)).rejects.toThrow('$[0].missing is not in the file.');
  });
});

describe('JsonDocument: the view a file opens in', () => {
  it('opens a list of objects, a file of several values and a wrapped list as tables', async () => {
    expect(await (await docOf(JSON.stringify(orders))).tableToOpen()).toEqual([]);
    expect(await (await docOf('{"a":1}\n{"a":2}\n', 'x.ndjson')).tableToOpen()).toEqual([]);
    const api = { status: 'ok', total: 3, query: { from: '2025' }, results: orders };
    expect(await (await docOf(JSON.stringify(api))).tableToOpen()).toEqual(['results']);
  });

  it('opens anything else as a tree', async () => {
    const config = { name: 'x', server: { port: 80 }, users: [{ n: 'a' }], tags: ['a', 'b'], description: 'y'.repeat(500) };
    expect(await (await docOf(JSON.stringify(config))).tableToOpen()).toBeNull();
    expect(await (await docOf('{"a": [{"x":1}], "b": [{"y":2}]}')).tableToOpen()).toBeNull();
    expect(await (await docOf('[1, 2, 3]')).tableToOpen()).toBeNull();
    expect(await (await docOf('[]')).tableToOpen()).toBeNull();
    expect(await (await docOf('"text"')).tableToOpen()).toBeNull();
    const byId = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`id${i}`, { v: i }]));
    expect(await (await docOf(JSON.stringify({ ...byId, all: orders }))).tableToOpen()).toBeNull();
  });

  it('gives the position of each step of a path', async () => {
    const doc = await docOf(JSON.stringify({ status: 'ok', results: orders }));
    expect(await doc.positions(['results', 2, 'cliente', 'indirizzo'])).toEqual([1, 2, 1, 1]);
    await expect(doc.positions(['results', 2, 'nope'])).rejects.toThrow('is not in the file');
  });
});

describe('JsonDocument: the lists of a file', () => {
  it('from the root down, those in the items of a list as the lists of every item', async () => {
    const doc = await docOf(JSON.stringify({ status: 'ok', results: orders, meta: { tags: ['a', 'b'], empty: [] } }));
    expect(await doc.lists()).toEqual([
      { path: ['results'], count: 3, itemKind: 'object' },
      { path: ['meta', 'tags'], count: 2, itemKind: 'string' },
      { path: ['results', '*', 'righe'], itemKind: 'object' },
    ]);
  });

  it("a file of several values, and a list of lists", async () => {
    expect(await (await docOf('{"a":[1]}\n{"a":[2]}\n', 'x.ndjson')).lists()).toEqual([
      { path: [], count: 2, itemKind: 'object' },
      { path: ['*', 'a'], itemKind: 'number' },
    ]);
    expect(await (await docOf('[[1, 2], [3]]')).lists()).toEqual([
      { path: [], count: 2, itemKind: 'array' },
      { path: ['*'], itemKind: 'number' },
    ]);
  });

  it('stops at the most asked for', async () => {
    const wide = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`k${i}`, [i]]));
    expect(await (await docOf(JSON.stringify(wide))).lists(10)).toHaveLength(10);
  });
});

describe('JsonDocument: lists written as tables', () => {
  it('writes a list as it is', async () => {
    const doc = await docOf(JSON.stringify({ status: 'ok', results: orders }, null, 1));
    expect(await listOf(doc, ['results'])).toEqual(orders);
    expect(await listOf(doc, ['results', 0, 'righe'])).toEqual(orders[0].righe);
    expect(await listOf(doc, ['results', 1, 'righe'])).toEqual([]);
  });

  it('writes the lists of every item, each row with the index of its item', async () => {
    const doc = await docOf(JSON.stringify(orders));
    expect(await listOf(doc, ['*', 'righe'])).toEqual([
      { parent_index: 0, parent_id: 1, p: 'Tazza', q: 2 },
      { parent_index: 0, parent_id: 1, p: 'Zaino', q: 1 },
      { parent_index: 2, parent_id: 3, p: 'Cuffie', q: 1 },
      { parent_index: 2, parent_id: 3, value: 'omaggio' },
    ]);
  });

  it('through several [*]: the index at each, parent_index then parent_index_2', async () => {
    const doc = await docOf(JSON.stringify([
      { id: 1, righe: [{ v: [{ c: 'a' }, { c: 'b' }] }, { v: [] }] },
      { id: 2, righe: [{ v: [{ c: 'x' }, 'plain'] }] },
      { id: 3 },
    ]));
    expect(await listOf(doc, ['*', 'righe', '*', 'v'])).toEqual([
      { parent_index: 0, parent_index_2: 0, parent_id: 1, c: 'a' },
      { parent_index: 0, parent_index_2: 0, parent_id: 1, c: 'b' },
      { parent_index: 1, parent_index_2: 0, parent_id: 2, c: 'x' },
      { parent_index: 1, parent_index_2: 0, parent_id: 2, value: 'plain' },
    ]);
  });

  it("no parent_id when the items have no id, or one that is not a plain value", async () => {
    const doc = await docOf(JSON.stringify([{ lines: [{ a: 1 }] }, { id: { x: 1 }, lines: [{ a: 2 }] }, { id: 'B7', lines: [{ a: 3 }] }]));
    expect(await listOf(doc, ['*', 'lines'])).toEqual([
      { parent_index: 0, a: 1 }, { parent_index: 1, a: 2 }, { parent_index: 2, parent_id: 'B7', a: 3 },
    ]);
  });

  it('writes the values of a file of several values', async () => {
    const doc = await docOf('{"a":1}\n{"a":2}\n', 'x.ndjson');
    expect(await listOf(doc, [])).toEqual([{ a: 1 }, { a: 2 }]);
  });

  it('with its objects opened up into columns, each column with its keys', async () => {
    const doc = await docOf(JSON.stringify(orders));
    const flat = new Flattener();
    let text = '';
    await doc.writeList([], async t => { text += t; }, { transform: t => flat.item(t) });
    expect(JSON.parse(text)[0]).toEqual({ id: 1, 'cliente.nome': 'Anna', 'cliente.indirizzo.citta': 'Forlì', righe: orders[0].righe, note: null, pagato: true });
    expect(flat.columns.get('cliente.indirizzo.citta')).toEqual(['cliente', 'indirizzo', 'citta']);
    let lines = '';
    await doc.writeList(['*', 'righe'], async t => { lines += t; }, { transform: t => flat.item(t) });
    expect(JSON.parse(lines)[0]).toEqual({ parent_index: 0, parent_id: 1, p: 'Tazza', q: 2 });
  });

  it('a key with a dot keeps its column apart', () => {
    const flat = new Flattener();
    expect(JSON.parse(flat.item('{"a.b": 1, "c": {"d": {}}}'))).toEqual({ 'a.b': 1, 'c.d': {} });
    expect(flat.columns.get('a.b')).toEqual(['a.b']);
    expect(flat.columns.get('c.d')).toEqual(['c', 'd']);
  });

  it('refuses what is not a list', async () => {
    const doc = await docOf(JSON.stringify(orders));
    await expect(listOf(doc, [0, 'cliente'])).rejects.toThrow('$[0].cliente is not a list.');
  });
});

describe('JsonDocument: search', () => {
  it('finds keys and values, in any case, with their paths', async () => {
    const doc = await docOf(JSON.stringify(orders, null, 2));
    const { matches, more } = await doc.search('MILANO', 10);
    expect(more).toBe(false);
    expect(matches).toEqual([{ path: [2, 'cliente', 'indirizzo', 'citta'], text: 'Milano', inKey: false }]);
    expect((await doc.search('indirizzo', 10)).matches.map(m => pathText(m.path))).toEqual([
      '$[0].cliente.indirizzo', '$[1].cliente.indirizzo', '$[2].cliente.indirizzo',
    ]);
    expect((await doc.search('true', 10)).matches.map(m => m.path)).toEqual([[0, 'pagato'], [2, 'pagato']]);
    expect((await doc.search('1', 2)).more).toBe(true);
  });

  it('finds a match and reads escapes across the 1 MB pieces it reads', async () => {
    const MB = 1 << 20;
    // Strings full of escaped quotes and backslashes, ending around each piece's edge
    for (const shift of [-7, -6, -5, -4, -3, -2, -1, 0, 1, 2, 3]) {
      const head = '{"pad":"';
      const filler = 'ab\\\\\\"'.repeat(Math.ceil(MB / 6));
      const body = filler.slice(0, MB - head.length + shift).replace(/\\+$/, '');
      const text = `${head}${body}","x":"NeEdLe","after":[1,{"k":"v"}]}`;
      const doc = await docOf(text);
      const nodes = (await doc.children([], 0, 5)).nodes;
      expect(nodes.map(n => n.key)).toEqual(['pad', 'x', 'after']);
      expect(nodes[2]).toEqual({ key: 'after', kind: 'array', count: 2, itemKind: 'number' });
      expect((await doc.search('needle', 5)).matches).toEqual([{ path: ['x'], text: 'NeEdLe', inKey: false }]);
    }
    // The match itself across the edge
    for (const shift of [-3, -2, -1, 0, 1]) {
      const head = '{"pad":"' + 'x'.repeat(MB - 12 + shift) + '","k":"';
      const doc = await docOf(`${head}needle"}`);
      expect((await doc.search('NEEDLE', 5)).matches.map(m => m.path)).toEqual([['k']]);
    }
  });

  it('searches the values of a file of several values', async () => {
    const doc = await docOf('{"a":"x"}\n{"a":"needle"}\n', 'x.ndjson');
    expect((await doc.search('needle', 5)).matches).toEqual([{ path: [1, 'a'], text: 'needle', inKey: false }]);
  });
});

describe('previews of lists and objects', () => {
  it('their first values, long strings shortened, nested ones as {…} and […]', () => {
    expect(previewOf('{"id": 1, "name": "Ann", "address": {"city": "Rome"}, "tags": ["a"]}')).toBe('{id: 1, name: "Ann", address: {…}, …}');
    expect(previewOf('{\n  "first name": "a very long name indeed, longer than that"\n}')).toBe('{"first name": "a very long name indeed,…"}');
    expect(previewOf('[1, 2.5, true, null, "x", 6]')).toBe('[1, 2.5, true, null, "x", …]');
    expect(previewOf('[{"a": 1}, [], {}]')).toBe('[{…}, [], {}]');
  });

  it('a text cut: what it holds whole, then …', () => {
    expect(previewOf('{"id": 1, "name": "An')).toBe('{id: 1, …}');
    expect(previewOf('[12, 34')).toBe('[12, …]');
    expect(previewOf('{"a": {"b": [1, 2')).toBe('{…}');
  });

  it('in the items read for the tree', async () => {
    const doc = await docOf(JSON.stringify(orders));
    expect((await doc.children([], 0, 1, true)).nodes[0].preview).toBe('{id: 1, cliente: {…}, righe: […], …}');
    expect((await doc.children([], 0, 1)).nodes[0].preview).toBeUndefined();
  });
});

describe("the grid's rows: the keys and values of a list's objects", () => {
  it('each object of a list with its cells; not one with more keys than asked, nor an object of an object', async () => {
    const doc = await docOf(JSON.stringify({ list: [...orders, 'x', { a: 1, b: 2, c: 3, d: 4 }], one: { a: { b: 1 } } }));
    const { nodes } = await doc.children(['list'], 0, 10, true, 3);
    expect(nodes[1].cells).toBeUndefined();
    const first = (await doc.children(['list'], 0, 1, true, 5)).nodes[0];
    expect(first.cells).toEqual([
      { key: 'id', kind: 'number', value: '1' },
      { key: 'cliente', kind: 'object', count: 2, keys: ['nome', 'indirizzo'], preview: '{nome: "Anna", indirizzo: {…}}' },
      { key: 'righe', kind: 'array', count: 2, itemKind: 'object', preview: '[{…}, {…}]' },
      { key: 'note', kind: 'null', value: 'null' },
      { key: 'pagato', kind: 'boolean', value: 'true' },
    ]);
    const all = (await doc.children(['list'], 0, 10, false, 5)).nodes;
    expect(all.map(n => n.cells?.length)).toEqual([5, 5, 5, undefined, 4]);
    expect(all[0].cells![1].preview).toBeUndefined();
    expect((await doc.children(['one'], 0, 5, true, 5)).nodes[0].cells).toBeUndefined();
  });
});

describe('items read one after the other (a column of the grid)', () => {
  it('each from the one before it, a little at a time: not the list from its start, nor 1 MB, each time', async () => {
    const items = Array.from({ length: 3000 }, (_, i) => ({ i, customer: { city: 'Rome' }, text: 'x'.repeat(2000) }));
    const doc = await docOf(JSON.stringify(items));
    const text = (doc as unknown as { text: { read: (position: number, length: number) => Promise<Buffer> } }).text;
    const read = text.read.bind(text);
    let bytes = 0;
    text.read = async (position, length) => { bytes += length; return read(position, length); };
    for (let i = 0; i < 300; i++) {
      expect((await doc.children([i, 'customer'], 0, 5)).nodes).toEqual([{ key: 'city', kind: 'string', value: 'Rome' }]);
    }
    // The file is 6 MB: read from its start each time, 300 times that
    expect(bytes).toBeLessThan(20_000_000);
  });
});

describe('pathText', () => {
  it('writes keys that are not names in brackets', () => {
    expect(pathText(['orders', 12, 'first name', '*', 'a1'])).toBe('$.orders[12]["first name"][*].a1');
  });
});
