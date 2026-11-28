/**
 * The overlay shell for one line's answers. Monaco re-uses overlay nodes
 * across layouts, so the shell is plain DOM and the answers portal into it.
 */
export function createInlineResultNode(line: number): HTMLElement {
  const root = document.createElement('span');
  root.className = 'lingua-inline-result';
  root.setAttribute('data-testid', 'lingua-inline-result');
  root.setAttribute('data-line', String(line));
  return root;
}

/** Content wider than its box, past a pixel of rounding. */
export function isClipped(element: Element | null): boolean {
  return element instanceof HTMLElement && element.scrollWidth > element.clientWidth + 1;
}
