import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  access,
  chmod,
  constants,
  readFile,
  readdir,
  stat as statAsync,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { validatedHandle } from '../typedHandle';
import { asRelativePath, type RootId } from '../../../shared/fs/brandedIds';
import { withDocumentWriteLock } from '../../../shared/documentWrite';
import {
  createBusyRetryBudget,
  renameWithRetry,
  retryOnBusy,
  type RenameWithRetryOptions,
} from '../../renameWithRetry';
import { fsArgs } from './fsArgs';
import {
  coercePositiveLimit,
  isRecord,
  joinRelative,
  resolveOrThrow,
  shouldHide,
} from './fsShared';
import { searchProjectText } from './projectTextSearch';
import {
  createRegexWorker,
  regexHardTimeoutMs,
  RegexTimeoutError,
  type RegexWholeMatch,
} from './regexWorker';
import { toReplacePreviewMatch } from './replacePreviewRow';
import { compileProjectReplaceRegex } from '../../../shared/projectReplaceRegex';
import { MAX_PROJECT_REPLACE_MATCHES } from '../../../shared/projectReplaceLimits';

/**
 * project-wide text search + literal/regex replace handlers,
 * extracted VERBATIM from `fileSystem.ts`. These three handlers are
 * fully self-contained: they close over no mutable module state, only
 * the pure `fsShared` helpers and capability-resolved paths. The
 * `Fs*` option/result shapes are ambient globals from `src/types.d.ts`.
 */
