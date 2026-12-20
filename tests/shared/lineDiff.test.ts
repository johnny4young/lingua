import { describe, expect, it } from 'vitest';

import { computeLineDiff } from '../../src/shared/lineDiff';

describe('computeLineDiff', () => {
  it('reports identical inputs with no hunks', () => {
    expect(computeLineDiff('a\nb\n', 'a\nb\n')).toEqual({
      matches: true,
      firstDiffLine: null,
      baselineLines: 3,
      candidateLines: 3,
      hunks: [],
    });
  });

  it('distinguishes empty vs non-empty, trailing newlines, and CRLF vs LF', () => {
    const emptyVsText = computeLineDiff('', 'hello\n');
    expect(emptyVsText.matches).toBe(false);
    expect(emptyVsText.firstDiffLine).toBe(1);
    expect(emptyVsText.hunks[0]?.lines).toContain('+ hello');

    const newlineDrift = computeLineDiff('hello', 'hello\n');
    expect(newlineDrift.matches).toBe(false);
    expect(newlineDrift.firstDiffLine).toBe(2);

    const crlfDrift = computeLineDiff('a\nb', 'a\r\nb');
    expect(crlfDrift.matches).toBe(false);
    expect(crlfDrift.firstDiffLine).toBe(1);
  });

  it('finds a single changed line in a 50,000-line stream quickly', () => {
    const base = Array.from({ length: 50_000 }, (_, i) => `row-${i}`).join('\n');
    const cand = base.replace('row-42000', 'row-42000-changed');
    const diff = computeLineDiff(base, cand, { contextLines: 2 });
    expect(diff.matches).toBe(false);
    expect(diff.firstDiffLine).toBe(42_001);
    expect(diff.hunks).toHaveLength(1);
    expect(diff.hunks[0]?.lines).toEqual([
      '  row-41998',
      '  row-41999',
      '- row-42000',
      '+ row-42000-changed',
      '  row-42001',
      '  row-42002',
    ]);
  });

  it('coalesces separated changes into distinct hunks and falls back cleanly on huge middle windows', () => {
    const baseLines = Array.from({ length: 20 }, (_, i) => `line-${i}`);
    const candLines = [...baseLines];
    candLines[1] = 'LINE-1';
    candLines[18] = 'LINE-18';
    const separated = computeLineDiff(baseLines.join('\n'), candLines.join('\n'), { contextLines: 1 });
    expect(separated.hunks).toHaveLength(2);
    expect(separated.firstDiffLine).toBe(2);

    const hugeBase = Array.from({ length: 600 }, (_, i) => `old-${i}`).join('\n');
    const hugeCand = Array.from({ length: 600 }, (_, i) => `new-${i}`).join('\n');
    const fallback = computeLineDiff(hugeBase, hugeCand, { contextLines: 1 });
    expect(fallback.matches).toBe(false);
    expect(fallback.firstDiffLine).toBe(1);
    expect(fallback.hunks).toHaveLength(1);
    expect(fallback.hunks[0]?.baselineCount).toBe(600);
    expect(fallback.hunks[0]?.candidateCount).toBe(600);

    const pureInsert = computeLineDiff('a\nb\nc', 'a\nb\nX\nc', { contextLines: 0 });
    expect(pureInsert.hunks[0]).toMatchObject({
      baselineStart: 2,
      baselineCount: 0,
      candidateStart: 3,
      candidateCount: 1,
    });
  });
});
