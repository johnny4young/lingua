/**
 * Runs user-supplied regular expressions in a worker thread so a
 * catastrophic-backtracking pattern cannot freeze the main process. A
 * hard deadline terminates the worker; V8 interrupts a running regex.
 */

import { Worker } from 'node:worker_threads';

// Plain source string: a bundled function's `toString()` can reference
// helpers the bundler injected outside it.
const WORKER_SOURCE = `
const { parentPort } = require('node:worker_threads');

// ECMA-262 GetSubstitution against the text the match ran on, so lookarounds,
// captures, named groups and multiline spans match String.prototype.replace.
// Returns null when the expansion exceeds maxChars with truncate=false.
function expandReplacement(template, match, offset, content, maxChars, truncate) {
  const matched = match[0];
  const captures = match.length - 1;
  const groups = match.groups;
  let out = '';
  let i = 0;
  function push(part) {
    if (maxChars !== undefined && out.length + part.length > maxChars) {
      if (truncate) {
        out += part.slice(0, Math.max(0, maxChars - out.length));
        return false;
      }
      return null;
    }
    out += part;
    return true;
  }
  while (i < template.length) {
    const ch = template[i];
    if (ch !== '$' || i + 1 >= template.length) {
      const ok = push(ch);
      if (ok === null) return null;
      if (!ok) return out;
      i += 1;
      continue;
    }
    const next = template[i + 1];
    let part = '';
    let step = 2;
    if (next === '$') {
      part = '$';
    } else if (next === '&') {
      part = matched;
    } else if (next === '\`') {
      part = content.slice(0, offset);
    } else if (next === "'") {
      part = content.slice(offset + matched.length);
    } else if (next === '<' && groups) {
      const close = template.indexOf('>', i + 2);
      if (close === -1) {
        part = '$<';
      } else {
        const name = template.slice(i + 2, close);
        part = groups[name] === undefined ? '' : groups[name];
        step = close + 1 - i;
      }
    } else if (next >= '0' && next <= '9') {
      let consumed = 0;
      let groupIndex = 0;
      if (i + 2 < template.length && template[i + 2] >= '0' && template[i + 2] <= '9') {
        const two = Number(template.slice(i + 1, i + 3));
        if (two >= 1 && two <= captures) {
          groupIndex = two;
          consumed = 3;
        }
      }
      if (consumed === 0) {
        const one = Number(next);
        if (one >= 1 && one <= captures) {
          groupIndex = one;
          consumed = 2;
        }
      }
      if (consumed > 0) {
        part = match[groupIndex] === undefined ? '' : match[groupIndex];
        step = consumed;
      } else {
        part = '$' + next;
      }
    } else {
      part = '$' + next;
    }
    const ok = push(part);
    if (ok === null) return null;
    if (!ok) return out;
    i += step;
  }
  return out;
}

// Only a pattern that names a line break may cross one; otherwise \\s+$ would eat
// blank lines. \\n alone means "line break", so it runs over LF text and maps back.
function matchScope(source) {
  let scope = 'line';
  for (const [, escaped] of source.matchAll(/\\\\([\\s\\S])/g)) {
    if (escaped === 'r') return 'raw';
    if (escaped === 'n') scope = 'lf';
  }
  return scope;
}

function* matchLines(content, re) {
  let lineStart = 0;
  while (true) {
    const lf = content.indexOf('\\n', lineStart);
    let lineEnd = lf === -1 ? content.length : lf;
    if (lf > lineStart && content.charCodeAt(lf - 1) === 13) lineEnd = lf - 1;
    const subject = content.slice(lineStart, lineEnd);
    for (const match of subject.matchAll(re)) {
      const start = lineStart + match.index;
      yield { match, subject, start, end: start + match[0].length };
    }
    if (lf === -1) return;
    lineStart = lf + 1;
  }
}

function* matchLfText(content, re) {
  const crlfOffsets = [];
  const subject = content.replace(/\\r\\n/g, (_, offset) => {
    crlfOffsets.push(offset - crlfOffsets.length);
    return '\\n';
  });
  let removed = 0;
  const toOriginal = (offset) => {
    while (removed < crlfOffsets.length && crlfOffsets[removed] < offset) removed += 1;
    return offset + removed;
  };
  for (const match of subject.matchAll(re)) {
    const start = toOriginal(match.index);
    yield { match, subject, start, end: toOriginal(match.index + match[0].length) };
  }
}

// A match may not start inside a CRLF pair unless the previous one took its \\r.
function* matchRaw(content, re) {
  let previousEnd = -1;
  for (const match of content.matchAll(re)) {
    const start = match.index;
    const end = start + match[0].length;
    const insideCrlf =
      start > 0 && content.charCodeAt(start - 1) === 13 && content.charCodeAt(start) === 10;
    if (insideCrlf && (end === start || previousEnd !== start)) continue;
    previousEnd = end;
    yield { match, subject: content, start, end };
  }
}

function findMatches(request) {
  const re = new RegExp(request.source, request.flags);
  const scope = matchScope(request.source);
  if (scope === 'line') return matchLines(request.content, re);
  return scope === 'lf' ? matchLfText(request.content, re) : matchRaw(request.content, re);
}

// Captures taken from LF text get the matched text's own line endings back.
function expandMatch(request, found, maxChars, truncate) {
  const expanded = expandReplacement(
    request.replacement, found.match, found.match.index, found.subject, maxChars, truncate
  );
  if (expanded === null || found.subject === request.content) return expanded;
  return request.content.slice(found.start, found.end).includes('\\r\\n')
    ? expanded.replace(/\\r?\\n/g, '\\r\\n')
    : expanded;
}

const MAX_PREVIEW_REPLACEMENT_CHARS = 1024;
const MAX_APPLY_OUTPUT_CHARS = 20 * 1024 * 1024;

function buildLineStarts(content) {
  const starts = [0];
  for (let i = 0; i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function findLineIndex(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(0, hi);
}

function preview(request) {
  const content = request.content;
  const deadline = Date.now() + request.budgetMs;
  const lineStarts = buildLineStarts(content);
  const maxCount = typeof request.maxCount === 'number' ? request.maxCount : 100000;
  const matches = [];
  const perLineCounts = new Map();
  let totalMatches = 0;
  let tooManyMatches = false;
  let timedOut = false;

  for (const found of findMatches(request)) {
    if (Date.now() > deadline) {
      timedOut = true;
      break;
    }
    const offset = found.start;
    totalMatches += 1;
    if (totalMatches > maxCount) {
      tooManyMatches = true;
      break;
    }
    if (matches.length >= request.maxMatches) continue;
    const lineIndex = findLineIndex(lineStarts, offset);
    const lineCount = perLineCounts.get(lineIndex) || 0;
    if (lineCount >= request.maxMatchesPerLine) continue;
    perLineCounts.set(lineIndex, lineCount + 1);
    matches.push({
      lineIndex,
      index: offset - lineStarts[lineIndex],
      offset,
      text: content.slice(offset, found.end),
      replacement: expandMatch(request, found, MAX_PREVIEW_REPLACEMENT_CHARS, true),
    });
  }
  return {
    matches,
    totalMatches,
    truncated: totalMatches > matches.length,
    tooManyMatches,
    timedOut,
  };
}

function apply(request) {
  const content = request.content;
  let replaced = 0;
  let cursor = 0;
  let out = '';

  for (const found of findMatches(request)) {
    if (replaced >= request.maxCount) {
      return { replaced: 0, next: content, tooManyMatches: true };
    }
    const prefix = content.slice(cursor, found.start);
    const remaining = MAX_APPLY_OUTPUT_CHARS - out.length - prefix.length;
    if (remaining < 0) {
      return { replaced: 0, next: content, limitExceeded: true };
    }
    const expanded = expandMatch(request, found, remaining, false);
    if (expanded === null) {
      return { replaced: 0, next: content, limitExceeded: true };
    }
    out += prefix + expanded;
    cursor = found.end;
    replaced += 1;
  }
  if (replaced === 0) return { replaced: 0, next: content };
  const tail = content.slice(cursor);
  if (out.length + tail.length > MAX_APPLY_OUTPUT_CHARS) {
    return { replaced: 0, next: content, limitExceeded: true };
  }
  out += tail;
  return { replaced, next: out };
}

parentPort.on('message', (message) => {
  try {
    const value = message.kind === 'apply' ? apply(message) : preview(message);
    parentPort.postMessage({ id: message.id, ok: true, value });
  } catch (error) {
    parentPort.postMessage({ id: message.id, ok: false, error: String(error && error.message || error) });
  }
});
`;

