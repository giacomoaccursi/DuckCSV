/**
 * How long a query takes, next to the query bar: counting while it runs
 * ("Running 1.2 s"), then kept with the result ("✓ 0.98 s · 59 rows") until
 * the query is cleared. Measured here, from Run until the result is shown:
 * the time the user waits. A failed or stopped query says so, with its time.
 */

let started = 0;
let ended = 0;
let running = false;
let ticker = null;
/** What is shown: 'running', 'done', 'failed', 'stopped' or '' (nothing). */
let status = '';

function element() { return document.getElementById('queryTimer'); }

function show(kind, text, title = '') {
  const el = element();
  if (!el) { return; }
  status = kind;
  el.hidden = false;
  el.className = `query-timer query-timer-${kind}`;
  el.textContent = text;
  el.title = title;
}

function stopTicking() {
  if (ticker) { clearInterval(ticker); ticker = null; }
}

/** "0.42 s", "12.3 s", "1 min 05 s" — `live`: one decimal while counting. */
export function formatDuration(ms, live = false) {
  const seconds = Math.max(0, ms) / 1000;
  if (seconds < 60) {
    return `${seconds.toFixed(live || seconds >= 10 ? 1 : 2)} s`;
  }
  const minutes = Math.floor(seconds / 60);
  const rest = Math.floor(seconds - minutes * 60);
  return `${minutes} min ${String(rest).padStart(2, '0')} s`;
}

function clockTime(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** A query was sent. */
export function startQueryTimer() {
  stopTicking();
  started = Date.now();
  ended = 0;
  running = true;
  const tick = () => show('running', `Running ${formatDuration(Date.now() - started, true)}`);
  tick();
  ticker = setInterval(tick, 100);
}

export function isQueryTimerRunning() { return running; }

/** Its result is shown: keep the time, with the number of rows. */
export function finishQueryTimer(rows) {
  if (!running) { return; }
  stopTicking();
  running = false;
  ended = Date.now();
  const count = Number(rows);
  const rowsText = Number.isFinite(count) ? ` · ${count.toLocaleString('en-US')} ${count === 1 ? 'row' : 'rows'}` : '';
  show('done', `✓ ${formatDuration(ended - started)}${rowsText}`, `Query ran in ${formatDuration(ended - started)} (finished at ${clockTime(new Date(ended))})`);
}

/** The query failed (its error is shown below the bar). */
export function failQueryTimer() {
  if (!started) { return; }
  stopTicking();
  running = false;
  ended = ended || Date.now();
  show('failed', `Failed after ${formatDuration(ended - started)}`);
}

/** The user stopped it. */
export function stopQueryTimer() {
  if (!running) { return; }
  stopTicking();
  running = false;
  ended = Date.now();
  show('stopped', `Stopped after ${formatDuration(ended - started)}`);
}

/**
 * The file's own rows are shown again (not a result): a result's time goes
 * with it. "Failed" / "Stopped" stay (the file is shown again after a stop).
 */
export function resultGone() {
  if (status === 'done') { clearQueryTimer(); }
}

/** The query was cleared. */
export function clearQueryTimer() {
  stopTicking();
  running = false;
  started = 0;
  ended = 0;
  status = '';
  const el = element();
  if (el) { el.hidden = true; el.textContent = ''; el.title = ''; }
}
