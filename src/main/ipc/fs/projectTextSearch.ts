import { spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { app } from 'electron';
import { asRelativePath } from '../../../shared/fs/brandedIds';
import { GitIgnoreScope } from '../../../shared/gitIgnoreScope';
import { HIDDEN_ENTRIES, joinRelative, shouldHide } from './fsShared';

const PREVIEW_BUDGET = 240;
const PREVIEW_LEADING_CONTEXT = 80;
const RIPGREP_TIMEOUT_MS = 30_000;

interface ProjectTextSearchLimits {
  maxMatchesPerFile: number;
  maxTotalMatches: number;
  maxFileSize: number;
  maxFilesScanned: number;
}

export interface ProjectTextSearchRequest extends ProjectTextSearchLimits {
  searchRootAbsolutePath: string;
  rootRelativePath: string;
  query: string;
  caseSensitive: boolean;
  includeGitIgnored?: boolean;
  ripgrepTimeoutMs?: number;
  signal?: AbortSignal;
  ripgrepCandidates?: readonly string[];
  shouldExcludeRelativePath?: (relativePath: string) => boolean;
}

export interface ProjectTextSearchResponse {
  results: FsSearchResult[];
  filesCapped: boolean;
  timedOut: boolean;
}

type CollectSearchFilesRequest = Pick<
  ProjectTextSearchRequest,
  | 'searchRootAbsolutePath'
  | 'rootRelativePath'
  | 'maxFilesScanned'
  | 'includeGitIgnored'
  | 'signal'
  | 'shouldExcludeRelativePath'
>;

interface SearchFile {
  absolutePath: string;
  relativePath: string;
}

interface RipgrepText {
  text?: string;
  bytes?: string;
}

interface RipgrepMessage {
  type?: string;
  data?: {
    path?: RipgrepText;
    lines?: RipgrepText;
    line_number?: number;
    submatches?: Array<{
      start?: number;
      end?: number;
    }>;
  };
}

interface RipgrepAttempt extends ProjectTextSearchResponse {
  ok: boolean;
  aborted: boolean;
}

function executableName(): string {
  return process.platform === 'win32' ? 'rg.exe' : 'rg';
}

function platformPackageName(): string | null {
  if (
    !['darwin', 'linux', 'win32'].includes(process.platform) ||
    !['arm', 'arm64', 'ia32', 'ppc64', 'riscv64', 's390x', 'x64'].includes(process.arch)
  ) {
    return null;
  }
  return `ripgrep-${process.platform}-${process.arch}`;
}

/**
 * Resolve only trusted, deterministic locations in packaged builds. Development
 * additionally accepts the installed package binary and PATH so contributor
 * launches can exercise the fast path before a full desktop bundle exists.
 */
function resolveRipgrepCandidates(): string[] {
  const binaryName = executableName();
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;

  if (app.isPackaged === true) {
    return resourcesPath ? [path.join(resourcesPath, 'ripgrep', binaryName)] : [];
  }

  const candidates = [
    path.join(
      process.cwd(),
      '.vite',
      'native',
      'ripgrep',
      `${process.platform}-${process.arch}`,
      binaryName
    ),
  ];
  const packageName = platformPackageName();
  if (packageName) {
    candidates.push(
      path.join(process.cwd(), 'node_modules', '@vscode', packageName, 'bin', binaryName)
    );
  }
  candidates.push(binaryName);
  return candidates;
}

// Translate the fixed exclusions into negative-only ripgrep globs so .gitignore
// evaluation stays intact while hidden directories are pruned during traversal.
function buildRipgrepExclusionGlobs(): string[] {
  const globs: string[] = [];
  for (const entry of HIDDEN_ENTRIES) {
    globs.push('--glob', `!${entry}`, '--glob', `!${entry}/**`);
  }
  globs.push('--glob', '!.*/', '--glob', '!.*/**');
  return globs;
}

function isHiddenSubPath(subRelativePath: string): boolean {
  return subRelativePath.split('/').some(segment => segment.length > 0 && shouldHide(segment));
}

export async function collectSearchFiles({
  searchRootAbsolutePath,
  rootRelativePath,
  maxFilesScanned,
  includeGitIgnored,
  signal,
  shouldExcludeRelativePath,
}: CollectSearchFilesRequest): Promise<{ files: SearchFile[]; filesCapped: boolean }> {
  const files: SearchFile[] = [];
  let filesCapped = false;

  async function walk(
    directoryPath: string,
    subPath: string,
    parentScope: GitIgnoreScope
  ): Promise<void> {
    if (signal?.aborted || filesCapped) return;

    let entries;
    try {
      entries = await readdir(directoryPath, { withFileTypes: true });
    } catch {
      return;
    }

    let scope = parentScope;
    if (!includeGitIgnored && entries.some(entry => entry.name === '.gitignore' && entry.isFile())) {
      try {
        scope = scope.enter(subPath, await readFile(path.join(directoryPath, '.gitignore'), 'utf8'));
      } catch {
        // An unreadable .gitignore hides nothing.
      }
    }

    // Same order as ripgrep's `--sort path`, so a capped search keeps the same files.
    entries.sort((left, right) => (left.name < right.name ? -1 : 1));
    for (const entry of entries) {
      if (signal?.aborted || filesCapped) return;
      if (shouldHide(entry.name)) continue;

      const absolutePath = path.join(directoryPath, entry.name);
      const entrySubPath = joinRelative(subPath, entry.name);
      const relativePath = joinRelative(rootRelativePath, entrySubPath);
      if (shouldExcludeRelativePath?.(relativePath)) continue;
      if (scope.ignores(entrySubPath, entry.isDirectory())) continue;
      if (entry.isDirectory()) {
        await walk(absolutePath, entrySubPath, scope);
        continue;
      }
      if (!entry.isFile()) continue;

      if (files.length >= maxFilesScanned) {
        filesCapped = true;
        return;
      }

      files.push({ absolutePath, relativePath });
    }
  }

  await walk(searchRootAbsolutePath, '', GitIgnoreScope.empty);
  return { files, filesCapped };
}

function buildPreview(
  rawLine: string,
  matchStart: number,
  matchEnd: number
): Omit<FsSearchMatch, 'line' | 'column'> {
  const previewStart = Math.max(0, matchStart - PREVIEW_LEADING_CONTEXT);
  const previewEnd = Math.min(rawLine.length, previewStart + PREVIEW_BUDGET);
  return {
    preview: rawLine.slice(previewStart, previewEnd),
    matchStart: matchStart - previewStart,
    matchEnd: matchEnd - previewStart,
  };
}

function looksBinary(text: string): boolean {
  return text.slice(0, 1024).includes(String.fromCharCode(0));
}

function literalCaseInsensitiveRegex(query: string): RegExp {
  return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
}

async function searchFilesWithJavaScript(
  files: readonly SearchFile[],
  request: ProjectTextSearchRequest
): Promise<FsSearchResult[]> {
  const caseInsensitiveRegex = request.caseSensitive
    ? null
    : literalCaseInsensitiveRegex(request.query);
  const matchesByPath = new Map<string, FsSearchMatch[]>();
  let totalMatches = 0;

  for (const file of files) {
    if (request.signal?.aborted || totalMatches >= request.maxTotalMatches) {
      break;
    }

    let info;
    try {
      info = await stat(file.absolutePath);
    } catch {
      continue;
    }
    if (!info.isFile() || info.size > request.maxFileSize) continue;

    let content: string;
    try {
      content = await readFile(file.absolutePath, 'utf8');
    } catch {
      continue;
    }
    if (looksBinary(content)) continue;

    const matches: FsSearchMatch[] = [];
    const lines = content.split(/\r?\n/);
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      if (
        request.signal?.aborted ||
        matches.length >= request.maxMatchesPerFile ||
        totalMatches + matches.length >= request.maxTotalMatches
      ) {
        break;
      }

      const rawLine = lines[lineIndex]!;
      const caseInsensitiveMatch = caseInsensitiveRegex?.exec(rawLine);
      const column = request.caseSensitive
        ? rawLine.indexOf(request.query)
        : (caseInsensitiveMatch?.index ?? -1);
      if (column === -1) continue;
      const matchLength = request.caseSensitive
        ? request.query.length
        : (caseInsensitiveMatch?.[0].length ?? request.query.length);

      matches.push({
        line: lineIndex + 1,
        column: column + 1,
        ...buildPreview(rawLine, column, column + matchLength),
      });
    }

    if (matches.length > 0) {
      matchesByPath.set(file.relativePath, matches);
      totalMatches += matches.length;
    }
  }

  return request.signal?.aborted ? [] : sortedResults(matchesByPath);
}

