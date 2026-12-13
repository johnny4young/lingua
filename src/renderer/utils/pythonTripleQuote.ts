const PY_TRIPLE = /"""|'''/g;

/** The triple quote still open after a Python line, given the one open before it. */
export function tripleQuoteAfter(open: string | null, text: string): string | null {
  let current = open;
  for (const quote of (current ? text : text.replace(/#.*$/, '')).match(PY_TRIPLE) ?? []) {
    if (!current) current = quote;
    else if (current === quote) current = null;
  }
  return current;
}
