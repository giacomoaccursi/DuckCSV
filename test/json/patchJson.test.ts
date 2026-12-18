/**
 * A JSON value changed as a whole put back in the text it had: only what
 * differs changes, the rest (spaces, line breaks, key order, numbers and
 * strings as written) as it was; what is new written in the text's style.
 */

import { describe, it, expect } from 'vitest';
import { patchJson } from '../../src/json/patchJson';

describe('A JSON value put back in its text', () => {
  it('a value changed: only it (spaces, numbers and escapes as written)', () => {
    const text = '{"name": "Ann",  "tags": ["a", "b"], "n": 1.50, "city": "Forl\\u00ec"}';
    expect(patchJson(text, '{"name":"Anna","tags":["a","b"],"n":1.5,"city":"Forlì"}'))
      .toBe('{"name": "Anna",  "tags": ["a", "b"], "n": 1.50, "city": "Forl\\u00ec"}');
  });

  it('nothing changed: the text as it was, spaces around it too', () => {
    const text = '  {\n  "a" : [ 1 , 2 ]\n}\n';
    expect(patchJson(text, '{"a":[1,2]}')).toBe(text);
  });

  it('indented on lines (\\r\\n): a value deep in it changed, a key added in the same style', () => {
    const text = '{\r\n  "id": 7,\r\n  "client": {\r\n    "name": "Ann",\r\n    "vip": false\r\n  }\r\n}';
    expect(patchJson(text, '{"id":7,"client":{"name":"Ann","vip":true,"since":2020}}'))
      .toBe('{\r\n  "id": 7,\r\n  "client": {\r\n    "name": "Ann",\r\n    "vip": true,\r\n    "since": 2020\r\n  }\r\n}');
  });

  it('a key added in a text written without spaces: without spaces', () => {
    expect(patchJson('{"a":1,"b":2}', '{"a":1,"b":2,"c":{"d":[1,2]}}')).toBe('{"a":1,"b":2,"c":{"d":[1,2]}}');
  });

  it('keys removed (first, middle, last): the rest as written', () => {
    const text = '{\n  "a": 1,\n  "b": 2,\n  "c": 3,\n  "d": 4\n}';
    expect(patchJson(text, '{"b":2,"d":4}')).toBe('{\n  "b": 2,\n  "d": 4\n}');
    expect(patchJson('{"a": 1, "b": 2, "c": 3}', '{"a":1,"b":2}')).toBe('{"a": 1, "b": 2}');
  });

  it('items of a list added and removed at its end; an object written anew where a value was', () => {
    expect(patchJson('[1, 2, 3]', '[1, 2, 3, 4]')).toBe('[1, 2, 3, 4]');
    expect(patchJson('[1, 2, 3]', '[1]')).toBe('[1]');
    expect(patchJson('{"a": 1, "b": null}', '{"a":1,"b":{"x":[true]}}')).toBe('{"a": 1, "b": {"x": [true]}}');
    expect(patchJson('{"a": [ ]}', '{"a":[1,2]}')).toBe('{"a": [1, 2]}');
  });

  it('a large number changed by one digit is changed (past 15 digits only the same text is the same number)', () => {
    expect(patchJson('{"id": 12345678901234567890}', '{"id":12345678901234567891}')).toBe('{"id": 12345678901234567891}');
  });

  it('the text not JSON: the value as it was sent', () => {
    expect(patchJson('{not json', '{"a":1}')).toBe('{"a":1}');
  });
});
