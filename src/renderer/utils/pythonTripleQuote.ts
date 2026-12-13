/** The triple quote still open after a Python line, given the one open before it. */
export function tripleQuoteAfter(open: string | null, text: string): string | null {
  let current = open;
  let i = 0;
  while (i < text.length) {
    if (current !== null) {
      if (text[i] === '\\') {
        i += 2;
        continue;
      }
      if (text.startsWith(current, i)) {
        current = null;
        i += 3;
        continue;
      }
      i += 1;
      continue;
    }
    const ch = text[i];
    if (ch === '#') break;
    if (text.startsWith('"""', i) || text.startsWith("'''", i)) {
      current = text.slice(i, i + 3);
      i += 3;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i += 1;
      while (i < text.length) {
        if (text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text[i] === ch) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return current;
}
