/**
 * A JSON value changed as a whole (the inspector sends the whole value of
 * a cell) put back in the text it had, changing only what differs: the
 * rest of the text — its spaces and line breaks, the order of its keys,
 * its numbers and strings as written (1.50, "è") — stays as it was.
 * What is new is written in the text's own style (": " or ":", one line
 * or indented lines).
 */

interface Scalar { kind: 'scalar'; start: number; end: number; raw: string }
interface Member { key: string; keyStart: number; value: Node }
interface ObjectNode { kind: 'object'; start: number; end: number; members: Member[] }
interface ArrayNode { kind: 'array'; start: number; end: number; items: Node[] }
type Node = Scalar | ObjectNode | ArrayNode;

/** How the text is written: what follows a key, what is between items on one line, its indentation step. */
interface Style {
  colon: string;
  comma: string;
  lines: boolean;
  step: string;
  newline: string;
}

/**
 * `text` with the value of `json` in it, only what differs changed. Either
 * not valid JSON: `json` as it is.
 */
export function patchJson(text: string, json: string): string {
  let before: Node;
  let after: Node;
  try {
    before = parse(text);
    after = parse(json);
  } catch {
    return json;
  }
  const style = styleOf(text, before);
  return text.slice(0, before.start) + patch(text, before, after, style) + text.slice(before.end);
}

// ─── Reading: each value with where it is ───────────────────────────────────

function parse(text: string): Node {
  let at = 0;
  const space = () => { while (at < text.length && ' \t\n\r'.includes(text[at])) { at++; } };
  const fail = (): never => { throw new SyntaxError(`Not JSON at ${at}`); };
  const string = (): string => {
    const start = at;
    at++;
    while (at < text.length && text[at] !== '"') { at += text[at] === '\\' ? 2 : 1; }
    if (at >= text.length) { fail(); }
    at++;
    return text.slice(start, at);
  };
  const value = (depth: number): Node => {
    if (depth > 500) { fail(); }
    space();
    const start = at;
    const c = text[at];
    if (c === '{') {
      at++;
      const members: Member[] = [];
      space();
      if (text[at] === '}') { at++; return { kind: 'object', start, end: at, members }; }
      for (;;) {
        space();
        if (text[at] !== '"') { fail(); }
        const keyStart = at;
        const key = JSON.parse(string()) as string;
        space();
        if (text[at] !== ':') { fail(); }
        at++;
        members.push({ key, keyStart, value: value(depth + 1) });
        space();
        if (text[at] === ',') { at++; continue; }
        if (text[at] === '}') { at++; return { kind: 'object', start, end: at, members }; }
        fail();
      }
    }
    if (c === '[') {
      at++;
      const items: Node[] = [];
      space();
      if (text[at] === ']') { at++; return { kind: 'array', start, end: at, items }; }
      for (;;) {
        items.push(value(depth + 1));
        space();
        if (text[at] === ',') { at++; continue; }
        if (text[at] === ']') { at++; return { kind: 'array', start, end: at, items }; }
        fail();
      }
    }
    if (c === '"') { string(); return { kind: 'scalar', start, end: at, raw: text.slice(start, at) }; }
    const word = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(text.slice(at, at + 400));
    if (!word) { fail(); }
    at += word![0].length;
    return { kind: 'scalar', start, end: at, raw: word![0] };
  };
  const root = value(0);
  space();
  if (at !== text.length) { fail(); }
  return root;
}

/** Two values written alike or the same: a string however escaped, a number however written (1.50 and 1.5). */
function sameScalar(a: string, b: string): boolean {
  if (a === b) { return true; }
  if (a[0] === '"' && b[0] === '"') { return JSON.parse(a) === JSON.parse(b); }
  const number = /^-?\d/;
  if (!number.test(a) || !number.test(b)) { return false; }
  // Past 15 digits a double is not exact: then only the same text is the same number
  const digits = (n: string) => n.replace(/[eE].*$/, '').replace(/[-.]/g, '').replace(/^0+/, '').length;
  return digits(a) <= 15 && digits(b) <= 15 && Number(a) === Number(b);
}

// ─── The text's style ───────────────────────────────────────────────────────

function styleOf(text: string, root: Node): Style {
  let colon: string | undefined;
  let comma: string | undefined;
  let lines = false;
  let step: string | undefined;
  let newline = '\n';
  const visit = (node: Node, depth: number) => {
    if (node.kind === 'scalar') { return; }
    const children = node.kind === 'object' ? node.members.map(m => ({ start: m.keyStart, value: m.value })) : node.items.map(v => ({ start: v.start, value: v }));
    if (node.kind === 'object' && node.members.length > 0 && colon === undefined) {
      const m = node.members[0];
      const between = text.slice(m.keyStart, m.value.start);
      colon = between.slice(between.lastIndexOf('"') + 1).replace(/\s*\n\s*/g, ' ');
    }
    for (let i = 1; i < children.length; i++) {
      const gap = text.slice(children[i - 1].value.end, children[i].start);
      if (gap.includes('\n')) {
        lines = true;
        if (gap.includes('\r\n')) { newline = '\r\n'; }
        if (step === undefined) {
          const inner = indentAt(text, children[i].start);
          const outer = indentAt(text, node.end - 1);
          if (inner.startsWith(outer) && inner.length > outer.length) { step = inner.slice(outer.length); }
        }
      } else if (comma === undefined) {
        comma = gap.trim() === ',' ? gap.replace(/^\s*/, '') : ', ';
      }
    }
    children.forEach(child => visit(child.value, depth + 1));
  };
  visit(root, 0);
  colon = colon ?? ': ';
  return { colon, comma: comma ?? (colon === ':' ? ',' : ', '), lines, step: step ?? '  ', newline };
}

