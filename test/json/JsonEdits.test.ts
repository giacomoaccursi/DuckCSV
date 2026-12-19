/**
 * JsonDocument's changes: only the bytes of what changed are replaced, the
 * rest of the file kept byte for byte; undo, redo, save; and what was read
 * of the file before a change still right after it.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { chmodSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { makeTempDir } from '../helpers/tempDirs';
import { JsonDocument, JsonPath, CHECKPOINT, compactJson } from '../../src/json/JsonDocument';

const opened: JsonDocument[] = [];
afterEach(async () => {
  for (const doc of opened.splice(0)) { await doc.close().catch(() => {}); }
});

let dir = '';
async function docOf(text: string, name = 'data.json'): Promise<JsonDocument> {
  dir = makeTempDir('json-edit-');
  const file = join(dir, name);
  writeFileSync(file, text);
  const doc = await JsonDocument.open(file, /\.(ndjson|jsonl)$/.test(name));
  opened.push(doc);
  return doc;
}

/** The text with its changes (written to another file). */
async function textOf(doc: JsonDocument): Promise<string> {
  const copy = join(dir, `copy-${Math.random()}.json`);
  await doc.save(copy);
  return readFileSync(copy, 'utf8');
}

const pretty = `{
  "name": "shop",
  "port": 8080,
  "tags": [
    "a",
    "b",
    "c"
  ],
  "owner": {
    "first name": "Anna",
    "age": 41
  },
  "empty": [],
  "big": 12345678901234567890
}
`;