function decodeRipgrepText(value: RipgrepText | undefined): string | null {
  if (typeof value?.text === 'string') return value.text;
  if (typeof value?.bytes === 'string') {
    return Buffer.from(value.bytes, 'base64').toString('utf8');
  }
  return null;
}

function stripLineEnding(line: string): string {
  if (line.endsWith('\r\n')) return line.slice(0, -2);
  if (line.endsWith('\n')) return line.slice(0, -1);
  return line;
}

function byteOffsetToStringIndex(text: string, byteOffset: number): number {
  return Buffer.from(text, 'utf8').subarray(0, byteOffset).toString('utf8').length;
}

export function comparePathSegments(left: string, right: string): number {
  const leftSegments = left.split('/');
  const rightSegments = right.split('/');
  const shared = Math.min(leftSegments.length, rightSegments.length);
  for (let index = 0; index < shared; index += 1) {
    const order = leftSegments[index]!.localeCompare(rightSegments[index]!);
    if (order !== 0) return order;
  }
  return leftSegments.length - rightSegments.length;
}

function sortedResults(matchesByPath: ReadonlyMap<string, FsSearchMatch[]>): FsSearchResult[] {
  return Array.from(matchesByPath.entries())
    .sort(([left], [right]) => comparePathSegments(left, right))
    .map(([relativePath, matches]) => ({
      relativePath: asRelativePath(relativePath),
      matches,
    }));
}

