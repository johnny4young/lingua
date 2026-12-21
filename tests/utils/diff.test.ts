import { describe, expect, it } from 'vitest';
import {
  computeDiff,
  diffChars,
  diffLines,
  diffWords,
  summarizeDiff,
  type DiffSegment,
} from '@/utils/diff';

function flatten(segments: readonly DiffSegment[]): string {
  return segments
    .map((segment) => `${segment.kind[0]}${segment.text}`)
    .join('|');
}

describe('diffLines', () => {
  it('returns one equal segment per line for identical inputs', () => {
    // Line mode preserves per-line segments so the summary reflects line
    // counts, not "runs of equal text".
    const result = diffLines('a\nb\nc', 'a\nb\nc');
    expect(result).toEqual([
      { kind: 'equal', text: 'a' },
      { kind: 'equal', text: 'b' },
      { kind: 'equal', text: 'c' },
    ]);
  });

  it('emits remove + add at the mutated line while framing equal context', () => {
    const result = diffLines('a\nb\nc', 'a\nB\nc');
    const summary = summarizeDiff(result);
    expect(summary.add).toBe(1);
    expect(summary.remove).toBe(1);
    expect(summary.equal).toBe(2);
    expect(flatten(result)).toBe('ea|rb|aB|ec');
  });

  it('returns one add-segment per line for empty-vs-non-empty input', () => {
    const result = diffLines('', 'new\nline');
    expect(result).toEqual([
      { kind: 'add', text: 'new' },
      { kind: 'add', text: 'line' },
    ]);
  });

  it('returns one remove-segment per line when the right side is empty', () => {
    const result = diffLines('lost\nlines', '');
    expect(result).toEqual([
      { kind: 'remove', text: 'lost' },
      { kind: 'remove', text: 'lines' },
    ]);
  });

  it('returns an empty array when both sides are empty', () => {
    expect(diffLines('', '')).toEqual([]);
  });
});

describe('diffWords', () => {
  it('tokenizes whitespace as its own segment so spacing survives round-trip', () => {
    const result = diffWords('the quick fox', 'the slow fox');
    // Whitespace tokens before/after the mutated word stay in `equal` runs
    // and get merged with their neighboring equal text.
    expect(flatten(result)).toBe('ethe |rquick|aslow|e fox');
    // Every original character reappears once on at least one side.
    expect(result.map((s) => s.text).join('')).toBe('the quickslow fox');
  });

  it('recognizes a single-word insertion at the end', () => {
    const result = diffWords('lingua is fast', 'lingua is fast and safe');
    const summary = summarizeDiff(result);
    expect(summary.add).toBeGreaterThan(0);
    expect(summary.remove).toBe(0);
    // The trailing addition should contain " and safe".
    const joined = result.map((segment) => segment.text).join('');
    expect(joined).toBe('lingua is fast and safe');
  });

  it('merges adjacent same-kind tokens into single runs', () => {
    const result = diffWords('abc def', 'xyz def');
    // The word boundary between "abc" and "xyz" is clean: remove run + add run.
    expect(result.find((segment) => segment.kind === 'remove')?.text).toBe('abc');
    expect(result.find((segment) => segment.kind === 'add')?.text).toBe('xyz');
  });
});

describe('diffChars', () => {
  it('minimal single-char edit returns exact 4 segments', () => {
    const result = diffChars('abc', 'axc');
    expect(flatten(result)).toBe('ea|rb|ax|ec');
  });

  it('keeps emoji graphemes intact', () => {
    // Emoji with skin tone modifier — Array.from splits by code point, so
    // `👋🏽` is two entries. Diff should still work but treat them atomically.
    const result = diffChars('hi 👋', 'hi 👋🏽');
    const summary = summarizeDiff(result);
    expect(summary.add).toBe(1);
    expect(summary.remove).toBe(0);
  });

  it('identical inputs collapse to one equal segment regardless of length', () => {
    const text = 'a'.repeat(500);
    const result = diffChars(text, text);
    expect(result).toEqual([{ kind: 'equal', text }]);
  });
});

describe('computeDiff dispatch', () => {
  it('routes to the right tokenizer by granularity', () => {
    expect(computeDiff('ab', 'ab', 'line')).toEqual([{ kind: 'equal', text: 'ab' }]);
    expect(computeDiff('ab', 'ab', 'word')).toEqual([{ kind: 'equal', text: 'ab' }]);
    expect(computeDiff('ab', 'ab', 'character')).toEqual([{ kind: 'equal', text: 'ab' }]);
  });

  it('word-level catches a typo in the middle of a sentence', () => {
    const result = computeDiff(
      'the quick brown fox',
      'the slow brown fox',
      'word'
    );
    const removes = result.filter((segment) => segment.kind === 'remove').map((s) => s.text);
    const adds = result.filter((segment) => segment.kind === 'add').map((s) => s.text);
    expect(removes).toContain('quick');
    expect(adds).toContain('slow');
  });

  it('clamps inputs that exceed the safety threshold without throwing', () => {
    const huge = 'x'.repeat(50_000);
    const result = computeDiff(huge, `${huge}y`, 'character');
    // The helper clamps to 40_000 chars per side, so the left/right both
    // become identical prefixes of length 40_000. No throw, a single
    // equal segment is acceptable.
    expect(result.length).toBeGreaterThan(0);
  });
});

