/**
 * Diff viewer helper.
 *
 * Pure, offline, renderer-side. Ships Myers O((N+M)·D) diff over three
 * tokenization strategies: lines, word-aware segments, and characters
 * (grapheme clusters). Every emitter returns a `DiffSegment[]` where
 * adjacent same-kind segments are merged so consumers render runs, not
 * a firehose of single-token edits.
 *
 * Myers-diff reference: "An O(ND) Difference Algorithm and Its Variations"
 * Eugene W. Myers, 1986. We use the forward D-path variant with explicit
 * path reconstruction (the straightforward one, not the divide-and-conquer
 * refinement), with a search budget so large dissimilar inputs end in a
 * replace hunk instead of freezing the panel.
 */

type DiffKind = 'equal' | 'add' | 'remove';

export interface DiffSegment {
  kind: DiffKind;
  text: string;
}

/** Grain of the diff. Callers pick it from the panel selector. */
export type DiffGranularity = 'line' | 'word' | 'character';

/** Maximum input we accept per side before refusing to allocate arrays. */
export const DIFF_MAX_INPUT_CHARS = 40_000;

/**
 * Fold the tokenizers into a single entry point. `granularity` decides
 * how both sides are tokenized; the output is always `DiffSegment[]` with
 * adjacent runs of the same kind merged.
 */
export function computeDiff(
  left: string,
  right: string,
  granularity: DiffGranularity
): DiffSegment[] {
  if (granularity === 'line') return diffLines(left, right);
  if (granularity === 'word') return diffWords(left, right);
  return diffChars(left, right);
}

export function diffLines(left: string, right: string): DiffSegment[] {
  const leftTokens = tokenizeLines(clamp(left));
  const rightTokens = tokenizeLines(clamp(right));
  // Line mode intentionally keeps one segment per original line so the
  // summary counts reflect "lines added / removed" and the renderer can
  // emit one row per segment. Merging would fuse unrelated neighboring
  // lines into a single run.
  return myersSegments(leftTokens, rightTokens, identity);
}

export function diffWords(left: string, right: string): DiffSegment[] {
  const leftTokens = tokenizeWords(clamp(left));
  const rightTokens = tokenizeWords(clamp(right));
  return mergeRuns(myersSegments(leftTokens, rightTokens, identity));
}

export function diffChars(left: string, right: string): DiffSegment[] {
  const leftTokens = tokenizeChars(clamp(left));
  const rightTokens = tokenizeChars(clamp(right));
  return mergeRuns(myersSegments(leftTokens, rightTokens, identity));
}

/** Aggregated counts — handy for the UI summary strip. */
export function summarizeDiff(segments: readonly DiffSegment[]): {
  add: number;
  remove: number;
  equal: number;
} {
  let add = 0;
  let remove = 0;
  let equal = 0;
  for (const segment of segments) {
    if (segment.kind === 'add') add += 1;
    else if (segment.kind === 'remove') remove += 1;
    else equal += 1;
  }
  return { add, remove, equal };
}

// ---------------------------------------------------------------------------
// Tokenizers
// ---------------------------------------------------------------------------

function clamp(input: string): string {
  return input.length > DIFF_MAX_INPUT_CHARS ? input.slice(0, DIFF_MAX_INPUT_CHARS) : input;
}

/**
 * Line tokens are bare lines (without the trailing `\n`). That matches the
 * legacy behavior of `developerUtilities.computeLineDiff` and keeps the
 * summary counts line-oriented: "line three" and "line three\n" are the
 * same logical line regardless of whether the file ends with a newline.
 */
function tokenizeLines(input: string): string[] {
  if (input === '') return [];
  return input.split('\n');
}

/**
 * Word tokens preserve whitespace runs as their own tokens so the output
 * can be rendered inline without reconstructing spacing from thin air.
 * Grouping rule: consecutive ASCII word chars are one token; anything else
 * (whitespace, punctuation, emoji, CJK) is emitted per-grapheme so small
 * edits stay local.
 */
function tokenizeWords(input: string): string[] {
  const tokens: string[] = [];
  const chars = Array.from(input);
  let buffer = '';
  let wordBufferIsAlnum = false;

  const isAlnum = (ch: string): boolean => /[A-Za-z0-9_]/.test(ch);
  const flush = () => {
    if (buffer.length > 0) {
      tokens.push(buffer);
      buffer = '';
    }
  };

  for (const ch of chars) {
    const alnum = isAlnum(ch);
    if (alnum && (buffer.length === 0 || wordBufferIsAlnum)) {
      buffer += ch;
      wordBufferIsAlnum = true;
      continue;
    }
    // Character boundary — flush whatever we had and emit the non-word
    // grapheme as its own token so single-char punctuation edits stay local.
    flush();
    tokens.push(ch);
    wordBufferIsAlnum = false;
  }
  flush();
  return tokens;
}

/** Character tokens iterate by grapheme code point (handles surrogate pairs). */
function tokenizeChars(input: string): string[] {
  return Array.from(input);
}

function identity(token: string): string {
  return token;
}

// ---------------------------------------------------------------------------
// Myers diff
// ---------------------------------------------------------------------------

/**
 * Diagonals the search may visit before the changed middle falls back to one
 * replace hunk: exact up to about 5,600 edits, with the trace capped near 64 MB.
 */
const DIFF_MAX_SEARCH_STEPS = 16_000_000;

/**
 * Myers diff over the tokens left after trimming the shared prefix and
 * suffix. Returns a flat list of one-token DiffSegments; `mergeRuns`
 * collapses adjacent same-kind segments afterwards.
 */
