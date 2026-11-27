/**
 * Where a character of a textarea is on screen, to open the suggestions right
 * under the word being typed (not at the start of the query bar).
 *
 * Standard "mirror" technique: a hidden div with the same text styles holds the
 * text before the character; a span marks the character's position.
 */

const COPIED_STYLES = [
  'boxSizing', 'width', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'fontStyle', 'fontVariant', 'fontWeight', 'fontStretch', 'fontSize', 'lineHeight', 'fontFamily',
  'textAlign', 'textTransform', 'textIndent', 'letterSpacing', 'wordSpacing', 'tabSize',
];

/**
 * Position of character `index` inside `textarea`, relative to its border box
 * (before scrolling), and the height of a line.
 * @returns {{ top: number, left: number, lineHeight: number }}
 */
export function caretCoordinates(textarea, index) {
  const style = window.getComputedStyle(textarea);
  const mirror = document.createElement('div');
  for (const prop of COPIED_STYLES) { mirror.style[prop] = style[prop]; }
  Object.assign(mirror.style, {
    position: 'absolute', visibility: 'hidden', top: '0', left: '-9999px',
    whiteSpace: 'pre-wrap', overflowWrap: 'break-word', overflow: 'hidden', height: 'auto',
  });
  mirror.textContent = textarea.value.slice(0, index);
  const marker = document.createElement('span');
  marker.textContent = textarea.value.slice(index) || '.';
  mirror.appendChild(marker);
  document.body.appendChild(mirror);
  const lineHeight = parseFloat(style.lineHeight) || marker.offsetHeight || 16;
  const coords = { top: marker.offsetTop, left: marker.offsetLeft, lineHeight };
  mirror.remove();
  return coords;
}

/**
 * Where to put the suggestions (viewport coordinates): under the word, moved
 * left if it would leave the window on the right, above the word if there is
 * no room below.
 * @param {{ left: number, top: number }} inputRect - the textarea's position on screen
 * @param {{ top: number, left: number, lineHeight: number }} caret - from caretCoordinates
 * @param {{ left: number, top: number }} scroll - the textarea's scroll offsets
 * @param {{ width: number, height: number }} dropdown - size of the suggestion list
 * @param {{ width: number, height: number }} viewport
 * @returns {{ left: number, top: number }}
 */
export function placeSuggestions(inputRect, caret, scroll, dropdown, viewport) {
  const margin = 4;
  const wordLeft = inputRect.left + caret.left - scroll.left;
  const lineTop = inputRect.top + caret.top - scroll.top;
  const left = Math.max(margin, Math.min(wordLeft, viewport.width - dropdown.width - margin));
  const below = lineTop + caret.lineHeight + 2;
  const fitsBelow = below + dropdown.height <= viewport.height - margin;
  const top = fitsBelow || lineTop - dropdown.height - 2 < margin ? below : lineTop - dropdown.height - 2;
  return { left, top };
}