export interface RegexWholeMatch {
  lineIndex: number;
  index: number;
  offset: number;
  text: string;
  replacement: string;
}

interface RegexPreviewRequest {
  source: string;
  flags: string;
  replacement: string;
  content: string;
  maxMatches: number;
  maxMatchesPerLine: number;
  budgetMs: number;
  maxCount?: number;
}

interface RegexApplyRequest {
  source: string;
  flags: string;
  replacement: string;
  content: string;
  maxCount: number;
}

export class RegexTimeoutError extends Error {
  constructor() {
    super('Regular expression exceeded its time budget');
  }
}

/** Hard per-file budget scaled by file byte length rather than line count. */
export function regexHardTimeoutMs(contentLength: number, perLineTimeoutMs: number): number {
  const sizeScaled = Math.ceil(Math.max(1, contentLength) / 2_048) * perLineTimeoutMs;
  return Math.min(2_000, Math.max(250, sizeScaled));
}

export interface RegexWorker {
  preview(
    request: RegexPreviewRequest,
    timeoutMs: number
  ): Promise<{
    matches: RegexWholeMatch[];
    totalMatches: number;
    truncated: boolean;
    tooManyMatches: boolean;
    timedOut: boolean;
  }>;
  apply(
    request: RegexApplyRequest,
    timeoutMs: number
  ): Promise<{
    replaced: number;
    next: string;
    limitExceeded?: boolean;
    tooManyMatches?: boolean;
  }>;
  dispose(): void;
}

