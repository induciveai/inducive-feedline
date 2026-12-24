// Stub replacements for the `entities` module that htmlparser2 + dom-serializer import.
// We parse with decodeEntities:false and never serialize the DOM back to HTML, so the
// entity decode tables and the encode helpers are never exercised. This drops the
// ~100KB HTML entity lookup table from the bundle.

// --- used by htmlparser2 Tokenizer (constructed, never invoked with decodeEntities:false) ---
export class EntityDecoder {
  constructor() {}
  startEntity() {}
  write() {
    return 0;
  }
  end() {}
}
export const DecodingMode = { Legacy: 0, Strict: 1, Attribute: 2 };
export const htmlDecodeTree = [];
export const xmlDecodeTree = [];
export function fromCodePoint(codePoint) {
  return codePoint === undefined || codePoint === null ? "" : String.fromCodePoint(codePoint);
}

// --- used by dom-serializer (never invoked here) ---
export function encodeXML(value) {
  return String(value);
}
export function escapeAttribute(value) {
  return String(value);
}
export function escapeText(value) {
  return String(value);
}
export function encodeHTML(value) {
  return String(value);
}
export function escape(value) {
  return String(value);
}
export function decodeHTML(value) {
  return String(value);
}
export function decodeXML(value) {
  return String(value);
}

// htmlparser2 12 / dom-serializer 3 also import this (serializer only, never invoked here).
export function decodeHTMLAttribute(value) {
  return String(value);
}