export function registerSearchReplaceHandlers(testOptions?: {
  renameOptions?: Pick<RenameWithRetryOptions<never>, 'renameFn' | 'sleepFn' | 'delaysMs'>;
  writeFileFn?: typeof writeFile;
  readFileFn?: (file: string) => Promise<string>;
}): void {
  const activeSearches = new Map<number, AbortController>();
  const readUtf8 = testOptions?.readFileFn ?? ((file: string) => readFile(file, 'utf8'));
  const writeFileImpl = testOptions?.writeFileFn ?? writeFile;

  function buildSearchRegex(query: string, options: Record<string, unknown>): RegExp | null {
    const caseSensitive = options.caseSensitive === true;
    try {
      return options.regex === true
        ? compileProjectReplaceRegex(query, caseSensitive)
        : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? 'g' : 'gi');
    } catch {
      return null;
    }
  }

  async function walkProject(
    rootAbsolutePath: string,
    rootRelativePath: string,
    onFile: (absolutePath: string, relativePath: string) => Promise<boolean | void>,
    maxFilesScanned: number
  ): Promise<void> {
    let filesScanned = 0;
    async function walk(dirPath: string, currentRelative: string): Promise<boolean> {
      if (filesScanned >= maxFilesScanned) return false;
      let entries;
      try {
        entries = await readdir(dirPath, { withFileTypes: true });
      } catch {
        return true;
      }
      for (const entry of entries) {
        if (filesScanned >= maxFilesScanned) return false;
        if (shouldHide(entry.name)) continue;
        const entryPath = path.join(dirPath, entry.name);
        const entryRelative = joinRelative(currentRelative, entry.name);
        if (entry.isDirectory()) {
          const cont = await walk(entryPath, entryRelative);
          if (!cont) return false;
          continue;
        }
        if (!entry.isFile()) continue;
        filesScanned += 1;
        const cont = await onFile(entryPath, entryRelative);
        if (cont === false) return false;
      }
      return true;
    }
    await walk(rootAbsolutePath, rootRelativePath);
  }

  validatedHandle(
    'fs:searchInFiles',
    fsArgs.search,
    async (
      event,
      rootId: RootId,
      relativePath: string,
      query: string,
      options: FsSearchOptions = {}
    ): Promise<FsSearchResponse> => {
      // Claim the slot before awaiting, so a slow older request cannot cancel a newer one.
      const senderId = event.sender.id;
      const controller = new AbortController();
      activeSearches.get(senderId)?.abort();
      activeSearches.set(senderId, controller);

      try {
        const { absolutePath } = await resolveOrThrow(rootId, relativePath, 'read');

        if (typeof query !== 'string') return { results: [] };
        const safeOptions = isRecord(options) ? options : {};
        const searchText = query;
        if (searchText.length === 0) return { results: [] };

        const caseSensitive = safeOptions.caseSensitive === true;
        const includeGitIgnored = safeOptions.includeGitIgnored === true;
        const maxMatchesPerFile = coercePositiveLimit(safeOptions.maxMatchesPerFile, 20, 200);
        const maxTotalMatches = coercePositiveLimit(safeOptions.maxTotalMatches, 500, 5_000);
        const maxFileSize = coercePositiveLimit(safeOptions.maxFileSize, 1_000_000, 1_000_000);
        const maxFilesScanned = coercePositiveLimit(safeOptions.maxFilesScanned, 5_000, 20_000);

        return await searchProjectText({
          searchRootAbsolutePath: absolutePath,
          rootRelativePath: relativePath,
          query: searchText,
          caseSensitive,
          includeGitIgnored,
          maxMatchesPerFile,
          maxTotalMatches,
          maxFileSize,
          maxFilesScanned,
          signal: controller.signal,
        });
      } finally {
        if (activeSearches.get(senderId) === controller) {
          activeSearches.delete(senderId);
        }
      }
    }
  );

  validatedHandle(
    'fs:replaceInFiles',
    (args) => fsArgs.replace('fs:replaceInFiles', args),
    async (
      _event,
      rootId: RootId,
      relativePath: string,
      query: string,
      replacement: string,
      options: FsReplaceOptions = {}
    ): Promise<FsReplaceResult[]> => {
      const { absolutePath } = await resolveOrThrow(rootId, relativePath, 'read');
      if (typeof query !== 'string' || typeof replacement !== 'string') {
        return [];
      }
      if (!query || query.length === 0) return [];

      const safeOptions = isRecord(options) ? options : {};
      const regexMode = safeOptions.regex === true;
      const re = buildSearchRegex(query, safeOptions);
      if (!re) return [];

      const maxMatchesPerFile = coercePositiveLimit(safeOptions.maxMatchesPerFile, 20, 200);
      const maxTotalMatches = coercePositiveLimit(safeOptions.maxTotalMatches, 500, 5_000);
      const maxFileSize = coercePositiveLimit(safeOptions.maxFileSize, 1_000_000, 1_000_000);
      const maxFilesScanned = coercePositiveLimit(safeOptions.maxFilesScanned, 5_000, 20_000);
      const perLineTimeoutMs = coercePositiveLimit(safeOptions.perLineTimeoutMs, 50, 250);

      const results: FsReplaceResult[] = [];
      let totalMatches = 0;

      const NUL = String.fromCharCode(0);
      function looksBinary(text: string): boolean {
        const probe = text.slice(0, 1024);
        return probe.includes(NUL);
      }

      // Escaped literals cannot backtrack catastrophically; user patterns can.
      const regexWorker = regexMode ? createRegexWorker() : null;
      // Each hard timeout costs up to 2 s, so a pattern that keeps stalling ends the scan.
      const MAX_REGEX_TIMEOUTS = 3;
      let regexTimeouts = 0;
      await walkProject(
        absolutePath,
        relativePath,
        async (filePath, fileRelativePath) => {
          if (totalMatches >= maxTotalMatches) return false;
          let info;
          try {
            info = await statAsync(filePath);
          } catch {
            return true;
          }
          if (!info.isFile() || info.size > maxFileSize) return true;
          let content: string;
          try {
            content = await readFile(filePath, 'utf8');
          } catch {
            return true;
          }
          if (looksBinary(content)) return true;

          const fileMatches: FsReplaceMatch[] = [];
          const lines = content.split(/\r?\n/);
          const MAX_MATCHES_PER_LINE = 50;
          const maxMatches = Math.min(maxMatchesPerFile, maxTotalMatches - totalMatches);
          let rawMatches: RegexWholeMatch[];
          let fileTotalMatches = 0;
          let fileTruncated: boolean;
          let fileTooManyMatches = false;
          let fileTimedOut = false;

          if (regexWorker) {
            const hardBudgetMs = regexHardTimeoutMs(content.length, perLineTimeoutMs);
            // Leave headroom so cooperative timedOut fires before hard termination.
            const cooperativeBudgetMs = Math.max(50, Math.floor(hardBudgetMs * 0.75));
            try {
              const outcome = await regexWorker.preview(
                {
                  source: re.source,
                  flags: re.flags,
                  replacement,
                  content,
                  maxMatches,
                  maxMatchesPerLine: MAX_MATCHES_PER_LINE,
                  budgetMs: cooperativeBudgetMs,
                  maxCount: MAX_PROJECT_REPLACE_MATCHES,
                },
                hardBudgetMs
              );
              rawMatches = outcome.matches;
              fileTotalMatches = outcome.totalMatches;
              fileTruncated = outcome.truncated;
              fileTooManyMatches = outcome.tooManyMatches;
              fileTimedOut = outcome.timedOut;
            } catch (error) {
              if (!(error instanceof RegexTimeoutError)) throw error;
              results.push({
                relativePath: asRelativePath(fileRelativePath),
                matches: [],
                regexTimedOut: true,
              });
              regexTimeouts += 1;
              return regexTimeouts < MAX_REGEX_TIMEOUTS;
            }
          } else {
            rawMatches = [];
            const fileDeadline = Date.now() + perLineTimeoutMs * lines.length;
            let runningOffset = 0;
            for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
              if (Date.now() > fileDeadline) {
                fileTimedOut = true;
                break;
              }
              const rawLine = lines[lineIndex]!;
              let lineMatches = 0;
              for (const m of rawLine.matchAll(re)) {
                fileTotalMatches += 1;
                if (fileTotalMatches > MAX_PROJECT_REPLACE_MATCHES) {
                  fileTooManyMatches = true;
                  break;
                }
                if (rawMatches.length < maxMatches && lineMatches < MAX_MATCHES_PER_LINE) {
                  rawMatches.push({
                    lineIndex,
                    index: m.index,
                    offset: runningOffset + m.index,
                    text: m[0],
                    replacement,
                  });
                  lineMatches += 1;
                }
              }
              if (fileTooManyMatches) break;
              runningOffset += rawLine.length + 1;
            }
            fileTruncated = fileTotalMatches > rawMatches.length;
          }

          for (const m of rawMatches) {
            fileMatches.push(toReplacePreviewMatch(m, lines, content));
          }

          if (fileMatches.length > 0) {
            const contentHash = createHash('sha256').update(content).digest('hex');
            results.push({
              relativePath: asRelativePath(fileRelativePath),
              matches: fileMatches,
              contentHash,
              totalMatches: fileTotalMatches,
              ...(fileTruncated ? { truncated: true } : {}),
              ...(fileTooManyMatches ? { tooManyMatches: true } : {}),
              ...(fileTimedOut ? { regexTimedOut: true } : {}),
            });
            totalMatches += fileMatches.length;
          } else if (fileTimedOut) {
            results.push({
              relativePath: asRelativePath(fileRelativePath),
              matches: [],
              regexTimedOut: true,
            });
          }
          return totalMatches < maxTotalMatches;
        },
        maxFilesScanned
      ).finally(() => regexWorker?.dispose());

      return results;
    }
  );

  validatedHandle(
    'fs:applyReplaceInFile',
    (args) => fsArgs.replace('fs:applyReplaceInFile', args),
    async (
      _event,
      rootId: RootId,
      relativePath: string,
      query: string,
      replacement: string,
      options: FsReplaceOptions = {}
    ): Promise<FsApplyReplaceResult> => {
      const { absolutePath } = await resolveOrThrow(rootId, relativePath, 'write');
      if (typeof query !== 'string' || typeof replacement !== 'string') {
        return { ok: false, replaced: 0, reason: 'unsupported' };
      }
      if (!query || query.length === 0) {
        return { ok: false, replaced: 0, reason: 'no-matches' };
      }
      const safeOptions = isRecord(options) ? options : {};
      const regexMode = safeOptions.regex === true;
      const re = buildSearchRegex(query, safeOptions);
      if (!re) return { ok: false, replaced: 0, reason: 'invalid-regex' };

      const maxFileSize = coercePositiveLimit(safeOptions.maxFileSize, 1_000_000, 1_000_000);
      const NUL = String.fromCharCode(0);

      let info;
      try {
        info = await statAsync(absolutePath);
      } catch {
        return { ok: false, replaced: 0, reason: 'read-error' };
      }
      if (!info.isFile()) {
        return { ok: false, replaced: 0, reason: 'read-error' };
      }
      if (info.size > maxFileSize) {
        return { ok: false, replaced: 0, reason: 'too-large' };
      }

      const budget = createBusyRetryBudget(
        testOptions?.renameOptions?.delaysMs,
        testOptions?.renameOptions?.sleepFn
      );
      const revalidateTarget = async (): Promise<void> => {
        const { absolutePath: resolved } = await resolveOrThrow(rootId, relativePath, 'write');
        if (resolved !== absolutePath) throw new Error('Replace destination changed.');
      };

      let initialReadFailed = false;
      const initialRead = await retryOnBusy(budget, async (attempt) => {
        if (attempt > 0) await revalidateTarget();
        try {
          return await readUtf8(absolutePath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'EBUSY') throw error;
          initialReadFailed = true;
          return '';
        }
      });
      if (!initialRead.ok) return { ok: false, replaced: 0, reason: 'file-locked' };
      if (initialReadFailed) return { ok: false, replaced: 0, reason: 'read-error' };
      const content = initialRead.value;
      if (content.slice(0, 1024).includes(NUL)) {
        return { ok: false, replaced: 0, reason: 'binary' };
      }
      const contentHash = createHash('sha256').update(content).digest('hex');
      if (
        typeof safeOptions.expectedHash === 'string' &&
        contentHash !== safeOptions.expectedHash
      ) {
        return { ok: false, replaced: 0, reason: 'file-changed' };
      }
      const baselineHash =
        typeof safeOptions.expectedHash === 'string' ? safeOptions.expectedHash : contentHash;

      let replaced = 0;
      let next: string;
      if (regexMode) {
        const perLineTimeoutMs = coercePositiveLimit(safeOptions.perLineTimeoutMs, 50, 250);
        const regexWorker = createRegexWorker();
        try {
          const outcome = await regexWorker.apply(
            {
              source: re.source,
              flags: re.flags,
              replacement,
              content,
              maxCount: MAX_PROJECT_REPLACE_MATCHES,
            },
            regexHardTimeoutMs(content.length, perLineTimeoutMs)
          );
          if (outcome.tooManyMatches) {
            return { ok: false, replaced: 0, reason: 'too-many-matches' };
          }
          if (outcome.limitExceeded) {
            return { ok: false, replaced: 0, reason: 'too-large' };
          }
          replaced = outcome.replaced;
          next = outcome.next;
        } catch (error) {
          if (error instanceof RegexTimeoutError) {
            return { ok: false, replaced: 0, reason: 'regex-timeout' };
          }
          throw error;
        } finally {
          regexWorker.dispose();
        }
      } else {
        // Match line-by-line like preview so a literal containing a newline cannot diverge.
        const parts = content.split(/(\r?\n)/);
        for (let index = 0; index < parts.length; index += 2) {
          let lineCount = 0;
          for (const _ of parts[index]!.matchAll(re)) {
            lineCount += 1;
            if (replaced + lineCount > MAX_PROJECT_REPLACE_MATCHES) {
              return { ok: false, replaced: 0, reason: 'too-many-matches' };
            }
            void _;
          }
          if (lineCount === 0) continue;
          replaced += lineCount;
          // A function replacer keeps `$` sequences literal.
          parts[index] = parts[index]!.replace(new RegExp(re.source, re.flags), () => replacement);
        }
        next = replaced === 0 ? content : parts.join('');
      }
      if (replaced === 0) {
        return { ok: false, replaced: 0, reason: 'no-matches' };
      }

      // Atomic write: stage to sibling tmpfile and commit via shared retryable rename.
      const tmpPath = path.join(
        path.dirname(absolutePath),
        `.${path.basename(absolutePath)}.tmp-${randomUUID().slice(0, 8)}`
      );
      const mode = info.mode & 0o777;
      const checkWritable = async (): Promise<'file-changed' | 'write-error' | null> => {
        try {
          await access(absolutePath, constants.W_OK);
          return null;
        } catch (error) {
          return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
            ? 'file-changed'
            : 'write-error';
        }
      };
      const verifyTargetBeforeCommit = async (): Promise<
        | { ok: true }
        | { ok: false; abort: 'file-changed' | 'write-error' }
        | { ok: false; retry: NodeJS.ErrnoException & { code: 'EBUSY' } }
      > => {
        await revalidateTarget();
        let latest: string;
        try {
          latest = await readUtf8(absolutePath);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code;
          if (code === 'ENOENT') return { ok: false, abort: 'file-changed' };
          if (code === 'EBUSY') {
            return { ok: false, retry: error as NodeJS.ErrnoException & { code: 'EBUSY' } };
          }
          return { ok: false, abort: 'write-error' };
        }
        if (createHash('sha256').update(latest).digest('hex') !== baselineHash) {
          return { ok: false, abort: 'file-changed' };
        }
        const writableErr = await checkWritable();
        return writableErr ? { ok: false, abort: writableErr } : { ok: true };
      };
      return withDocumentWriteLock(absolutePath, async (): Promise<FsApplyReplaceResult> => {
        const preStage = await retryOnBusy(budget, async () => {
          const check = await verifyTargetBeforeCommit();
          if (!check.ok && 'retry' in check) throw check.retry;
          return check;
        });
        if (!preStage.ok) return { ok: false, replaced: 0, reason: 'file-locked' };
        if (!preStage.value.ok && 'abort' in preStage.value) {
          return { ok: false, replaced: 0, reason: preStage.value.abort };
        }
        try {
          try {
            // The rename swaps in the temp file's inode; chmod undoes the umask.
            await writeFileImpl(tmpPath, next, { encoding: 'utf8', flag: 'wx', mode });
            await chmod(tmpPath, mode).catch(() => {});
          } catch {
            return { ok: false, replaced: 0, reason: 'write-error' };
          }

          const result = await renameWithRetry<'file-changed' | 'write-error'>(
            tmpPath,
            absolutePath,
            {
              ...testOptions?.renameOptions,
              delaysMs: budget.delaysMs.slice(budget.consumed),
              beforeAttempt: async () => {
                const check = await verifyTargetBeforeCommit();
                if (check.ok) return;
                return 'retry' in check ? { retry: check.retry } : { abort: check.abort };
              },
            }
          );

          if (!result.ok) {
            if (result.aborted) return { ok: false, replaced: 0, reason: result.value };
            if (result.locked) {
              if (result.code === 'EPERM' || result.code === 'EACCES') {
                const writableErr = await checkWritable();
                if (writableErr) return { ok: false, replaced: 0, reason: writableErr };
              }
              return { ok: false, replaced: 0, reason: 'file-locked' };
            }
            return { ok: false, replaced: 0, reason: 'write-error' };
          }
          return { ok: true, replaced };
        } finally {
          await unlink(tmpPath).catch(() => {});
        }
      });
    }
  );
}
