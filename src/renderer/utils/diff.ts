/**
 * Diff viewer helper.
 *
 * Pure, offline, renderer-side. Ships linear-space O(N+M) Myers divide-and-conquer
 * diff with an explicit search-step budget over three tokenization strategies:
 * lines, word-aware segments, and characters (grapheme clusters).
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
// Myers linear-space divide-and-conquer diff
// ---------------------------------------------------------------------------

/** Total diagonal evaluations allowed before falling back to a replace hunk. */
const DIFF_MAX_SEARCH_STEPS = 2_000_000;

interface MyersWorkspace {
  vf: Int32Array;
  vb: Int32Array;
  remainingSteps: number;
}

interface MiddleSplit {
  midStartX: number;
  midStartY: number;
  midEndX: number;
  midEndY: number;
  editSide: 'before' | 'after';
  editX: number;
  editY: number;
}

/**
 * Linear-space O(N+M) Myers divide-and-conquer diff with a bounded search
 * budget. Emits one DiffSegment per token; callers that want merged runs
 * pass the result through `mergeRuns`.
 */
function myersSegments(
  left: readonly string[],
  right: readonly string[],
  toText: (token: string) => string
): DiffSegment[] {
  const n = left.length;
  const m = right.length;

  if (n === 0 && m === 0) return [];
  if (n === 0) return right.map((token) => ({ kind: 'add', text: toText(token) } as const));
  if (m === 0) return left.map((token) => ({ kind: 'remove', text: toText(token) } as const));

  // Trim matching edges before allocating search buffers.
  let prefix = 0;
  while (prefix < n && prefix < m && left[prefix] === right[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    left[n - 1 - suffix] === right[m - 1 - suffix]
  ) {
    suffix += 1;
  }

  const out: DiffSegment[] = [];
  for (let i = 0; i < prefix; i += 1) {
    out.push({ kind: 'equal', text: toText(left[i]!) });
  }

  const a0 = prefix;
  const a1 = n - suffix;
  const b0 = prefix;
  const b1 = m - suffix;

  if (a0 === a1) {
    for (let j = b0; j < b1; j += 1) {
      out.push({ kind: 'add', text: toText(right[j]!) });
    }
  } else if (b0 === b1) {
    for (let i = a0; i < a1; i += 1) {
      out.push({ kind: 'remove', text: toText(left[i]!) });
    }
  } else {
    const maxD = Math.ceil((a1 - a0 + (b1 - b0)) / 2);
    const span = 2 * maxD + 3;
    const workspace: MyersWorkspace = {
      vf: new Int32Array(span),
      vb: new Int32Array(span),
      remainingSteps: DIFF_MAX_SEARCH_STEPS,
    };
    diffRange(left, a0, a1, right, b0, b1, toText, workspace, out);
  }

  for (let i = n - suffix; i < n; i += 1) {
    out.push({ kind: 'equal', text: toText(left[i]!) });
  }

  return canonicalizeHunks(out);
}

function diffRange(
  left: readonly string[],
  startA: number,
  endA: number,
  right: readonly string[],
  startB: number,
  endB: number,
  toText: (token: string) => string,
  ws: MyersWorkspace,
  out: DiffSegment[]
): void {
  let a0 = startA;
  let a1 = endA;
  let b0 = startB;
  let b1 = endB;

  while (a0 < a1 && b0 < b1 && left[a0] === right[b0]) {
    out.push({ kind: 'equal', text: toText(left[a0]!) });
    a0 += 1;
    b0 += 1;
  }

  let suffixCount = 0;
  while (a0 < a1 && b0 < b1 && left[a1 - 1] === right[b1 - 1]) {
    a1 -= 1;
    b1 -= 1;
    suffixCount += 1;
  }

  const n = a1 - a0;
  const m = b1 - b0;

  if (n === 0) {
    for (let j = b0; j < b1; j += 1) {
      out.push({ kind: 'add', text: toText(right[j]!) });
    }
  } else if (m === 0) {
    for (let i = a0; i < a1; i += 1) {
      out.push({ kind: 'remove', text: toText(left[i]!) });
    }
  } else {
    const split = findMiddleSnake(left, a0, n, right, b0, m, ws);
    if (!split) {
      // Search budget exhausted: emit a deterministic replace hunk for the remainder.
      for (let i = a0; i < a1; i += 1) {
        out.push({ kind: 'remove', text: toText(left[i]!) });
      }
      for (let j = b0; j < b1; j += 1) {
        out.push({ kind: 'add', text: toText(right[j]!) });
      }
    } else if (split.editSide === 'before') {
      diffRange(left, a0, a0 + split.editX, right, b0, b0 + split.editY, toText, ws, out);
      if (split.midStartX > split.editX) {
        out.push({ kind: 'remove', text: toText(left[a0 + split.editX]!) });
      } else {
        out.push({ kind: 'add', text: toText(right[b0 + split.editY]!) });
      }
      for (let x = split.midStartX; x < split.midEndX; x += 1) {
        out.push({ kind: 'equal', text: toText(left[a0 + x]!) });
      }
      diffRange(left, a0 + split.midEndX, a1, right, b0 + split.midEndY, b1, toText, ws, out);
    } else {
      diffRange(left, a0, a0 + split.midStartX, right, b0, b0 + split.midStartY, toText, ws, out);
      for (let x = split.midStartX; x < split.midEndX; x += 1) {
        out.push({ kind: 'equal', text: toText(left[a0 + x]!) });
      }
      if (split.editX > split.midEndX) {
        out.push({ kind: 'remove', text: toText(left[a0 + split.midEndX]!) });
      } else {
        out.push({ kind: 'add', text: toText(right[b0 + split.midEndY]!) });
      }
      diffRange(left, a0 + split.editX, a1, right, b0 + split.editY, b1, toText, ws, out);
    }
  }

  for (let s = 0; s < suffixCount; s += 1) {
    out.push({ kind: 'equal', text: toText(left[a1 + s]!) });
  }
}

function findMiddleSnake(
  left: readonly string[],
  a0: number,
  n: number,
  right: readonly string[],
  b0: number,
  m: number,
  ws: MyersWorkspace
): MiddleSplit | null {
  if (ws.remainingSteps <= 0) return null;

  const delta = n - m;
  const odd = (delta & 1) !== 0;
  const maxD = Math.ceil((n + m) / 2);
  const offset = maxD + 1;
  const span = 2 * maxD + 3;
  const { vf, vb } = ws;

  vf.fill(-1, 0, span);
  vb.fill(n + 1, 0, span);

  // d = 0: endpoints differ after edge trimming, so snakes stay at (0,0) and (n,m).
  vf[offset] = 0;
  vb[offset] = n;

  for (let d = 1; d <= maxD; d += 1) {
    let kMin = Math.max(-d, -m);
    if (((kMin ^ d) & 1) !== 0) kMin += 1;
    const kMax = Math.min(d, n);

    for (let k = kMin; k <= kMax; k += 2) {
      if (ws.remainingSteps <= 0) return null;
      ws.remainingSteps -= 1;

      const ki = offset + k;
      const leftX = k > -d ? vf[ki - 1]! : -1;
      const upX = k < d ? vf[ki + 1]! : -1;
      const canRight = leftX >= 0 && leftX < n;
      const canDown = upX >= 0 && upX - k <= m;
      if (!canRight && !canDown) {
        vf[ki] = -1;
        continue;
      }

      let px: number;
      let py: number;
      let sx: number;
      let sy: number;
      if (!canRight || (canDown && upX > leftX)) {
        px = upX;
        py = upX - (k + 1);
        sx = upX;
        sy = upX - k;
      } else {
        px = leftX;
        py = leftX - (k - 1);
        sx = leftX + 1;
        sy = py;
      }

      let x = sx;
      let y = sy;
      while (x < n && y < m && left[a0 + x] === right[b0 + y]) {
        x += 1;
        y += 1;
      }
      vf[ki] = x;

      if (odd) {
        const c = k - delta;
        if (c >= -(d - 1) && c <= d - 1) {
          const backU = vb[offset + c]!;
          if (backU <= n && x >= backU) {
            return {
              midStartX: sx,
              midStartY: sy,
              midEndX: x,
              midEndY: y,
              editSide: 'before',
              editX: px,
              editY: py,
            };
          }
        }
      }
    }

    let cMin = Math.max(-d, -n);
    if (((cMin ^ d) & 1) !== 0) cMin += 1;
    const cMax = Math.min(d, m);

    for (let c = cMin; c <= cMax; c += 2) {
      if (ws.remainingSteps <= 0) return null;
      ws.remainingSteps -= 1;

      const ci = offset + c;
      const k = delta + c;
      const rightU = c < d ? vb[ci + 1]! : n + 1;
      const downU = c > -d ? vb[ci - 1]! : n + 1;
      const canLeft = rightU <= n && rightU > 0;
      const canUp = downU <= n && downU - k >= 0;
      if (!canLeft && !canUp) {
        vb[ci] = n + 1;
        continue;
      }

      let endX: number;
      let endY: number;
      let nextX: number;
      let nextY: number;
      if (!canLeft || (canUp && downU < rightU)) {
        endX = downU;
        endY = downU - k;
        nextX = endX;
        nextY = endY + 1;
      } else {
        endX = rightU - 1;
        endY = endX - k;
        nextX = rightU;
        nextY = endY;
      }

      let u = endX;
      let v = endY;
      while (u > 0 && v > 0 && left[a0 + u - 1] === right[b0 + v - 1]) {
        u -= 1;
        v -= 1;
      }
      vb[ci] = u;

      if (!odd && k >= -d && k <= d) {
        const fwdX = vf[offset + k]!;
        if (fwdX >= 0 && fwdX >= u) {
          return {
            midStartX: u,
            midStartY: v,
            midEndX: endX,
            midEndY: endY,
            editSide: 'after',
            editX: nextX,
            editY: nextY,
          };
        }
      }
    }
  }

  return null;
}

/** Order removals before additions inside each contiguous non-equal hunk. */
function canonicalizeHunks(segments: readonly DiffSegment[]): DiffSegment[] {
  const result: DiffSegment[] = [];
  const removes: DiffSegment[] = [];
  const adds: DiffSegment[] = [];

  const flush = () => {
    for (const seg of removes) result.push(seg);
    for (const seg of adds) result.push(seg);
    removes.length = 0;
    adds.length = 0;
  };

  for (const seg of segments) {
    if (seg.kind === 'equal') {
      flush();
      result.push(seg);
    } else if (seg.kind === 'remove') {
      removes.push(seg);
    } else {
      adds.push(seg);
    }
  }
  flush();
  return result;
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
