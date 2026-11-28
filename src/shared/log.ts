/**
 * Timings in the "DuckCSV" output channel (View → Output), to tell where the
 * time goes when something is slow on the user's machine: engine start,
 * queries of a second or more, opening a file. Nothing is logged until the
 * extension sets a sink (tests don't).
 */

let sink: ((line: string) => void) | undefined;

export function setLogSink(write: ((line: string) => void) | undefined): void {
  sink = write;
}

export function log(line: string): void {
  if (!sink) { return; }
  const time = new Date().toTimeString().slice(0, 8);
  sink(`[${time}] ${line}`);
}

/** Queries taking at least this long are logged. */
export const SLOW_QUERY_MS = 1000;

/** A query on one line, shortened: enough to recognize it. */
export function describeSql(sql: string): string {
  const line = sql.replace(/\s+/g, ' ').trim();
  return line.length > 160 ? `${line.slice(0, 160)}…` : line;
}