/** One lazily started worker per search or apply call; callers must `dispose()`. */
export function createRegexWorker(): RegexWorker {
  let worker: Worker | null = null;
  let online: Promise<void> | null = null;
  let nextId = 0;

  const dispose = () => {
    if (!worker) return;
    void worker.terminate();
    worker = null;
    online = null;
  };

  const start = (): { worker: Worker; online: Promise<void> } => {
    if (!worker || !online) {
      const created = new Worker(WORKER_SOURCE, { eval: true });
      created.unref();
      worker = created;
      online = new Promise<void>((resolve, reject) => {
        created.once('online', () => resolve());
        created.once('error', reject);
      });
    }
    return { worker, online };
  };

  const run = async <T>(message: Record<string, unknown>, timeoutMs: number): Promise<T> => {
    const { worker: active, online: ready } = start();
    // Start the clock once the worker runs, so thread startup is not billed to the regex.
    await ready;
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        active.off('message', onMessage);
        active.off('error', onError);
        active.off('exit', onExit);
      };
      const timer = setTimeout(() => {
        cleanup();
        dispose();
        reject(new RegexTimeoutError());
      }, timeoutMs);
      const onMessage = (reply: { id: number; ok: boolean; value?: T; error?: string }) => {
        if (reply.id !== id) return;
        cleanup();
        if (reply.ok) resolve(reply.value as T);
        else reject(new Error(reply.error));
      };
      const onError = (error: Error) => {
        cleanup();
        dispose();
        reject(error);
      };
      const onExit = () => {
        cleanup();
        // Forget the dead thread so the next call starts a fresh one.
        if (worker === active) {
          worker = null;
          online = null;
        }
        reject(new Error('Regex worker exited unexpectedly'));
      };
      active.on('message', onMessage);
      active.on('error', onError);
      active.on('exit', onExit);
      active.postMessage({ id, ...message });
    });
  };

  return {
    preview: (request, timeoutMs) => run({ kind: 'preview', ...request }, timeoutMs),
    apply: (request, timeoutMs) => run({ kind: 'apply', ...request }, timeoutMs),
    dispose,
  };
}
