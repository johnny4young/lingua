import {
  looksSecretName,
  REDACTED,
  redactSecretsFromExcerpt,
  redactSecretsFromOutput,
} from '../shared/ai/explainError';
import { REDACTION_VERSION } from '../shared/redaction';
import type {
  LocalMcpConsoleLine,
  LocalMcpDiagnostic,
  LocalMcpNotebookCell,
  LocalMcpPausedDebugFrame,
  LocalMcpReadTabSection,
  LocalMcpRunStatus,
  LocalMcpTabDetail,
  LocalMcpTabDetailResult,
  LocalMcpTabKind,
  LocalMcpTabSummary,
  LocalMcpWorkbenchListedTab,
} from '../shared/localMcp';

const MAX_TABS = 100;
const MAX_TITLE_CHARS = 200;
const MAX_CONTENT_CHARS = 64 * 1024;
const MAX_CONSOLE_LINES = 200;
const MAX_CONSOLE_PREFIX_SCAN = 2_000;
const MAX_CONSOLE_LINE_CHARS = 2_000;
const MAX_LINE_VALUES = 300;
const MAX_LINE_VALUE_CHARS = 300;
const MAX_DIAGNOSTICS = 50;
const MAX_DEBUG_LOCALS = 64;
const MAX_DEBUG_VALUE_CHARS = 500;
const MAX_DEBUG_CALL_STACK = 32;
const MAX_DEBUG_WATCHES = 20;
const MAX_OUTPUT_CHARS = 16 * 1024;
const MAX_STDIN_CHARS = 8 * 1024;
const MAX_ARGS = 32;
const MAX_STACK_CHARS = 4_000;
const MAX_CELLS = 50;
const MAX_CELL_SOURCE_CHARS = 16 * 1024;
const MAX_CELL_OUTPUT_CHARS = 4 * 1024;
const REDACT_WINDOW_MARGIN = 4_096;

const TAB_KINDS = new Set<LocalMcpTabKind>(['code', 'notebook', 'sql', 'http', 'utilities']);
const RUN_STATUSES = new Set<LocalMcpRunStatus>(['running', 'success', 'error', 'timeout', 'stopped']);
const CONSOLE_TYPES = new Set<LocalMcpConsoleLine['type']>(['log', 'warn', 'error', 'info', 'result']);
const DIAGNOSTIC_SEVERITIES = new Set<LocalMcpDiagnostic['severity']>(['error', 'warning', 'info']);
const DEBUG_REASONS = new Set<LocalMcpPausedDebugFrame['reason']>(['user-breakpoint', 'step', 'exception']);
const DEBUG_RUNTIMES = new Set<NonNullable<LocalMcpPausedDebugFrame['runtime']>>(['js', 'python', 'go', 'rust']);

type Record_ = Record<string, unknown>;

const isRecord = (value: unknown): value is Record_ => typeof value === 'object' && value !== null && !Array.isArray(value);
const TRUNCATED = '…[truncated]';
const str = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' ? (value.length > max ? `${value.slice(0, max)}${TRUNCATED}` : value) : undefined;
// Only a header ending its line opens a key; code that quotes the header does not.
const PRIVATE_KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?=[ \t]*(?:\r?\n|$))/g;
const PRIVATE_KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;
const SECRET_FLAG = /^--?([A-Za-z][\w-]*)$/;
const WINDOWS_DRIVE_PATH = /^[A-Za-z]:[\\/]/;

export interface WorkbenchPolicy {
  /** The approved project; file tabs of any other root are withheld. */
  readonly rootId: string;
  readonly isSensitivePath: (relativePath: string) => boolean;
  readonly isOutsideProject?: (relativePath: string) => boolean;
  /** Host path prefixes rewritten in output, such as the project root and the home folder. */
  readonly hostPaths?: ReadonlyArray<{ readonly from: string; readonly to: string }>;
  /** Override case-insensitive host path matching in tests; defaults to win32/darwin. */
  readonly caseInsensitiveHostPaths?: boolean;
}