describe('changes keep the rest of the file as it was', () => {
  it('a value: only its bytes, numbers and spaces elsewhere untouched', async () => {
    const doc = await docOf(pretty);
    await doc.setValue(['port'], '9090');
    await doc.setValue(['owner', 'first name'], JSON.stringify('Anna "A." Rossi'));
    await doc.setValue(['tags', 1], '{"x": [1, 2]}');
    expect(await textOf(doc)).toBe(pretty
      .replace('8080', '9090')
      .replace('"Anna"', '"Anna \\"A.\\" Rossi"')
      .replace('"b"', '{"x": [1, 2]}'));
    expect(doc.changed).toBe(true);
    // Read again after the changes
    expect((await doc.children(['tags'], 0, 5)).nodes.map(n => n.kind)).toEqual(['string', 'object', 'string']);
    expect((await doc.children(['owner'], 0, 5)).nodes[0]).toEqual({ key: 'first name', kind: 'string', value: 'Anna "A." Rossi' });
  });

  it('a key renamed; an existing key refused', async () => {
    const doc = await docOf(pretty);
    await doc.renameKey(['owner', 'first name'], 'nome');
    expect(await textOf(doc)).toBe(pretty.replace('"first name"', '"nome"'));
    await expect(doc.renameKey(['owner', 'nome'], 'age')).rejects.toThrow('$.owner already has the key "age".');
    await expect(doc.renameKey(['tags', 0], 'x')).rejects.toThrow('$.tags[0] is not a key.');
  });

  it('items removed with their comma: first, middle, last, only', async () => {
    const remove = async (path: JsonPath) => { const doc = await docOf(pretty); await doc.remove(path); return textOf(doc); };
    expect(await remove(['tags', 0])).toBe(pretty.replace('"a",\n    ', ''));
    expect(await remove(['tags', 1])).toBe(pretty.replace('"b",\n    ', ''));
    expect(await remove(['tags', 2])).toBe(pretty.replace(',\n    "c"', ''));
    expect(await remove(['name'])).toBe(pretty.replace('"name": "shop",\n  ', ''));
    expect(await remove(['big'])).toBe(pretty.replace(',\n  "big": 12345678901234567890', ''));
    const one = await docOf('{"a": [1]}');
    await one.remove(['a', 0]);
    expect(await textOf(one)).toBe('{"a": []}');
  });

  it('items inserted with the spaces of the items around', async () => {
    const insert = async (path: JsonPath, index: number, json: string, key?: string) => {
      const doc = await docOf(pretty);
      await doc.insert(path, index, json, key);
      return textOf(doc);
    };
    expect(await insert(['tags'], 0, '"z"')).toBe(pretty.replace('"a",', '"z",\n    "a",'));
    expect(await insert(['tags'], 2, '"z"')).toBe(pretty.replace('"c"', '"z",\n    "c"'));
    expect(await insert(['tags'], 3, '"z"')).toBe(pretty.replace('"c"', '"c",\n    "z"'));
    expect(await insert(['tags'], 99, '"z"')).toBe(pretty.replace('"c"', '"c",\n    "z"'));
    expect(await insert(['empty'], 0, '1')).toBe(pretty.replace('"empty": []', '"empty": [1]'));
    expect(await insert(['owner'], 2, '"Rome"', 'city')).toBe(pretty.replace('"age": 41', '"age": 41,\n    "city": "Rome"'));
    expect(await insert([], 0, 'true', 'first')).toBe(pretty.replace('{\n  "name"', '{\n  "first": true,\n  "name"'));
    const compact = await docOf('{"a":1}');
    await compact.insert([], 1, '2', 'b');
    expect(await textOf(compact)).toBe('{"a":1,"b":2}');
  });

  it('refuses what is not JSON, a key twice, and what has no place', async () => {
    const doc = await docOf(pretty);
    await expect(doc.setValue(['port'], '80 80')).rejects.toThrow(/^Not valid JSON/);
    await expect(doc.insert(['owner'], 0, '1', 'age')).rejects.toThrow('$.owner already has the key "age".');
    await expect(doc.insert(['owner'], 0, '1')).rejects.toThrow('A key is needed to add to an object.');
    await expect(doc.insert(['port'], 0, '1')).rejects.toThrow('$.port is not a list or an object.');
    await expect(doc.remove([])).rejects.toThrow("The file's value can't be removed");
    await expect(doc.remove(['tags', 3])).rejects.toThrow('$.tags[3] is not in the file.');
    await expect(doc.duplicate(['owner'])).rejects.toThrow('Only an item of a list can be duplicated');
    expect(doc.changed).toBe(false);
    expect(await textOf(doc)).toBe(pretty);
  });

  it('duplicates an item after it', async () => {
    const doc = await docOf(pretty);
    await doc.duplicate(['tags', 0]);
    expect(await textOf(doc)).toBe(pretty.replace('"a",', '"a",\n    "a",'));
  });

  it("replaces the file's whole value", async () => {
    const doc = await docOf(pretty);
    await doc.setValue([], '[1, 2]');
    expect(doc.rootKind).toBe('array');
    expect((await doc.children([], 0, 5)).count).toBe(2);
    expect(await textOf(doc)).toBe('[1, 2]\n');
  });
});

describe('a file of several values (NDJSON)', () => {
  const lines = '{"a":1}\n{"a":2}\n{"a":3}\n';

  it('values changed, removed and added, one per line', async () => {
    const doc = await docOf(lines, 'x.ndjson');
    await doc.setValue([1], '{\n  "a": 20,\n  "b": "x y"\n}');
    await doc.remove([0]);
    await doc.insert([], 2, '{ "a" : 4 }');
    await doc.insert([], 0, '[ 0 ]');
    expect(await textOf(doc)).toBe('[0]\n{"a":20,"b":"x y"}\n{"a":3}\n{"a":4}\n');
    expect((await doc.children([], 0, 10)).count).toBe(4);
  });

  it("the last value, with no line break after it; the only value can't be removed", async () => {
    const doc = await docOf('{"a":1}\n{"a":2}', 'x.ndjson');
    await doc.remove([1]);
    expect(await textOf(doc)).toBe('{"a":1}');
    await expect(doc.remove([0])).rejects.toThrow("The file's only value can't be removed");
    await doc.insert([], 1, '5');
    expect(await textOf(doc)).toBe('{"a":1}\n5');
    await expect(doc.setValue([], '[]')).rejects.toThrow('This file holds several values');
  });
});

