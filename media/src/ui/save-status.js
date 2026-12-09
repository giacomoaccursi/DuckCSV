/**
 * Save feedback next to the Save button: "Saving…", then "Saved 18:42" (until
 * the next edit) or "Not saved: <why>" (until the next save attempt). Without
 * it, a save gave no sign of having finished — or of having failed.
 */

function element() { return document.getElementById('saveStatus'); }

function show(kind, text, title) {
  const el = element();
  if (!el) { return; }
  el.className = `save-status save-status-${kind}`;
  el.textContent = text;
  el.title = title || text;
}

function clockTime(date, seconds = false) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}${seconds ? `:${pad(date.getSeconds())}` : ''}`;
}

export function showSaving() {
  show('saving', 'Saving…');
}

/** @param {string} fileName - the file written */
export function showSaved(fileName, now = new Date()) {
  show('saved', `✓ Saved ${clockTime(now)}`, `${fileName} saved at ${clockTime(now, true)}`);
}

/** @param {string} fileName - the copy written (Save As of a Parquet file: its tab stays on it) */
export function showSavedCopy(fileName, now = new Date()) {
  show('saved', `✓ Copy saved: ${fileName}`, `A copy saved as ${fileName} at ${clockTime(now, true)}; this file is unchanged`);
}

/** @param {string} reason - why it was not saved (the file on disk is unchanged) */
export function showSaveFailed(reason) {
  const first = String(reason || 'unknown error').split('\n')[0];
  show('failed', `Not saved: ${first.length > 80 ? first.slice(0, 80) + '…' : first}`, `Not saved — the file on disk is unchanged.\n${reason}`);
}

/** A new edit: "Saved" no longer describes the table (a failure still does). */
export function clearSavedStatus() {
  const el = element();
  if (el && el.classList.contains('save-status-saved')) { show('none', '', ''); }
}