/** The spaces at the start of the line `at` is on. */
function indentAt(text: string, at: number): string {
  const lineStart = text.lastIndexOf('\n', at - 1) + 1;
  return /^[ \t]*/.exec(text.slice(lineStart))![0];
}

// ─── Writing ────────────────────────────────────────────────────────────────

/** The text of `a` with `b`'s value: what is the same kept as written. */
function patch(text: string, a: Node, b: Node, style: Style): string {
  if (a.kind === 'scalar' && b.kind === 'scalar') { return sameScalar(a.raw, b.raw) ? text.slice(a.start, a.end) : b.raw; }
  if (a.kind === 'object' && b.kind === 'object') {
    const byKey = new Map(b.members.map(m => [m.key, m]));
    const kept = a.members.filter(m => byKey.has(m.key));
    const known = new Set(a.members.map(m => m.key));
    const added = b.members.filter(m => !known.has(m.key));
    const parts = kept.map(m => text.slice(m.keyStart, m.value.start) + patch(text, m.value, byKey.get(m.key)!.value, style));
    const indent = childIndent(text, a, a.members.map(m => m.keyStart), style);
    for (const m of added) { parts.push(JSON.stringify(m.key) + style.colon + write(m.value, style, indent)); }
    return container(text, a, a.members.map(m => [m.keyStart, m.value.end]), parts, kept.length === a.members.length, style, indent, '{', '}');
  }
  if (a.kind === 'array' && b.kind === 'array') {
    const common = Math.min(a.items.length, b.items.length);
    const parts = a.items.slice(0, common).map((item, i) => patch(text, item, b.items[i], style));
    const indent = childIndent(text, a, a.items.map(v => v.start), style);
    for (const item of b.items.slice(common)) { parts.push(write(item, style, indent)); }
    return container(text, a, a.items.map(v => [v.start, v.end]), parts, common === a.items.length, style, indent, '[', ']');
  }
  // Of another kind: written anew
  return write(b, style, indentAt(text, a.start));
}

/** The indentation of a container's items: as its own are, or a step more than the line it is on. */
function childIndent(text: string, node: Node, starts: number[], style: Style): string {
  const own = starts.find(start => text.lastIndexOf('\n', start - 1) > node.start);
  return own !== undefined ? indentAt(text, own) : indentAt(text, node.start) + style.step;
}

/**
 * A container's text from its items' texts (`parts`): the spaces between
 * them as they were (`unchanged`: none removed), its first and last as they
 * were; one that had none, in the text's style.
 */
function container(
  text: string, node: Node, spans: number[][], parts: string[], unchanged: boolean,
  style: Style, indent: string, open: string, close: string
): string {
  if (parts.length === 0) { return open + close; }
  if (spans.length === 0) {
    if (!style.lines) { return open + parts.join(style.comma) + close; }
    const outer = indentAt(text, node.start);
    return open + style.newline + indent + parts.join(',' + style.newline + indent) + style.newline + outer + close;
  }
  const gaps = spans.slice(1).map((span, i) => text.slice(spans[i][1], span[0]));
  const usual = gaps[0] ?? (text.slice(node.start, spans[0][0]).includes('\n') ? ',' + style.newline + indent : style.comma);
  const head = text.slice(node.start, spans[0][0]);
  const tail = text.slice(spans[spans.length - 1][1], node.end);
  let out = head;
  parts.forEach((part, i) => {
    if (i > 0) { out += unchanged && i < spans.length ? gaps[i - 1] : (gaps[i - 1] ?? usual); }
    out += part;
  });
  return out + tail;
}

/** A value written in the text's style, its items indented from `indent`. */
function write(node: Node, style: Style, indent: string): string {
  if (node.kind === 'scalar') { return node.raw; }
  const inner = indent + style.step;
  const parts = node.kind === 'object'
    ? node.members.map(m => JSON.stringify(m.key) + style.colon + write(m.value, style, inner))
    : node.items.map(item => write(item, style, inner));
  const [open, close] = node.kind === 'object' ? ['{', '}'] : ['[', ']'];
  if (parts.length === 0) { return open + close; }
  if (!style.lines) { return open + parts.join(style.comma) + close; }
  return open + style.newline + inner + parts.join(',' + style.newline + inner) + style.newline + indent + close;
}