describe('undo, redo, save', () => {
  it('undo puts back every byte; redo does the change again', async () => {
    const doc = await docOf(pretty);
    const edits = [
      await doc.setValue(['owner', 'age'], '42'),
      await doc.remove(['tags', 0]),
      await doc.insert(['owner'], 0, '"x"', 'id'),
      await doc.renameKey(['port'], 'porta'),
    ];
    const changed = await textOf(doc);
    for (const edit of [...edits].reverse()) { await doc.undo(edit); }
    expect(await textOf(doc)).toBe(pretty);
    expect(doc.changed).toBe(true);
    for (const edit of edits) { await doc.redo(edit); }
    expect(await textOf(doc)).toBe(changed);
    expect((await doc.children(['owner'], 0, 5)).nodes.map(n => n.key)).toEqual(['id', 'first name', 'age']);
  });

  it('save writes the file, which is then read as it is', async () => {
    const doc = await docOf(pretty);
    await doc.setValue(['port'], '1');
    await doc.save();
    expect(doc.changed).toBe(false);
    expect(readFileSync(doc.filePath, 'utf8')).toBe(pretty.replace('8080', '1'));
    await doc.setValue(['name'], '"other"');
    expect((await doc.children([], 0, 2)).nodes).toEqual([
      { key: 'name', kind: 'string', value: 'other' },
      { key: 'port', kind: 'number', value: '1' },
    ]);
  });
});

// Saving over the file goes through a copy, the file closed before it is
// replaced: Windows refuses to replace an open file (CI runs there)
describe('saving over the file', () => {
  // (a folder can't be made read-only with chmod on Windows)
  it.skipIf(process.platform === 'win32')('not replaced: the changes are kept, still to save', async () => {
    const doc = await docOf(pretty);
    await doc.setValue(['port'], '2');
    chmodSync(dir, 0o555);
    try {
      await expect(doc.save()).rejects.toThrow();
    } finally {
      chmodSync(dir, 0o755);
    }
    expect(doc.changed).toBe(true);
    expect((await doc.children([], 1, 1)).nodes[0]).toEqual({ key: 'port', kind: 'number', value: '2' });
    await doc.save();
    expect(readFileSync(doc.filePath, 'utf8')).toBe(pretty.replace('8080', '2'));
    expect(doc.changed).toBe(false);
  });
});

