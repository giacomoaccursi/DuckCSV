/**
 * The keys of this platform. The webview accepts both ⌘ and Ctrl everywhere;
 * what is shown names the one people use here.
 */

export const IS_MAC = /Mac|iPhone|iPad/i.test(navigator.userAgent);

/** Texts are written with Cmd: Ctrl where that is the key. */
export function platformKeys(text) {
  return IS_MAC ? text : text.replace(/Cmd\+/g, 'Ctrl+');
}

/** Name this platform's keys in the tooltips of the page. */
export function showPlatformKeys() {
  for (const el of document.querySelectorAll('[data-tooltip*="Cmd+"]')) {
    el.dataset.tooltip = platformKeys(el.dataset.tooltip);
  }
}
