import { describe, it, expect } from 'vitest';
import { quoteCsvField, quotedFields, escapeHtml } from '../../src/shared/csvUtils';

describe('quoteCsvField: own quoting of a file', () => {
  it('a backslash escapes the quote, and the backslash itself, inside quotes only', () => {
    const style = { escape: '\\' };
    expect(quoteCsvField('say "hi", you', ',', false, style)).toBe('"say \\"hi\\", you"');
    expect(quoteCsvField('c:\\dir, x', ',', false, style)).toBe('"c:\\\\dir, x"');
    // Nothing to quote: as it is
    expect(quoteCsvField('c:\\dir', ',', false, style)).toBe('c:\\dir');
    expect(quoteCsvField('', ',', true, style)).toBe('""');
  });

  it('another quote character: quoted with it, doubled', () => {
    expect(quoteCsvField("it's", ';', false, { quote: "'" })).toBe("'it''s'");
    expect(quoteCsvField('say "hi"', ';', false, { quote: "'" })).toBe('say "hi"');
    expect(quoteCsvField('a;b', ';', false, { quote: "'", escape: '\\' })).toBe("'a;b'");
    expect(quoteCsvField("it's", ';', false, { quote: "'", escape: '\\' })).toBe("'it\\'s'");
  });
});

describe('quoteCsvField', () => {
  it('returns plain value unchanged', () => {
    expect(quoteCsvField('hello', ',')).toBe('hello');
  });

  it('quotes value containing delimiter', () => {
    expect(quoteCsvField('a,b', ',')).toBe('"a,b"');
  });

  it('quotes value containing double quotes and escapes them', () => {
    expect(quoteCsvField('say "hi"', ',')).toBe('"say ""hi"""');
  });

  it('quotes value containing newline', () => {
    expect(quoteCsvField('line1\nline2', ',')).toBe('"line1\nline2"');
  });

  it('quotes value containing carriage return', () => {
    expect(quoteCsvField('line1\rline2', ',')).toBe('"line1\rline2"');
  });

  it('handles empty string', () => {
    expect(quoteCsvField('', ',')).toBe('');
  });

  it('works with semicolon delimiter', () => {
    expect(quoteCsvField('a;b', ';')).toBe('"a;b"');
    expect(quoteCsvField('a,b', ';')).toBe('a,b');
  });

  it('works with tab delimiter', () => {
    expect(quoteCsvField('a\tb', '\t')).toBe('"a\tb"');
  });

  it('handles value with both delimiter and quotes', () => {
    expect(quoteCsvField('he said "yes, ok"', ',')).toBe('"he said ""yes, ok"""');
  });
});

describe('escapeHtml', () => {
  it('escapes ampersand', () => {
    expect(escapeHtml('a & b')).toBe('a &amp; b');
  });

  it('escapes less-than', () => {
    expect(escapeHtml('<div>')).toBe('&lt;div&gt;');
  });

  it('escapes greater-than', () => {
    expect(escapeHtml('a > b')).toBe('a &gt; b');
  });

  it('escapes double quotes', () => {
    expect(escapeHtml('"hello"')).toBe('&quot;hello&quot;');
  });

  it('escapes all special chars together', () => {
    expect(escapeHtml('<a href="x">&</a>')).toBe('&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;');
  });

  it('returns plain text unchanged', () => {
    expect(escapeHtml('hello world')).toBe('hello world');
  });

  it('handles empty string', () => {
    expect(escapeHtml('')).toBe('');
  });
});

describe('quotedFields: quotes where none are needed', () => {
  it('every field quoted: the header and every column (its empty fields too)', () => {
    expect(quotedFields('"id","name"\r\n"1","Ann"\r\n"2",""\r\n', ',', '"', 2, true)).toEqual({ header: true, columns: ['values', 'all'] });
  });

  it('only the text columns; quotes needed (a comma, a quote) are not "where none are needed"', () => {
    expect(quotedFields('id,name,note\n1,"Ann","a, b"\n2,"Bob","say ""hi"""\n', ',', '"', 3, true))
      .toEqual({ header: false, columns: [undefined, 'values', undefined] });
  });

  it('none: undefined; a column quoted in some rows only: not quoted', () => {
    expect(quotedFields('a,b\n1,2\n', ',', '"', 2, true)).toBeUndefined();
    expect(quotedFields('a,b\n1,"x"\n2,y\n', ',', '"', 2, true)).toBeUndefined();
  });

  it('only whole records (the sample may be cut); lines before the table and comments left out; no quote character: none', () => {
    expect(quotedFields('title\n# note\na,b\n"1","x"\n"2","y', ',', '"', 2, true, 1, '#')).toEqual({ header: false, columns: ['values', 'values'] });
    expect(quotedFields('"a","b"\n"1","x"\n', ',', '', 2, true)).toBeUndefined();
  });
});
