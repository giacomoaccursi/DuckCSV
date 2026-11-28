/**
 * Timings in the DuckCSV output channel: slow queries (with their SQL on one
 * line, shortened), engine start and file opening — nothing without a sink.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { describeSql, log, setLogSink } from '../../src/shared/log';

describe('DuckCSV log', () => {
  afterEach(() => setLogSink(undefined));

  it('writes timestamped lines to the sink; nothing without one', () => {
    const lines: string[] = [];
    log('before');
    setLogSink(line => lines.push(line));
    log('opened x.csv in 12 ms');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[\d\d:\d\d:\d\d\] opened x\.csv in 12 ms$/);
  });

  it('queries are shown on one line, shortened', () => {
    expect(describeSql('SELECT *\n  FROM  t\n')).toBe('SELECT * FROM t');
    const long = describeSql(`SELECT ${'a, '.repeat(200)}b FROM t`);
    expect(long.length).toBe(161);
    expect(long.endsWith('…')).toBe(true);
  });
});