export interface SanitizeWorkbenchTabOptions {
  readonly sections?: readonly LocalMcpReadTabSection[];
  readonly startLine?: number;
  readonly endLine?: number;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function encodeFileUrlPath(posixPath: string): string {
  return posixPath
    .split('/')
    .map(segment => encodeURIComponent(segment))
    .join('/');
}

function expandHostPathVariants(from: string, to: string): Array<{ from: string; to: string }> {
  const variants = new Set<string>([from]);
  if (WINDOWS_DRIVE_PATH.test(from)) {
    const posix = from.replace(/\\/g, '/');
    const backslash = from.replace(/\//g, '\\');
    const escapedBackslash = from.replace(/[/\\]/g, '\\\\');
    const encoded = encodeFileUrlPath(posix).replace(/^([A-Za-z])%3A/, '$1:');
    variants.add(posix);
    variants.add(backslash);
    variants.add(escapedBackslash);
    variants.add(`file:///${posix}`);
    variants.add(`file:///${encoded}`);
    variants.add(`/${posix}`);
    variants.add(`/${encoded}`);
  } else if (from.startsWith('/')) {
    const encoded = encodeFileUrlPath(from);
    variants.add(encoded);
    variants.add(`file://${from}`);
    variants.add(`file://${encoded}`);
  } else {
    variants.add(from.replace(/\\/g, '/'));
    variants.add(from.replace(/\//g, '\\'));
    variants.add(from.replace(/[/\\]/g, '\\\\'));
  }
  return [...variants].filter(entry => entry.length > 1).map(entry => ({ from: entry, to }));
}

function nextInsideKeyState(raw: string, currentlyInside: boolean): boolean {
  const events: Array<{ index: number; inside: boolean }> = [];
  PRIVATE_KEY_BEGIN.lastIndex = 0;
  for (let m = PRIVATE_KEY_BEGIN.exec(raw); m !== null; m = PRIVATE_KEY_BEGIN.exec(raw)) {
    events.push({ index: m.index, inside: true });
  }
  PRIVATE_KEY_END.lastIndex = 0;
  for (let m = PRIVATE_KEY_END.exec(raw); m !== null; m = PRIVATE_KEY_END.exec(raw)) {
    events.push({ index: m.index, inside: false });
  }
  if (events.length === 0) return currentlyInside;
  events.sort((a, b) => a.index - b.index);
  return events.at(-1)!.inside;
}

const int = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
const posInt = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;

/** Applies the bounds and the redaction this server promises; counts what it replaced. */
class Sanitizer {
  redactions = 0;
  readonly truncatedFields = new Set<string>();

  private readonly hostPaths: ReadonlyArray<{ readonly pattern: RegExp; readonly to: string }>;

  constructor(private readonly policy: WorkbenchPolicy) {
    const flags =
      (policy.caseInsensitiveHostPaths ?? (process.platform === 'win32' || process.platform === 'darwin'))
        ? 'gi'
        : 'g';
    // Longest first, so the project root and file:// URLs win over the home folder that contains them.
    const expanded = (policy.hostPaths ?? []).flatMap(entry => expandHostPathVariants(entry.from, entry.to));
    const seen = new Set<string>();
    this.hostPaths = expanded
      .sort((a, b) => b.from.length - a.from.length)
      .filter(entry => {
        const key = `${entry.from}\0${entry.to}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map(entry => ({ pattern: new RegExp(escapeRegExp(entry.from), flags), to: entry.to }));
  }

  /**
   * Redact a bounded window slightly wider than `max` before truncating so tokens
   * near the boundary (JWTs, URLs, assignments) stay intact for pattern matching.
   */
  private clip(
    value: unknown,
    max: number,
    redact: (text: string) => { code: string; redactedCount: number },
    field?: string
  ) {
    if (typeof value !== 'string') return undefined;
    if (value.length <= max) {
      const result = redact(value);
      this.redactions += result.redactedCount;
      return result.code;
    }
    const windowText = value.slice(0, max + REDACT_WINDOW_MARGIN);
    const result = redact(windowText);
    this.redactions += result.redactedCount;
    const wasTruncated = value.length > windowText.length || result.code.length > max;
    if (!wasTruncated) return result.code;
    if (field) this.truncatedFields.add(field);
    let clipped = result.code.slice(0, max);
    const lastOpen = clipped.lastIndexOf('<');
    if (lastOpen !== -1 && REDACTED.startsWith(clipped.slice(lastOpen)) && clipped.slice(lastOpen) !== REDACTED) {
      clipped = clipped.slice(0, lastOpen);
    }
    return `${clipped}${TRUNCATED}`;
  }

  code(value: unknown, max: number, language = 'plaintext', field?: string): string | undefined {
    return this.clip(value, max, text => redactSecretsFromExcerpt(text, language), field);
  }

  output(value: unknown, max: number, field?: string): string | undefined {
    return this.clip(value, max, text => redactSecretsFromOutput(this.scrubHostPaths(text)), field);
  }

  private scrubHostPaths(text: string): string {
    return this.hostPaths.reduce((result, entry) => result.replace(entry.pattern, entry.to), text);
  }

  /** Slice 1-indexed inclusive lines while still masking any PEM key opened before `startLine`. */
  private sliceCode(
    raw: unknown,
    language: string,
    options?: SanitizeWorkbenchTabOptions
  ): { content?: string; contentRange?: { startLine: number; endLine: number; totalLines: number } } {
    if (typeof raw !== 'string') return {};
    if (options?.startLine === undefined && options?.endLine === undefined) {
      return { content: this.code(raw, MAX_CONTENT_CHARS, language, 'content') };
    }
    const lines = raw.split(/\r?\n/);
    const totalLines = lines.length;
    const start = Math.max(1, options.startLine ?? 1);
    const end = Math.min(totalLines, options.endLine ?? totalLines);
    const contentRange = { startLine: start, endLine: Math.max(start - 1, end), totalLines };
    if (start > totalLines || end < start) {
      return { content: '', contentRange };
    }
    let insideKey = false;
    for (let i = 0; i < start - 1; i += 1) {
      insideKey = nextInsideKeyState(lines[i]!, insideKey);
    }
    const slice = lines.slice(start - 1, end).map(line => {
      if (insideKey) {
        this.redactions += 1;
        insideKey = nextInsideKeyState(line, true);
        return REDACTED;
      }
      insideKey = nextInsideKeyState(line, false);
      return line;
    });
    return {
      content: this.code(slice.join('\n'), MAX_CONTENT_CHARS, language, 'content'),
      contentRange,
    };
  }

  /** `--password hunter2` arrives as two arguments; the value after a secret-named flag is masked. */
  args(values: readonly unknown[]): string[] {
    if (values.length > MAX_ARGS) this.truncatedFields.add('input.args');
    return values.slice(0, MAX_ARGS).map((arg, index) => {
      const flag = SECRET_FLAG.exec(typeof values[index - 1] === 'string' ? (values[index - 1] as string) : '');
      if (flag && typeof arg === 'string' && !arg.startsWith('-') && looksSecretName(flag[1]!)) {
        this.redactions += 1;
        return REDACTED;
      }
      return this.output(arg, 1_000, 'input.args') ?? '';
    });
  }

  /** Console entries are redacted one by one, tracking multi-line keys even if BEGIN appeared before the slice. */
  console(entries: readonly unknown[]): LocalMcpConsoleLine[] {
    if (entries.length > MAX_CONSOLE_LINES) this.truncatedFields.add('run.console');
    const start = Math.max(0, entries.length - MAX_CONSOLE_LINES);
    const prefixStart = Math.max(0, start - MAX_CONSOLE_PREFIX_SCAN);
    let insideKey = false;
    for (let i = prefixStart; i < start; i += 1) {
      const entry = entries[i];
      if (!isRecord(entry) || !CONSOLE_TYPES.has(entry.type as LocalMcpConsoleLine['type'])) continue;
      const raw = typeof entry.text === 'string' ? entry.text : '';
      insideKey = nextInsideKeyState(raw, insideKey);
    }
    return entries.slice(start).flatMap((entry): LocalMcpConsoleLine[] => {
      if (!isRecord(entry) || !CONSOLE_TYPES.has(entry.type as LocalMcpConsoleLine['type'])) return [];
      const raw = typeof entry.text === 'string' ? entry.text : '';
      let text: string;
      if (insideKey) {
        this.redactions += 1;
        text = REDACTED;
        insideKey = nextInsideKeyState(raw, true);
      } else {
        insideKey = nextInsideKeyState(raw, false);
        text = this.output(raw, MAX_CONSOLE_LINE_CHARS, 'run.console') ?? '';
      }
      return [
        {
          type: entry.type as LocalMcpConsoleLine['type'],
          text,
          ...(int(entry.line) !== undefined ? { line: int(entry.line) } : {}),
        },
      ];
    });
  }

  private diagnostics(entries: readonly unknown[]): LocalMcpDiagnostic[] {
    if (entries.length > MAX_DIAGNOSTICS) this.truncatedFields.add('run.diagnostics');
    return entries.slice(0, MAX_DIAGNOSTICS).flatMap((entry): LocalMcpDiagnostic[] => {
      if (!isRecord(entry)) return [];
      const line = posInt(entry.line);
      const severity = entry.severity as LocalMcpDiagnostic['severity'];
      if (line === undefined || !DIAGNOSTIC_SEVERITIES.has(severity)) return [];
      const column = posInt(entry.column);
      return [
        {
          line,
          ...(column !== undefined ? { column } : {}),
          severity,
          message: this.output(entry.message, MAX_CONSOLE_LINE_CHARS, 'run.diagnostics') ?? '',
        },
      ];
    });
  }

  private debugFrame(value: unknown, language: string): LocalMcpPausedDebugFrame | undefined {
    if (!isRecord(value)) return undefined;
    const line = posInt(value.line);
    const reason = value.reason as LocalMcpPausedDebugFrame['reason'];
    if (line === undefined || !DEBUG_REASONS.has(reason)) return undefined;
    const runtime = DEBUG_RUNTIMES.has(value.runtime as NonNullable<LocalMcpPausedDebugFrame['runtime']>)
      ? (value.runtime as NonNullable<LocalMcpPausedDebugFrame['runtime']>)
      : undefined;

    const locals: Record<string, string> = {};
    if (isRecord(value.locals)) {
      const entries = Object.entries(value.locals);
      if (entries.length > MAX_DEBUG_LOCALS) this.truncatedFields.add('debug.locals');
      for (const [rawKey, rawVal] of entries.slice(0, MAX_DEBUG_LOCALS)) {
        const key = str(rawKey, 120);
        if (!key) continue;
        if (looksSecretName(rawKey)) {
          this.redactions += 1;
          locals[key] = REDACTED;
        } else {
          locals[key] = this.output(rawVal, MAX_DEBUG_VALUE_CHARS, 'debug.locals') ?? '';
        }
      }
    }

    const rawStack = Array.isArray(value.callStack) ? value.callStack : [];
    if (rawStack.length > MAX_DEBUG_CALL_STACK) this.truncatedFields.add('debug.callStack');
    const callStack = rawStack.slice(0, MAX_DEBUG_CALL_STACK).flatMap(frame => {
      if (!isRecord(frame)) return [];
      const frameLine = posInt(frame.line);
      if (frameLine === undefined) return [];
      const declarationLine = posInt(frame.declarationLine);
      return [
        {
          functionName: this.output(frame.functionName, 200, 'debug.callStack') ?? '<anonymous>',
          line: frameLine,
          ...(declarationLine !== undefined ? { declarationLine } : {}),
        },
      ];
    });

    let watches: NonNullable<LocalMcpPausedDebugFrame['watches']> | undefined;
    if (Array.isArray(value.watches)) {
      if (value.watches.length > MAX_DEBUG_WATCHES) this.truncatedFields.add('debug.watches');
      const items = value.watches.slice(0, MAX_DEBUG_WATCHES).flatMap(entry => {
        if (!isRecord(entry) || typeof entry.expression !== 'string') return [];
        const expr = this.code(entry.expression, 300, language, 'debug.watches');
        if (!expr) return [];
        let val: string | undefined;
        if (typeof entry.value === 'string') {
          if (looksSecretName(entry.expression)) {
            this.redactions += 1;
            val = REDACTED;
          } else {
            val = this.output(entry.value, MAX_DEBUG_VALUE_CHARS, 'debug.watches');
          }
        }
        const err = this.output(entry.error, MAX_DEBUG_VALUE_CHARS, 'debug.watches');
        return [
          {
            expression: expr,
            ...(val !== undefined ? { value: val } : {}),
            ...(err !== undefined ? { error: err } : {}),
            ...(entry.pending === true ? { pending: true as const } : {}),
          },
        ];
      });
      if (items.length > 0) watches = items;
    }

    return {
      line,
      reason,
      ...(runtime ? { runtime } : {}),
      locals,
      callStack,
      ...(watches ? { watches } : {}),
    };
  }

  summary(value: unknown): LocalMcpWorkbenchListedTab | null {
    if (!isRecord(value)) return null;
    const rawFile = typeof value.file === 'string' ? value.file : undefined;
    const rawTitle = typeof value.title === 'string' ? value.title : undefined;
    const outside =
      value.outsideProject === true ||
      (rawFile !== undefined &&
        (value.rootId !== this.policy.rootId || this.policy.isOutsideProject?.(rawFile) === true));
    if (outside) {
      return { active: value.active === true, withheld: 'outside-project' };
    }

    const id = str(value.id, MAX_TITLE_CHARS);
    const title = str(value.title, MAX_TITLE_CHARS);
    const kind = value.kind as LocalMcpTabKind;
    if (!id || title === undefined || !TAB_KINDS.has(kind)) return null;

    const rawFileTooLong = rawFile !== undefined && rawFile.length > 4_096;
    const isSensitive = rawFileTooLong || this.sensitive(rawFile, rawTitle ?? title);
    const file = rawFileTooLong ? undefined : rawFile;

    const lastRun =
      !isSensitive && isRecord(value.lastRun) && RUN_STATUSES.has(value.lastRun.status as LocalMcpRunStatus)
        ? {
            status: value.lastRun.status as LocalMcpRunStatus,
            ...(int(value.lastRun.durationMs) !== undefined ? { durationMs: int(value.lastRun.durationMs) } : {}),
            ...(int(value.lastRun.line) !== undefined ? { line: int(value.lastRun.line) } : {}),
          }
        : undefined;
    const pausedAtLine = !isSensitive ? posInt(value.pausedAtLine) : undefined;
    return {
      id,
      title,
      kind,
      language: str(value.language, 40) ?? 'plaintext',
      ...(file ? { file } : {}),
      unsaved: value.unsaved === true,
      active: value.active === true,
      ...(lastRun ? { lastRun } : {}),
      ...(pausedAtLine !== undefined ? { pausedAtLine } : {}),
      ...(isSensitive ? { withheld: 'sensitive-path' as const } : {}),
    };
  }

  /** Secret-bearing files keep their metadata but never their text. Checked on raw untruncated paths/titles. */
  private sensitive(file: string | undefined, title: string): boolean {
    return (file !== undefined && this.policy.isSensitivePath(file)) || this.policy.isSensitivePath(title);
  }

  detail(value: unknown, options?: SanitizeWorkbenchTabOptions): LocalMcpTabDetailResult | null {
    const summary = this.summary(value);
    if (!summary || !isRecord(value)) return null;
    // Withheld tabs keep no text, input, debug frame, or run.
    if (summary.withheld) return summary;

    const fullSummary = summary as LocalMcpTabSummary;
    const isCode = fullSummary.kind === 'code';
    const isNotebook = fullSummary.kind === 'notebook';
    const want = (section: LocalMcpReadTabSection) => !options?.sections || options.sections.includes(section);

    const debug = isCode && want('debug') ? this.debugFrame(value.debug, fullSummary.language) : undefined;

    const { content, contentRange } =
      isCode && want('content') ? this.sliceCode(value.content, fullSummary.language, options) : {};

    let cells: LocalMcpNotebookCell[] | undefined;
    if (isNotebook && want('notebookCells') && Array.isArray(value.notebookCells)) {
      if (value.notebookCells.length > MAX_CELLS) this.truncatedFields.add('notebookCells');
      cells = value.notebookCells.slice(0, MAX_CELLS).flatMap((cell): LocalMcpNotebookCell[] => {
        if (!isRecord(cell) || (cell.kind !== 'code' && cell.kind !== 'markdown')) return [];
        const id = str(cell.id, MAX_TITLE_CHARS);
        if (!id) return [];
        const cellLanguage = str(cell.language, 40);
        const output = this.output(cell.output, MAX_CELL_OUTPUT_CHARS, 'notebookCells');
        return [
          {
            id,
            kind: cell.kind,
            ...(cellLanguage ? { language: cellLanguage } : {}),
            source: this.code(cell.source, MAX_CELL_SOURCE_CHARS, cellLanguage ?? 'plaintext', 'notebookCells') ?? '',
            ...(str(cell.status, 20) ? { status: str(cell.status, 20) } : {}),
            ...(output ? { output } : {}),
          },
        ];
      });
    }

    let input: LocalMcpTabDetail['input'];
    if (isCode && want('input') && isRecord(value.input)) {
      const stdin = this.output(value.input.stdin, MAX_STDIN_CHARS, 'input.stdin');
      const args = Array.isArray(value.input.args) ? this.args(value.input.args) : undefined;
      const inputSet = str(value.input.inputSet, MAX_TITLE_CHARS);
      if (stdin || args?.length || inputSet) {
        input = { ...(stdin ? { stdin } : {}), ...(args?.length ? { args } : {}), ...(inputSet ? { inputSet } : {}) };
      }
    }

    let run: LocalMcpTabDetail['run'];
    if (isCode && want('run') && isRecord(value.run) && RUN_STATUSES.has(value.run.status as LocalMcpRunStatus)) {
      const source = value.run;
      const error = isRecord(source.error)
        ? {
            message: this.output(source.error.message, MAX_CONSOLE_LINE_CHARS, 'run.error') ?? '',
            ...(int(source.error.line) !== undefined ? { line: int(source.error.line) } : {}),
            ...(int(source.error.column) !== undefined ? { column: int(source.error.column) } : {}),
            ...(typeof source.error.stack === 'string' && source.error.stack.length > 0
              ? { stack: this.output(source.error.stack, MAX_STACK_CHARS, 'run.error') }
              : {}),
          }
        : undefined;
      const diagnostics = Array.isArray(source.diagnostics) ? this.diagnostics(source.diagnostics) : undefined;
      const consoleLines = Array.isArray(source.console) ? this.console(source.console) : undefined;
      let lineValues: Array<{ line: number; value: string }> | undefined;
      if (Array.isArray(source.lineValues)) {
        if (source.lineValues.length > MAX_LINE_VALUES) this.truncatedFields.add('run.lineValues');
        lineValues = source.lineValues.slice(0, MAX_LINE_VALUES).flatMap(entry => {
          if (!isRecord(entry) || int(entry.line) === undefined) return [];
          return [{ line: int(entry.line)!, value: this.output(entry.value, MAX_LINE_VALUE_CHARS, 'run.lineValues') ?? '' }];
        });
      }
      const output = this.output(source.output, MAX_OUTPUT_CHARS, 'run.output');
      run = {
        status: source.status as LocalMcpRunStatus,
        ...(source.stale === true ? { stale: true as const } : {}),
        ...(int(source.number) !== undefined ? { number: int(source.number) } : {}),
        ...(int(source.durationMs) !== undefined ? { durationMs: int(source.durationMs) } : {}),
        ...(error ? { error } : {}),
        ...(diagnostics?.length ? { diagnostics } : {}),
        ...(consoleLines?.length ? { console: consoleLines } : {}),
        ...(lineValues?.length ? { lineValues } : {}),
        ...(output ? { output } : {}),
        ...(source.detailsLimitedToActiveTab === true ? { detailsLimitedToActiveTab: true as const } : {}),
      };
    }

    // Focus-first key order: paused debug frame, run outcome/error, and inputs precede large buffers.
    return {
      ...fullSummary,
      ...(debug ? { debug } : {}),
      ...(run ? { run } : {}),
      ...(input ? { input } : {}),
      ...(contentRange ? { contentRange } : {}),
      ...(content !== undefined ? { content } : {}),
      ...(cells ? { notebookCells: cells } : {}),
    };
  }
}

/** Bounds and redacts the renderer's tab list; inactive outside-project tabs are omitted. */
export function sanitizeWorkbenchTabs(value: unknown, policy: WorkbenchPolicy) {
  const sanitizer = new Sanitizer(policy);
  let omittedOutsideProjectCount = 0;
  const tabs: LocalMcpWorkbenchListedTab[] = [];
  if (Array.isArray(value)) {
    for (const tab of value.slice(0, MAX_TABS)) {
      const summary = sanitizer.summary(tab);
      if (!summary) continue;
      if (summary.withheld === 'outside-project' && !summary.active) {
        omittedOutsideProjectCount += 1;
        continue;
      }
      tabs.push(summary);
    }
  }
  const truncated = Array.isArray(value) && value.length > MAX_TABS;
  return {
    schemaVersion: 1 as const,
    tabs,
    truncated,
    ...(truncated ? { truncatedFields: ['tabs'] as const } : {}),
    ...(omittedOutsideProjectCount > 0 ? { omittedOutsideProjectCount } : {}),
    untrusted: ['tabs'] as const,
  };
}

/** Bounds and redacts one tab's detail; secret-bearing and out-of-project files are withheld. */
export function sanitizeWorkbenchTab(
  value: unknown,
  policy: WorkbenchPolicy,
  options?: SanitizeWorkbenchTabOptions
) {
  const sanitizer = new Sanitizer(policy);
  const tab = sanitizer.detail(value, options);
  if (!tab) return null;
  const untrusted: string[] = [];
  if ('debug' in tab && tab.debug) untrusted.push('tab.debug');
  if ('run' in tab && tab.run) untrusted.push('tab.run');
  if ('input' in tab && tab.input) untrusted.push('tab.input');
  if ('content' in tab && tab.content !== undefined) untrusted.push('tab.content');
  if ('notebookCells' in tab && tab.notebookCells) untrusted.push('tab.notebookCells');
  const truncatedFields = [...sanitizer.truncatedFields];
  return {
    schemaVersion: 1 as const,
    tab,
    redaction: { version: REDACTION_VERSION, count: sanitizer.redactions },
    redactions: sanitizer.redactions,
    truncated: truncatedFields.length > 0,
    ...(truncatedFields.length > 0 ? { truncatedFields } : {}),
    untrusted,
  };
}