describe('what was read stays right after changes', () => {
  /** The same document read from scratch. */
  async function fresh(doc: JsonDocument): Promise<JsonDocument> {
    const copy = join(dir, `fresh-${Math.random()}.json`);
    await doc.save(copy);
    const other = await JsonDocument.open(copy);
    opened.push(other);
    return other;
  }

  it('an item added or removed, a key in every item: the size of a long list known without reading it again', async () => {
    const items = Array.from({ length: CHECKPOINT * 3 }, (_, i) => ({ i, text: 'x'.repeat(2000) }));
    const doc = await docOf(JSON.stringify(items));
    await doc.children([], CHECKPOINT * 3 - 2, 2);
    // What is read past the first MBs of the file
    const text = (doc as unknown as { text: { read: (position: number, length: number) => Promise<Buffer> } }).text;
    const read = text.read.bind(text);
    let far = 0;
    text.read = async (position, length) => { if (position > 3_000_000) { far++; } return read(position, length); };
    const removed = await doc.remove([5]);
    await doc.insert([], 7, '{"i": -1}');
    expect((await doc.rootNode()).count).toBe(CHECKPOINT * 3);
    expect((await doc.children([], 0, 3)).count).toBe(CHECKPOINT * 3);
    await doc.undo(removed);
    expect((await doc.rootNode()).count).toBe(CHECKPOINT * 3 + 1);
    expect(far).toBe(0);
    // Further down: read again when asked for, and right
    const other = await fresh(doc);
    expect(await doc.children([], CHECKPOINT * 2 + 5, 3)).toEqual(await other.children([], CHECKPOINT * 2 + 5, 3));
  });

  it('random changes on a long list: the same items as the file read again', async () => {
    let seed = 7;
    const random = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    const model = {
      meta: { n: 1 },
      items: Array.from({ length: CHECKPOINT * 3 + 500 }, (_, i) => ({ i, tags: ['t'], s: `v${i}` })),
      // After the list changed: only ever moved
      after: Array.from({ length: CHECKPOINT * 2 + 10 }, (_, i) => i),
      tail: [1, 2],
    };
    const doc = await docOf(JSON.stringify(model, null, 1));
    // Read once, so that checkpoints exist
    await doc.children(['items'], CHECKPOINT * 3, 5);
    await doc.children(['after'], CHECKPOINT * 2, 5);
    for (let step = 0; step < 300; step++) {
      const n = model.items.length;
      const k = random(n);
      switch (random(6)) {
        case 0: model.items[k].s = `x${step}`; await doc.setValue(['items', k, 's'], JSON.stringify(`x${step}`)); break;
        case 1: model.items.splice(k, 1); await doc.remove(['items', k]); break;
        case 2: model.items.splice(k, 0, { i: -step, tags: [], s: 'new' }); await doc.insert(['items'], k, '{"i": -1, "tags": [], "s": "new"}'.replace('-1', String(-step))); break;
        case 3: model.items[k].tags.push(`g${step}`); await doc.insert(['items', k, 'tags'], 99, JSON.stringify(`g${step}`)); break;
        case 4: model.meta.n = step; await doc.setValue(['meta', 'n'], String(step)); break;
        case 5: model.items.splice(k + 1, 0, JSON.parse(JSON.stringify(model.items[k]))); await doc.duplicate(['items', k]); break;
      }
      if (step % 3 === 0 || step === 299) {
        const other = await fresh(doc);
        const from = [0, CHECKPOINT - 2, CHECKPOINT * 2 + 7, model.items.length - 3][step % 4];
        expect(await doc.children(['items'], from, 5)).toEqual(await other.children(['items'], from, 5));
        expect(await doc.children(['after'], CHECKPOINT * 2 + 3, 3)).toEqual(await other.children(['after'], CHECKPOINT * 2 + 3, 3));
        const k2 = random(model.items.length);
        expect(await doc.children(['items', k2], 0, 5)).toEqual(await other.children(['items', k2], 0, 5));
        expect(await doc.children(['tail'], 0, 5)).toEqual(await other.children(['tail'], 0, 5));
      }
    }
    expect(JSON.parse(await textOf(doc))).toEqual(model);
  }, 120_000);
});

describe('setKeys: a value through the objects inside an item', () => {
  const people = '[\n  {"id": 1, "address": {"city": "Rome"}},\n  {"id": 2, "address": null},\n  {"id": 3},\n  {"id": 4, "address": "none"}\n]';

  it('changes it where it is, or makes the objects on its way', async () => {
    const doc = await docOf(people);
    await doc.setKeys([0], ['address', 'city'], '"Milan"');
    await doc.setKeys([1], ['address', 'city'], '"Bari"');
    await doc.setKeys([2], ['address', 'geo', 'lat'], '41.1');
    expect(JSON.parse(await textOf(doc))).toEqual([
      { id: 1, address: { city: 'Milan' } },
      { id: 2, address: { city: 'Bari' } },
      { id: 3, address: { geo: { lat: 41.1 } } },
      { id: 4, address: 'none' },
    ]);
    await expect(doc.setKeys([3], ['address', 'city'], '"x"')).rejects.toThrow('$[3].address is not an object: change it in the tree.');
    expect(await doc.setKeys([2], ['missing', 'x'], 'null')).toEqual([]);
  });
});