async function executableExists(candidate: string): Promise<boolean> {
  if (!candidate.includes(path.sep)) return true;
  try {
    await access(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function searchRootWithRipgrep(
  binaryPath: string,
  request: ProjectTextSearchRequest
): Promise<RipgrepAttempt> {
  if (!(await executableExists(binaryPath))) {
    return { ok: false, aborted: false, timedOut: false, filesCapped: false, results: [] };
  }
  if (request.signal?.aborted) {
    return { ok: false, aborted: true, timedOut: false, filesCapped: false, results: [] };
  }

  const timeoutMs = Math.max(1, request.ripgrepTimeoutMs ?? RIPGREP_TIMEOUT_MS);
  const args = [
    '--no-config',
    '--no-require-git',
    '--no-ignore-parent',
    '--no-ignore-global',
    '--json',
    '--fixed-strings',
    request.caseSensitive ? '--case-sensitive' : '--ignore-case',
    '--hidden',
    // Parallel traversal would make the files kept under the match cap vary per run.
    '--sort',
    'path',
    ...(request.includeGitIgnored === true ? ['--no-ignore'] : []),
    '--max-count',
    String(request.maxMatchesPerFile),
    '--max-filesize',
    String(request.maxFileSize),
    ...buildRipgrepExclusionGlobs(),
    '--',
    request.query,
    '.',
  ];

  return new Promise(resolve => {
    const matchesByPath = new Map<string, FsSearchMatch[]>();
    const stdoutDecoder = new StringDecoder('utf8');
    let totalMatches = 0;
    let settled = false;
    let stdoutBuffer = '';
    let parseFailed = false;
    let completed = false;
    let matchCapped = false;
    let filesCapped = false;
    let timedOut = false;
    let aborted = request.signal?.aborted === true;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const child = spawn(binaryPath, args, {
      cwd: request.searchRootAbsolutePath,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const stopChild = () => {
      if (!child.killed) child.kill();
      if (!killTimer) {
        killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
          }
        }, 500);
        killTimer.unref?.();
      }
    };

    const timeout = setTimeout(() => {
      timedOut = true;
      stopChild();
    }, timeoutMs);

    const stopOnCap = () => {
      clearTimeout(timeout);
      stopChild();
    };

    const finish = (result: RipgrepAttempt) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (killTimer) clearTimeout(killTimer);
      request.signal?.removeEventListener('abort', abortSearch);
      resolve(result);
    };

    const abortSearch = () => {
      aborted = true;
      clearTimeout(timeout);
      stopChild();
    };

    const failParsing = () => {
      parseFailed = true;
      clearTimeout(timeout);
      stopChild();
    };

    const parseLine = (line: string) => {
      if (!line || parseFailed || matchCapped || filesCapped || aborted) return;

      let message: RipgrepMessage;
      try {
        message = JSON.parse(line) as RipgrepMessage;
      } catch {
        failParsing();
        return;
      }

      if (message.type === 'summary') {
        completed = true;
        return;
      }
      if (message.type !== 'match') return;

      const reportedPath = decodeRipgrepText(message.data?.path);
      const reportedLine = decodeRipgrepText(message.data?.lines);
      const lineNumber = message.data?.line_number;
      const submatch = message.data?.submatches?.[0];
      if (
        reportedPath === null ||
        reportedLine === null ||
        typeof lineNumber !== 'number' ||
        typeof submatch?.start !== 'number' ||
        typeof submatch.end !== 'number'
      ) {
        failParsing();
        return;
      }

      const absolutePath = path.resolve(request.searchRootAbsolutePath, reportedPath);
      const rawSubRelative = path.relative(request.searchRootAbsolutePath, absolutePath);
      if (
        !rawSubRelative ||
        rawSubRelative === '..' ||
        rawSubRelative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(rawSubRelative)
      ) {
        return;
      }

      const subRelativePath = rawSubRelative.replace(/\\/g, '/');
      if (isHiddenSubPath(subRelativePath)) return;

      const relativePath = joinRelative(request.rootRelativePath, subRelativePath);
      if (request.shouldExcludeRelativePath?.(relativePath)) return;

      let existingMatches = matchesByPath.get(relativePath);
      if (!existingMatches) {
        if (matchesByPath.size >= request.maxFilesScanned) {
          filesCapped = true;
          stopOnCap();
          return;
        }
        existingMatches = [];
      }

      if (existingMatches.length >= request.maxMatchesPerFile) return;
      if (totalMatches >= request.maxTotalMatches) {
        matchCapped = true;
        stopOnCap();
        return;
      }

      const rawLine = stripLineEnding(reportedLine);
      const matchStart = byteOffsetToStringIndex(rawLine, submatch.start);
      const matchEnd = byteOffsetToStringIndex(rawLine, submatch.end);
      existingMatches.push({
        line: lineNumber,
        column: matchStart + 1,
        ...buildPreview(rawLine, matchStart, matchEnd),
      });
      matchesByPath.set(relativePath, existingMatches);
      totalMatches += 1;

      if (totalMatches >= request.maxTotalMatches) {
        matchCapped = true;
        stopOnCap();
      }
    };

    const consumeLines = (flush: boolean) => {
      let lineBreak = stdoutBuffer.indexOf('\n');
      while (lineBreak >= 0) {
        parseLine(stdoutBuffer.slice(0, lineBreak));
        stdoutBuffer = stdoutBuffer.slice(lineBreak + 1);
        lineBreak = stdoutBuffer.indexOf('\n');
      }
      if (flush) {
        stdoutBuffer += stdoutDecoder.end();
        if (stdoutBuffer.length > 0 && !matchCapped && !filesCapped && !timedOut) {
          parseLine(stdoutBuffer);
        }
        stdoutBuffer = '';
      }
    };

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBuffer += stdoutDecoder.write(chunk);
      consumeLines(false);
    });
    child.stderr.resume();
    child.once('error', () => {
      finish({ ok: false, aborted, timedOut: false, filesCapped: false, results: [] });
    });
    child.once('close', code => {
      consumeLines(true);
      if (aborted) {
        finish({ ok: false, aborted: true, timedOut: false, filesCapped: false, results: [] });
        return;
      }
      if (timedOut && !parseFailed) {
        finish({
          ok: true,
          aborted: false,
          timedOut: true,
          filesCapped,
          results: sortedResults(matchesByPath),
        });
        return;
      }
      // Exit 2 with a summary means some paths were unreadable, not that the search failed.
      const successfulExit = code === 0 || code === 1 || (code === 2 && completed);
      const ok = !parseFailed && (successfulExit || matchCapped || filesCapped);
      finish({
        ok,
        aborted: false,
        timedOut: false,
        filesCapped: ok ? filesCapped : false,
        results: ok ? sortedResults(matchesByPath) : [],
      });
    });

    request.signal?.addEventListener('abort', abortSearch, { once: true });
    if (aborted) abortSearch();
  });
}

