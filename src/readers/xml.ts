/** A small XML reader, for the large and regular files inside an .xlsx. */

import { StringDecoder } from 'string_decoder';

export interface XmlHandler {
  /** An element starts; `attributes`: as written (see attribute). */
  open?(name: string, attributes: string): void;
  close?(name: string): void;
  text?(text: string): void;
}

/** Stops the reading (thrown by a handler). */
export const STOP = Symbol('stop');

const PIECE = 1 << 20;

/** Read `bytes` piece by piece (a sheet can be larger than a string may be). Names without their prefix. */
export function readXml(bytes: Buffer, handler: XmlHandler): void {
  const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe;
  const decoder = new StringDecoder(utf16 ? 'utf16le' : 'utf8');
  let rest = '';
  try {
    for (let from = 0; from < bytes.length; from += PIECE) {
      rest = readPiece(rest + decoder.write(bytes.subarray(from, from + PIECE)), handler);
    }
  } catch (error: unknown) {
    if (error !== STOP) { throw error; }
  }
}

/** Reads the whole tags of `xml`, returns what is left (from the last text or tag that may go on). */
function readPiece(xml: string, handler: XmlHandler): string {
  let at = 0;
  for (;;) {
    const tag = xml.indexOf('<', at);
    if (tag < 0) { return xml.slice(at); }
    if (xml.startsWith('<![CDATA[', tag)) {
      const end = xml.indexOf(']]>', tag);
      if (end < 0) { return xml.slice(at); }
      if (tag > at) { handler.text?.(unescapeXml(xml.slice(at, tag))); }
      handler.text?.(xml.slice(tag + 9, end));
      at = end + 3;
      continue;
    }
    if (xml.startsWith('<!--', tag)) {
      const end = xml.indexOf('-->', tag);
      if (end < 0) { return xml.slice(at); }
      at = end + 3;
      continue;
    }
    const end = xml.indexOf('>', tag);
    // "<![CDATA[" and "<!--" cut short look like other tags only without their ">"
    if (end < 0) { return xml.slice(at); }
    if (tag > at) { handler.text?.(unescapeXml(xml.slice(at, tag))); }
    at = end + 1;
    const first = xml.charCodeAt(tag + 1);
    if (first === 63 || first === 33) { continue; } // <? and <!
    if (first === 47) { handler.close?.(localName(xml.slice(tag + 2, end).trimEnd())); continue; }
    const empty = xml.charCodeAt(end - 1) === 47;
    const inside = xml.slice(tag + 1, empty ? end - 1 : end);
    const space = inside.search(/\s/);
    const name = localName(space < 0 ? inside : inside.slice(0, space));
    handler.open?.(name, space < 0 ? '' : inside.slice(space));
    if (empty) { handler.close?.(name); }
  }
}

function localName(name: string): string {
  const colon = name.indexOf(':');
  return colon < 0 ? name : name.slice(colon + 1);
}

const patterns = new Map<string, RegExp>();

/** The value of an attribute (its name without prefix, unless given with it). */
export function attribute(attributes: string, name: string): string | undefined {
  let pattern = patterns.get(name);
  if (!pattern) {
    pattern = new RegExp(`\\s(?:\\w+:)?${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
    patterns.set(name, pattern);
  }
  const found = pattern.exec(attributes);
  return found ? unescapeXml(found[1] ?? found[2]) : undefined;
}

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function unescapeXml(text: string): string {
  if (!text.includes('&')) { return text; }
  return text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (whole, hex, decimal, name) => {
    if (name) { return ENTITIES[name] ?? whole; }
    const code = hex ? parseInt(hex, 16) : Number(decimal);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}