// The grid's columns: one change in every item, undone in one step
describe('a key in every item of a list', () => {
  const list = `{
  "users": [
    {
      "id": 1,
      "name": "Ann"
    },
    {"id": 2, "name": "Bob", "age": 30},
    {},
    "not an object",
    {"name": "Cy"}
  ]
}
`;

  it('added where it is missing, with the spaces of each item', async () => {
    const doc = await docOf(list);
    const edit = await doc.addKeyToItems(['users'], 'age', '0');
    expect(await textOf(doc)).toBe(list
      .replace('"name": "Ann"', '"name": "Ann",\n      "age": 0')
      .replace('{}', '{"age": 0}')
      .replace('{"name": "Cy"}', '{"name": "Cy", "age": 0}'));
    // Read again after it, as the file read from scratch
    expect((await doc.children(['users'], 0, 10, false, 10)).nodes.map(n => n.cells?.map(c => `${c.key}=${c.value}`).join(' '))).toEqual([
      'id=1 name=Ann age=0', 'id=2 name=Bob age=30', 'age=0', undefined, 'name=Cy age=0',
    ]);
    await doc.undo(edit);
    expect(await textOf(doc)).toBe(list);
    await doc.redo(edit);
    expect(JSON.parse(await textOf(doc)).users[4]).toEqual({ name: 'Cy', age: 0 });
  });

  it('removed with its comma wherever it is: first, middle, last, only', async () => {
    const doc = await docOf('[{"a":1,"b":2,"c":3},{"b":2,"c":3},{"a":1,"b":2},{"b":2},{"a":1}]');
    const edit = await doc.removeKeyFromItems([], 'b');
    expect(await textOf(doc)).toBe('[{"a":1,"c":3},{"c":3},{"a":1},{},{"a":1}]');
    await doc.undo(edit);
    expect(await textOf(doc)).toBe('[{"a":1,"b":2,"c":3},{"b":2,"c":3},{"a":1,"b":2},{"b":2},{"a":1}]');
  });

  it('renamed; refused, with nothing changed, when an item has the new key', async () => {
    const doc = await docOf(list);
    await doc.renameKeyInItems(['users'], 'name', 'full name');
    expect(await textOf(doc)).toBe(list.replace(/"name"/g, '"full name"'));
    await expect(doc.renameKeyInItems(['users'], 'id', 'full name')).rejects.toThrow('$.users[0] already has the key "full name".');
    expect(await textOf(doc)).toBe(list.replace(/"name"/g, '"full name"'));
  });

  it('on one line in a file of one value per line', async () => {
    const doc = await docOf('{"a":1}\n{"a":2,"b":{"x":1}}\n', 'x.ndjson');
    await doc.addKeyToItems([], 'tags', '[\n  "x"\n]');
    expect(await textOf(doc)).toBe('{"a":1,"tags":["x"]}\n{"a":2,"b":{"x":1},"tags":["x"]}\n');
  });

  it('refused when there is nothing to change', async () => {
    const doc = await docOf(list);
    await expect(doc.addKeyToItems(['users', 0], 'x', '1')).rejects.toThrow('$.users[0] is not a list.');
    await expect(doc.removeKeyFromItems(['users'], 'none')).rejects.toThrow('No item of $.users has the key "none".');
    await doc.addKeyToItems(['users'], 'x', '1');
    await expect(doc.addKeyToItems(['users'], 'x', '2')).rejects.toThrow('Every item of $.users has the key "x" already.');
    await expect(doc.addKeyToItems(['users'], 'y', 'nope')).rejects.toThrow(/^Not valid JSON/);
    const scalars = await docOf('[1, 2]');
    await expect(scalars.addKeyToItems([], 'x', '1')).rejects.toThrow('The items of $ are not objects: they have no keys.');
  });

  it('25,000 items: one pass, and what was read stays right', async () => {
    const items = Array.from({ length: 25_000 }, (_, i) => ({ id: i, name: `n${i}`, lines: [{ q: i % 7 }] }));
    const text = JSON.stringify({ meta: { n: 1 }, items, tail: [1, 2] }, null, 2);
    const doc = await docOf(text);
    await doc.children(['items'], 24_000, 5);
    const started = Date.now();
    const edit = await doc.addKeyToItems(['items'], 'paid', 'false');
    await doc.renameKeyInItems(['items'], 'name', 'title');
    const removed = await doc.removeKeyFromItems(['items'], 'lines');
    expect(Date.now() - started).toBeLessThan(15_000);
    expect((await doc.children(['items'], 24_998, 5, false, 10)).nodes.map(n => n.cells?.map(c => c.key).join(','))).toEqual(['id,title,paid', 'id,title,paid']);
    expect((await doc.children(['tail'], 0, 5)).nodes.map(n => n.value)).toEqual(['1', '2']);
    await doc.undo(removed);
    const parsed = JSON.parse(await textOf(doc));
    expect(parsed.items[12_345]).toEqual({ id: 12_345, title: 'n12345', lines: [{ q: 12_345 % 7 }], paid: false });
    expect(edit.parts).toHaveLength(25_000);
  }, 60_000);
});

