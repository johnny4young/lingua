// SPDX-License-Identifier: MIT
/** Pure bounded unified line diff for Run Capsule stream comparisons. */

export interface LineDiffHunk {
  readonly baselineStart: number;
  readonly baselineCount: number;
  readonly candidateStart: number;
  readonly candidateCount: number;
  readonly lines: readonly string[];
}

export interface StreamLineDiff {
  readonly matches: boolean;
  readonly firstDiffLine: number | null;
  readonly baselineLines: number;
  readonly candidateLines: number;
  readonly hunks: readonly LineDiffHunk[];
}

interface DiffOp {
  readonly kind: 'equal' | 'delete' | 'insert';
  readonly line: string;
  readonly baseIndex: number;
  readonly candIndex: number;
}

const DEFAULT_CONTEXT_LINES = 2;
const MAX_LCS_CELLS = 250_000;

/**
 * Split text into exact line tokens preserving trailing `\r` and distinguishing
 * a missing trailing newline from an empty final line.
 */
function splitExactLines(text: string): string[] {
  if (text.length === 0) return [];
  return text.split('\n');
}

function buildLcsOps(
  base: readonly string[],
  cand: readonly string[],
  baseOffset: number,
  candOffset: number
): DiffOp[] {
  const n = base.length;
  const m = cand.length;
  const width = m + 1;
  const dp = new Int32Array((n + 1) * width);

  for (let i = n - 1; i >= 0; i -= 1) {
    const row = i * width;
    const nextRow = (i + 1) * width;
    const a = base[i]!;
    for (let j = m - 1; j >= 0; j -= 1) {
      if (a === cand[j]!) {
        dp[row + j] = dp[nextRow + j + 1]! + 1;
      } else {
        const down = dp[nextRow + j]!;
        const right = dp[row + j + 1]!;
        dp[row + j] = down >= right ? down : right;
      }
    }
  }

  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (base[i]! === cand[j]!) {
      ops.push({ kind: 'equal', line: base[i]!, baseIndex: baseOffset + i, candIndex: candOffset + j });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * width + j]! >= dp[i * width + (j + 1)]!) {
      ops.push({ kind: 'delete', line: base[i]!, baseIndex: baseOffset + i, candIndex: candOffset + j });
      i += 1;
    } else {
      ops.push({ kind: 'insert', line: cand[j]!, baseIndex: baseOffset + i, candIndex: candOffset + j });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ kind: 'delete', line: base[i]!, baseIndex: baseOffset + i, candIndex: candOffset + j });
    i += 1;
  }
  while (j < m) {
    ops.push({ kind: 'insert', line: cand[j]!, baseIndex: baseOffset + i, candIndex: candOffset + j });
    j += 1;
  }
  return ops;
}

