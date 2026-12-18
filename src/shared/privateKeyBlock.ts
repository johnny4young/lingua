/** Single definition of when a PEM private key header counts as a key, for the redactor and the line trackers. */

const BEGIN = String.raw`-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----`;
const END = String.raw`-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----`;
// RFC 1421 encrypted keys put Proc-Type/DEK-Info fields and a blank line before the body.
const HEADER_FIELDS = String.raw`(?:[ \t]*[A-Za-z][\w-]*:[^\n]*\r?\n)*(?:[ \t]*\r?\n)?`;
// A key pasted into a comment keeps the comment token on every body line.
const LINE_LEAD = String.raw`[ \t]*(?:(?:\/\/|#|--|\*|;)+[ \t]+)?`;
const BODY_LINES = String.raw`${LINE_LEAD}[A-Za-z0-9+/=]{16,}[ \t]*(?:\r?\n|$)(?:${LINE_LEAD}[A-Za-z0-9+/=]+[ \t]*(?:\r?\n|$))*`;
// A leading comment token marks a header as a quote of it rather than a key being printed.
const QUOTING_PREFIX = /^[ \t]*(?:\/\/|\/\*|#|--|\*)/;

/**
 * A key through its END line; with no END, only the base64 body lines that follow the header,
 * so a key cut by a size cap is masked but a bare mention of the header is not.
 */
export const PRIVATE_KEY_PATTERN = new RegExp(`${BEGIN}(?:[\\s\\S]*?${END}|[ \\t]*\\r?\\n${HEADER_FIELDS}${BODY_LINES}[A-Za-z0-9+/=]*)`, 'g');

const BEGIN_AT_LINE_END = new RegExp(`${BEGIN}(?=[ \\t]*(?:\\r?\\n|$))`, 'g');
const END_MARKER = new RegExp(END, 'g');
const HAS_END_MARKER = new RegExp(END);
const BODY_AFTER_HEADER = new RegExp(`^[ \\t]*\\r?\\n${HEADER_FIELDS}${BODY_LINES}`);
const BODY_LOOKAHEAD_LINES = 12;
const lastEndByTexts = new WeakMap<readonly string[], number>();

/**
 * Whether the text from `texts[index]` on is inside a key afterwards. A header ending a line opens a
 * key (fail closed) unless the line opens with a comment token; a commented header opens one
 * only when base64 body lines follow or an END line comes later. `texts` are the consecutive lines or
 * entries, `texts[index]` being `raw`.
 */
export function nextPrivateKeyState(raw: string, inside: boolean, texts: readonly string[] = [], index = 0): boolean {
  const events: Array<{ at: number; begin: boolean; end: number }> = [];
  for (const m of raw.matchAll(BEGIN_AT_LINE_END)) events.push({ at: m.index, begin: true, end: m.index + m[0].length });
  for (const m of raw.matchAll(END_MARKER)) events.push({ at: m.index, begin: false, end: m.index + m[0].length });
  events.sort((a, b) => b.at - a.at);
  for (const event of events) {
    if (!event.begin) return false;
    const prefix = raw.slice(raw.lastIndexOf('\n', event.at) + 1, event.at);
    if (!QUOTING_PREFIX.test(prefix) || opensQuotedKey(raw.slice(event.end), texts, index)) return true;
  }
  return inside;
}

function lastEndIndex(texts: readonly string[]): number {
  let last = lastEndByTexts.get(texts);
  if (last === undefined) {
    last = -1;
    for (let i = texts.length - 1; i >= 0 && last < 0; i -= 1) if (HAS_END_MARKER.test(texts[i]!)) last = i;
    lastEndByTexts.set(texts, last);
  }
  return last;
}

function opensQuotedKey(rest: string, texts: readonly string[], index: number): boolean {
  const tail = rest.replace(/[ \t\r\n]+$/, '');
  const ahead = texts.slice(index + 1, index + 1 + BODY_LOOKAHEAD_LINES).join('\n');
  if (BODY_AFTER_HEADER.test(tail === '' ? `\n${ahead}` : `${tail}\n${ahead}`)) return true;
  return lastEndIndex(texts) > index;
}