/**
 * Search a capability-resolved project subtree. Delegates traversal to ripgrep
 * when available; falls back to JavaScript only if no ripgrep binary can start
 * or complete normally (never after a timeout, which returns partial matches).
 */
export async function searchProjectText(
  request: ProjectTextSearchRequest
): Promise<ProjectTextSearchResponse> {
  if (request.signal?.aborted) {
    return { results: [], filesCapped: false, timedOut: false };
  }

  const candidates = request.ripgrepCandidates ?? resolveRipgrepCandidates();
  for (const candidate of candidates) {
    try {
      const attempt = await searchRootWithRipgrep(candidate, request);
      if (attempt.aborted) {
        return { results: [], filesCapped: false, timedOut: false };
      }
      if (attempt.ok) {
        return {
          results: attempt.results,
          filesCapped: attempt.filesCapped,
          timedOut: attempt.timedOut,
        };
      }
    } catch {
      // Missing or unusable executable: try the next candidate.
    }
  }

  const { files, filesCapped } = await collectSearchFiles(request);
  if (request.signal?.aborted || files.length === 0) {
    return { results: [], filesCapped: false, timedOut: false };
  }

  const results = await searchFilesWithJavaScript(files, request);
  return {
    results,
    filesCapped: request.signal?.aborted ? false : filesCapped,
    timedOut: false,
  };
}