function coalesceHunks(
  baseLines: readonly string[],
  candLines: readonly string[],
  prefixLen: number,
  middleOps: readonly DiffOp[],
  contextLines: number
): LineDiffHunk[] {
  const changeIndices: number[] = [];
  for (let i = 0; i < middleOps.length; i += 1) {
    if (middleOps[i]!.kind !== 'equal') changeIndices.push(i);
  }
  if (changeIndices.length === 0) return [];

  const groups: Array<{ start: number; end: number }> = [];
  let groupStart = changeIndices[0]!;
  let groupEnd = changeIndices[0]!;
  for (let i = 1; i < changeIndices.length; i += 1) {
    const idx = changeIndices[i]!;
    if (idx - groupEnd - 1 <= contextLines * 2) {
      groupEnd = idx;
    } else {
      groups.push({ start: groupStart, end: groupEnd });
      groupStart = idx;
      groupEnd = idx;
    }
  }
  groups.push({ start: groupStart, end: groupEnd });

  const totalOps = middleOps.length;
  return groups.map(({ start, end }) => {
    const opStart = Math.max(0, start - contextLines);
    const opEnd = Math.min(totalOps - 1, end + contextLines);
    const leadingContext = Math.max(0, contextLines - (start - opStart));
    const trailingContext = Math.max(0, contextLines - (opEnd - end));

    const firstOp = middleOps[opStart]!;
    const lastOp = middleOps[opEnd]!;

    const lines: string[] = [];
    const preBaseStart = Math.max(0, firstOp.baseIndex - leadingContext);
    const preCandStart = Math.max(0, firstOp.candIndex - leadingContext);
    const actualLead = Math.min(firstOp.baseIndex - preBaseStart, firstOp.candIndex - preCandStart, prefixLen);
    for (let k = actualLead; k > 0; k -= 1) {
      lines.push(`  ${baseLines[firstOp.baseIndex - k]!}`);
    }

    let baseCount = actualLead;
    let candCount = actualLead;
    for (let idx = opStart; idx <= opEnd; idx += 1) {
      const op = middleOps[idx]!;
      if (op.kind === 'equal') {
        lines.push(`  ${op.line}`);
        baseCount += 1;
        candCount += 1;
      } else if (op.kind === 'delete') {
        lines.push(`- ${op.line}`);
        baseCount += 1;
      } else {
        lines.push(`+ ${op.line}`);
        candCount += 1;
      }
    }

    const postBaseStart = lastOp.baseIndex + (lastOp.kind === 'insert' ? 0 : 1);
    const postCandStart = lastOp.candIndex + (lastOp.kind === 'delete' ? 0 : 1);
    const maxTrail = Math.min(
      trailingContext,
      Math.max(0, baseLines.length - postBaseStart),
      Math.max(0, candLines.length - postCandStart)
    );
    for (let k = 0; k < maxTrail; k += 1) {
      lines.push(`  ${baseLines[postBaseStart + k]!}`);
      baseCount += 1;
      candCount += 1;
    }

    const baselineStart = baseCount === 0 ? firstOp.baseIndex : firstOp.baseIndex - actualLead + 1;
    const candidateStart = candCount === 0 ? firstOp.candIndex : firstOp.candIndex - actualLead + 1;
    return { baselineStart, baselineCount: baseCount, candidateStart, candidateCount: candCount, lines };
  });
}

/**
 * Compute unified line diff hunks between `baseline` and `candidate`. Trims shared
 * prefix/suffix in O(N) and falls back to a single replacement hunk if the middle
 * window exceeds the LCS cell cap.
 */
export function computeLineDiff(
  baseline: string,
  candidate: string,
  options: { contextLines?: number } = {}
): StreamLineDiff {
  const baseLines = splitExactLines(baseline);
  const candLines = splitExactLines(candidate);
  if (baseline === candidate) {
    return {
      matches: true,
      firstDiffLine: null,
      baselineLines: baseLines.length,
      candidateLines: candLines.length,
      hunks: [],
    };
  }

  const contextLines = Math.max(0, Math.floor(options.contextLines ?? DEFAULT_CONTEXT_LINES));
  let prefix = 0;
  const minLen = Math.min(baseLines.length, candLines.length);
  while (prefix < minLen && baseLines[prefix]! === candLines[prefix]!) prefix += 1;

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    baseLines[baseLines.length - 1 - suffix]! === candLines[candLines.length - 1 - suffix]!
  ) {
    suffix += 1;
  }

  const midBase = baseLines.slice(prefix, baseLines.length - suffix);
  const midCand = candLines.slice(prefix, candLines.length - suffix);
  const firstDiffLine = prefix + 1;

  const middleOps: DiffOp[] =
    midBase.length > 0 && midCand.length > 0 && (midBase.length + 1) * (midCand.length + 1) <= MAX_LCS_CELLS
      ? buildLcsOps(midBase, midCand, prefix, prefix)
      : [
          ...midBase.map((line, i) => ({ kind: 'delete' as const, line, baseIndex: prefix + i, candIndex: prefix })),
          ...midCand.map((line, j) => ({ kind: 'insert' as const, line, baseIndex: prefix + midBase.length, candIndex: prefix + j })),
        ];

  return {
    matches: false,
    firstDiffLine,
    baselineLines: baseLines.length,
    candidateLines: candLines.length,
    hunks: coalesceHunks(baseLines, candLines, prefix, middleOps, contextLines),
  };
}
