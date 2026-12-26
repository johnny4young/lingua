import { readFile, unlink } from 'node:fs/promises';
import { asRelativePath } from '../../../shared/fs/brandedIds';
import { decodeUtf8Bytes } from '../../../shared/utf8';
import { type createRegexWorker, regexHardTimeoutMs, RegexTimeoutError } from './regexWorker';

/** Raw-byte binary probe matching the first 1024 bytes for NUL. */
export function isBinaryBytes(rawBytes: Uint8Array): boolean {
  return rawBytes.subarray(0, 1024).includes(0);
}

/** Stop on the first literal match so non-UTF-8 files are flagged without scanning further. */
function hasLiteralMatchInLines(
  lines: readonly string[],
  re: RegExp,
  deadline: number
): { matched: boolean; timedOut: boolean } {
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    if (Date.now() > deadline) {
      return { matched: false, timedOut: true };
    }
    const rawLine = lines[lineIndex]!;
    for (const _ of rawLine.matchAll(re)) {
      void _;
      return { matched: true, timedOut: false };
    }
  }
  return { matched: false, timedOut: false };
}

/**
 * Probe a non-UTF-8 file for at least one match without collecting replacement
 * previews, returning either a `nonUtf8` row, a `regexTimedOut` row, or `null`.
 */
export async function probeLossyPreviewRow(params: {
  fileRelativePath: string;
  content: string;
  lines: readonly string[];
  re: RegExp;
  replacement: string;
  perLineTimeoutMs: number;
  regexWorker: ReturnType<typeof createRegexWorker> | null;
}): Promise<{ row: FsReplaceResult | null; hardTimedOut: boolean }> {
  const { fileRelativePath, content, lines, re, replacement, perLineTimeoutMs, regexWorker } =
    params;
  let matched: boolean;
  let fileTimedOut: boolean;
  if (regexWorker) {
    const hardBudgetMs = regexHardTimeoutMs(content.length, perLineTimeoutMs);
    const cooperativeBudgetMs = Math.max(50, Math.floor(hardBudgetMs * 0.75));
    try {
      const outcome = await regexWorker.preview(
        {
          source: re.source,
          flags: re.flags,
          replacement,
          content,
          maxMatches: 1,
          maxMatchesPerLine: 1,
          budgetMs: cooperativeBudgetMs,
          maxCount: 0,
        },
        hardBudgetMs
      );
      matched = outcome.totalMatches > 0 || outcome.tooManyMatches;
      fileTimedOut = outcome.timedOut;
    } catch (error) {
      if (!(error instanceof RegexTimeoutError)) throw error;
      return {
        row: { relativePath: asRelativePath(fileRelativePath), matches: [], regexTimedOut: true },
        hardTimedOut: true,
      };
    }
  } else {
    const probe = hasLiteralMatchInLines(lines, re, Date.now() + perLineTimeoutMs * lines.length);
    matched = probe.matched;
    fileTimedOut = probe.timedOut;
  }
  if (matched) {
    return {
      row: { relativePath: asRelativePath(fileRelativePath), matches: [], nonUtf8: true },
      hardTimedOut: false,
    };
  }
  if (fileTimedOut) {
    return {
      row: { relativePath: asRelativePath(fileRelativePath), matches: [], regexTimedOut: true },
      hardTimedOut: false,
    };
  }
  return { row: null, hardTimedOut: false };
}

/**
 * Re-verify the exact raw target bytes immediately before renaming `tmpPath`
 * into place, unlinking `tmpPath` on any concurrent modification or deletion.
 */
export async function verifyBytesUnchangedBeforeRename(
  absolutePath: string,
  expectedBytes: Buffer,
  tmpPath: string
): Promise<FsApplyReplaceReason | null> {
  try {
    const latestBytes = await readFile(absolutePath);
    if (!latestBytes.equals(expectedBytes)) {
      await unlink(tmpPath).catch(() => {});
      if (isBinaryBytes(latestBytes)) return 'binary';
      if (decodeUtf8Bytes(latestBytes).lossyCount > 0) return 'non-utf8';
      return 'file-changed';
    }
    return null;
  } catch {
    await unlink(tmpPath).catch(() => {});
    return 'file-changed';
  }
}