describe('summarizeDiff', () => {
  it('counts segments by kind', () => {
    const segments: DiffSegment[] = [
      { kind: 'equal', text: 'a' },
      { kind: 'add', text: 'b' },
      { kind: 'remove', text: 'c' },
      { kind: 'equal', text: 'd' },
    ];
    expect(summarizeDiff(segments)).toEqual({ add: 1, remove: 1, equal: 2 });
  });

  it('returns zero counts for empty input', () => {
    expect(summarizeDiff([])).toEqual({ add: 0, remove: 0, equal: 0 });
  });
});

/** Exact O(N*M) LCS/edit-distance reference oracle for property testing. */
function exactEditDistance(left: readonly string[], right: readonly string[]): number {
  const n = left.length;
  const m = right.length;
  const dp = new Int32Array(m + 1);
  for (let j = 0; j <= m; j += 1) dp[j] = j;
  for (let i = 1; i <= n; i += 1) {
    let prevDiag = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= m; j += 1) {
      const saved = dp[j]!;
      if (left[i - 1] === right[j - 1]) {
        dp[j] = prevDiag;
      } else {
        dp[j] = 1 + Math.min(dp[j]!, dp[j - 1]!);
      }
      prevDiag = saved;
    }
  }
  return dp[m]!;
}

function assertExactReconstruction(
  segments: readonly DiffSegment[],
  expectedLeft: string,
  expectedRight: string,
  joiner = ''
): void {
  const left = segments
    .filter((s) => s.kind !== 'add')
    .map((s) => s.text)
    .join(joiner);
  const right = segments
    .filter((s) => s.kind !== 'remove')
    .map((s) => s.text)
    .join(joiner);
  expect(left).toBe(expectedLeft);
  expect(right).toBe(expectedRight);
}

function assertRemoveBeforeAdd(segments: readonly DiffSegment[]): void {
  let seenAddInHunk = false;
  for (const seg of segments) {
    if (seg.kind === 'equal') {
      seenAddInHunk = false;
    } else if (seg.kind === 'add') {
      seenAddInHunk = true;
    } else {
      expect(seenAddInHunk).toBe(false);
    }
  }
}

describe('Myers linear-space invariants and budget', () => {
  it('matches exact minimum edit distance and remove-before-add order across random pairs', () => {
    // Deterministic PRNG (Mulberry32) so failures are 100% reproducible.
    let seed = 0x51a7f31d;
    const nextInt = (max: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % max;
    };

    const alphabet = ['a', 'b', 'c', 'd', 'e', 'f'];
    const sizes: Array<[number, number]> = [
      [0, 5],
      [5, 0],
      [1, 35],
      [35, 1],
      [2, 2],
      [12, 13],
      [40, 40],
      [80, 120],
      [120, 80],
    ];
    for (let trial = 0; trial < 60; trial += 1) {
      sizes.push([nextInt(60), nextInt(60)]);
    }

    for (const [n, m] of sizes) {
      const leftLines = Array.from({ length: n }, () => alphabet[nextInt(alphabet.length)]!);
      const rightLines = Array.from({ length: m }, () => alphabet[nextInt(alphabet.length)]!);
      const leftText = leftLines.join('\n');
      const rightText = rightLines.join('\n');

      const segments = diffLines(leftText, rightText);
      const summary = summarizeDiff(segments);
      const expectedDist = exactEditDistance(leftLines, rightLines);

      expect(summary.add + summary.remove).toBe(expectedDist);
      assertExactReconstruction(segments, leftText, rightText, '\n');
      assertRemoveBeforeAdd(segments);
    }
  });

  it('stays exact for a 3,000-line file with every other line edited', () => {
    // Short lines keep both sides under DIFF_MAX_INPUT_CHARS.
    const base = Array.from({ length: 3000 }, (_, i) => `l${i}`);
    const changed = base.map((line, i) => (i % 2 === 0 ? `${line}*` : line));
    const leftText = base.join('\n');
    const rightText = changed.join('\n');

    const segments = diffLines(leftText, rightText);
    const summary = summarizeDiff(segments);
    const leftLines = leftText.split('\n');
    const rightLines = rightText.split('\n');

    expect(summary.add + summary.remove).toBe(exactEditDistance(leftLines, rightLines));
    assertExactReconstruction(segments, leftText, rightText, '\n');
  });

  it('handles 40,000-char completely dissimilar inputs within a bounded time and memory budget', () => {
    const left = 'a'.repeat(40_000);
    const right = 'b'.repeat(40_000);
    const startedAt = performance.now();
    const segments = diffChars(left, right);
    const elapsedMs = performance.now() - startedAt;

    expect(elapsedMs).toBeLessThan(1000);
    assertExactReconstruction(segments, left, right);
    assertRemoveBeforeAdd(segments);
    expect(segments).toEqual([
      { kind: 'remove', text: left },
      { kind: 'add', text: right },
    ]);
  });

  it('handles 40,000-char dissimilar inputs with matching prefix and suffix cleanly', () => {
    const prefix = 'HEAD_';
    const suffix = '_TAIL';
    const leftMid = 'x'.repeat(39_990);
    const rightMid = 'y'.repeat(39_990);
    const left = `${prefix}${leftMid}${suffix}`;
    const right = `${prefix}${rightMid}${suffix}`;

    const startedAt = performance.now();
    const segments = diffChars(left, right);
    const elapsedMs = performance.now() - startedAt;

    expect(elapsedMs).toBeLessThan(1000);
    assertExactReconstruction(segments, left, right);
    assertRemoveBeforeAdd(segments);
    expect(segments[0]).toEqual({ kind: 'equal', text: prefix });
    expect(segments[segments.length - 1]).toEqual({ kind: 'equal', text: suffix });
  });
});