function myersSegments(
  left: readonly string[],
  right: readonly string[],
  toText: (token: string) => string
): DiffSegment[] {
  let prefix = 0;
  while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < left.length - prefix &&
    suffix < right.length - prefix &&
    left[left.length - 1 - suffix] === right[right.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const equal = (token: string) => ({ kind: 'equal', text: toText(token) } as const);
  return [
    ...left.slice(0, prefix).map(equal),
    ...searchSegments(
      left.slice(prefix, left.length - suffix),
      right.slice(prefix, right.length - suffix),
      toText
    ),
    ...left.slice(left.length - suffix).map(equal),
  ];
}

function fullRewrite(
  left: readonly string[],
  right: readonly string[],
  toText: (token: string) => string
): DiffSegment[] {
  return [
    ...left.map((token) => ({ kind: 'remove', text: toText(token) } as const)),
    ...right.map((token) => ({ kind: 'add', text: toText(token) } as const)),
  ];
}

/**
 * Standard O((N+M)·D) forward Myers diff with path reconstruction. Each D
 * keeps only the d+1 diagonals it reached, so the trace is O(D²) and the
 * step budget bounds it.
 */
function searchSegments(
  left: readonly string[],
  right: readonly string[],
  toText: (token: string) => string
): DiffSegment[] {
  const n = left.length;
  const m = right.length;

  // Fast paths — Myers is overkill for these cases.
  if (n === 0 && m === 0) return [];
  if (n === 0) return right.map((token) => ({ kind: 'add', text: toText(token) } as const));
  if (m === 0) return left.map((token) => ({ kind: 'remove', text: toText(token) } as const));

  // Shared tokens bound the LCS, so D is at least minD; reaching round D visits
  // D(D+1)/2 diagonals, so skip a search the budget could never finish.
  const counts = new Map<string, number>();
  for (const token of left) counts.set(token, (counts.get(token) ?? 0) + 1);
  let shared = 0;
  for (const token of right) {
    const count = counts.get(token);
    if (count) {
      counts.set(token, count - 1);
      shared += 1;
    }
  }
  const minD = n + m - 2 * shared;
  if ((minD * (minD + 1)) / 2 >= DIFF_MAX_SEARCH_STEPS) return fullRewrite(left, right, toText);

  const max = n + m;
  const vSize = 2 * max + 1;
  const offset = max;
  const v = new Int32Array(vSize);
  const trace: Int32Array[] = [];

  let searched = 0;
  let foundD = -1;
  outer: for (let d = 0; d <= max; d += 1) {
    // Row d holds x for k = -d, -d+2, ..., d at index (k + d) / 2.
    const row = new Int32Array(d + 1);
    trace.push(row);
    for (let k = -d; k <= d; k += 2) {
      searched += 1;
      if (searched > DIFF_MAX_SEARCH_STEPS) break outer;
      const kIndex = k + offset;
      let x: number;
      if (k === -d || (k !== d && v[kIndex - 1]! < v[kIndex + 1]!)) {
        x = v[kIndex + 1]!;
      } else {
        x = v[kIndex - 1]! + 1;
      }
      let y = x - k;
      while (x < n && y < m && left[x] === right[y]) {
        x += 1;
        y += 1;
      }
      v[kIndex] = x;
      row[(k + d) >> 1] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break outer;
      }
    }
  }

  // Search budget exhausted: treat the middle as a full rewrite.
  if (foundD < 0) return fullRewrite(left, right, toText);

  // Trace back from (n, m) to (0, 0).
  const path: { x: number; y: number }[] = [];
  let x = n;
  let y = m;
  for (let d = foundD; d > 0; d -= 1) {
    const vPrev = trace[d - 1]!;
    const prevAt = (prevK: number) => vPrev[(prevK + d - 1) >> 1]!;
    const k = x - y;
    let prevK: number;
    if (k === -d || (k !== d && prevAt(k - 1) < prevAt(k + 1))) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = prevAt(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      path.push({ x: x - 1, y: y - 1 });
      x -= 1;
      y -= 1;
    }
    if (d > 0) {
      path.push({ x: prevX, y: prevY });
      x = prevX;
      y = prevY;
    }
  }
  while (x > 0 && y > 0) {
    path.push({ x: x - 1, y: y - 1 });
    x -= 1;
    y -= 1;
  }

  // Walk from the start, emitting equal/remove/add segments.
  const segments: DiffSegment[] = [];
  let i = 0;
  let j = 0;
  const steps = path.slice().reverse();
  for (const step of steps) {
    while (i < step.x && j < step.y && left[i] !== right[j]) {
      // should not happen with valid Myers path
      break;
    }
    while (i < step.x) {
      segments.push({ kind: 'remove', text: toText(left[i]!) });
      i += 1;
    }
    while (j < step.y) {
      segments.push({ kind: 'add', text: toText(right[j]!) });
      j += 1;
    }
    if (i === step.x && j === step.y && i < n && j < m && left[i] === right[j]) {
      segments.push({ kind: 'equal', text: toText(left[i]!) });
      i += 1;
      j += 1;
    }
  }
  while (i < n) {
    segments.push({ kind: 'remove', text: toText(left[i]!) });
    i += 1;
  }
  while (j < m) {
    segments.push({ kind: 'add', text: toText(right[j]!) });
    j += 1;
  }

  return segments;
}

/**
 * Collapse adjacent segments of the same kind. We emit one segment per
 * token during Myers for simplicity; the UI cares about runs.
 */
function mergeRuns(segments: readonly DiffSegment[]): DiffSegment[] {
  const merged: DiffSegment[] = [];
  for (const segment of segments) {
    const last = merged[merged.length - 1];
    if (last && last.kind === segment.kind) {
      last.text += segment.text;
    } else {
      merged.push({ kind: segment.kind, text: segment.text });
    }
  }
  return merged;
}