describe('replaceText: bytes of the file put back as they were', () => {
  it('JSON then: replaced, read again from its root; undone and redone', async () => {
    const doc = await docOf(pretty);
    await doc.setValue(['port'], '9090');
    await doc.remove(['tags', 1]);
    const now = await textOf(doc);
    // The lines of "tags" made the file's again
    const start = Buffer.byteLength(now.slice(0, now.indexOf('  "tags"')));
    const end = Buffer.byteLength(now.slice(0, now.indexOf('  "owner"')));
    const from = pretty.indexOf('  "tags"');
    const edit = await doc.replaceText(start, end, Buffer.from(pretty.slice(from, pretty.indexOf('  "owner"'))));
    expect(edit).toMatchObject({ root: true });
    expect(await textOf(doc)).toBe(pretty.replace('8080', '9090'));
    expect((await doc.children(['tags'], 0, 5)).nodes.map(n => n.value)).toEqual(['a', 'b', 'c']);
    await doc.undo(edit!);
    expect(await textOf(doc)).toBe(now);
    expect((await doc.children(['tags'], 0, 5)).count).toBe(2);
    await doc.redo(edit!);
    expect(await textOf(doc)).toBe(pretty.replace('8080', '9090'));
  });

  it('not JSON then: refused, nothing changed, the tree read as before', async () => {
    const doc = await docOf(pretty);
    await doc.children(['owner'], 0, 5);
    const at = pretty.indexOf('"empty"');
    expect(await doc.replaceText(at, at + 1, Buffer.from('{'))).toBeUndefined();
    expect(await textOf(doc)).toBe(pretty);
    expect((await doc.children(['owner'], 0, 5)).nodes.map(n => n.value)).toEqual(['Anna', '41']);
    expect(await doc.rootNode()).toMatchObject({ kind: 'object', count: 6 });
  });

  it('a file of one value per line, and one with a byte order mark', async () => {
    const lines = await docOf('{"a": 1}\n{"a": 2}\n', 'data.ndjson');
    expect(await lines.replaceText(9, 18, Buffer.from('{"a": 3}\n{"a": 4}\n'))).toBeDefined();
    expect((await lines.children([], 0, 5)).count).toBe(3);
    expect(await lines.replaceText(9, 18, Buffer.from('{"a": \n'))).toBeUndefined();
    const bom = await docOf('\uFEFF{"a": 1}');
    expect(await bom.replaceText(3, 11, Buffer.from('[1, 2]'))).toBeDefined();
    expect(await bom.rootNode()).toMatchObject({ kind: 'array', count: 2 });
  });
});

describe('compactJson', () => {
  it('drops spaces outside strings, keeps numbers as written', () => {
    expect(compactJson('{ "a b" : [ 1.50 , "x\\" y" ],\n "n": 12345678901234567890 }')).toBe('{"a b":[1.50,"x\\" y"],"n":12345678901234567890}');
  });
});
