import {
  looksSecretName,
  REDACTED,
  redactSecretsFromExcerpt,
  redactSecretsFromOutput,
} from '../shared/ai/explainError';
import { REDACTION_VERSION } from '../shared/redaction';
import { redactSqlSecretsOnAnyEngine } from '../shared/sqlStatements';
import type {
  LocalMcpConsoleLine,
  LocalMcpDiagnostic,
  LocalMcpNotebookCell,
  LocalMcpPausedDebugFrame,
  LocalMcpProjectTestCase,
  LocalMcpProjectTestsSnapshot,
  LocalMcpProjectTestsSummary,
  LocalMcpReadTabSection,
  LocalMcpRunStatus,
  LocalMcpTabDetail,
  LocalMcpTabDetailResult,
  LocalMcpTabKind,
  LocalMcpTabSummary,
  LocalMcpTimelineStepSummary,
  LocalMcpTimelineSummary,
  LocalMcpWorkbenchListedTab,
  LocalMcpWorkspaceSummary,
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
const MAX_TIMELINE_WINDOW = 10;
const MAX_TIMELINE_FRAMES = 16;
const MAX_TIMELINE_VARS = 30;
const MAX_TIMELINE_VAR_CHARS = 300;
const MAX_WORKSPACE_SQL_CHARS = 8 * 1024;
const MAX_WORKSPACE_COLUMNS = 50;
const MAX_URL_TARGET_CHARS = 500;
const MAX_TEST_CASES_CAP = 200;
const DEFAULT_MAX_TEST_CASES = 50;
const MAX_TEST_PATH_PARTS = 16;
const MAX_TEST_OUTPUT_CHARS = 8 * 1024;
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
const TEST_STATUSES = new Set<LocalMcpProjectTestsSnapshot['status']>(['idle', 'detecting', 'ready', 'running', 'error']);
const TEST_CASE_STATUSES = new Set<LocalMcpProjectTestCase['status']>(['passed', 'failed', 'skipped']);
const HTTP_TRANSPORTS = new Set(['http', 'sse', 'websocket']);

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

export interface SanitizeWorkbenchTestsOptions {
  readonly status?: 'failed' | 'passed' | 'skipped' | 'all';
  readonly file?: string;
  readonly includeOutput?: boolean;
  readonly maxCases?: number;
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

function sanitizeSafeOriginPath(rawUrl: unknown): string | undefined {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.includes('{{')) return undefined;
  try {
    const parsed = new URL(rawUrl);
    if (
      parsed.protocol !== 'http:' &&
      parsed.protocol !== 'https:' &&
      parsed.protocol !== 'ws:' &&
      parsed.protocol !== 'wss:'
    ) {
      return undefined;
    }
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return undefined;
  }
}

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

  private timelineStep(value: unknown): LocalMcpTimelineStepSummary | null {
    if (!isRecord(value)) return null;
    const index = int(value.index);
    const line = int(value.line);
    if (index === undefined || line === undefined) return null;
    const end = posInt(value.end);
    const rawFrames = Array.isArray(value.frames) ? value.frames : [];
    if (rawFrames.length > MAX_TIMELINE_FRAMES) this.truncatedFields.add('timeline.frames');
    const frames = rawFrames.slice(-MAX_TIMELINE_FRAMES).flatMap(frame => {
      if (!isRecord(frame)) return [];
      const frameLine = int(frame.line);
      if (frameLine === undefined) return [];
      return [
        {
          name: this.output(frame.name, 200, 'timeline.frames') ?? '<anonymous>',
          line: frameLine,
        },
      ];
    });
    const vars: Record<string, string> = {};
    if (isRecord(value.vars)) {
      const entries = Object.entries(value.vars);
      if (entries.length > MAX_TIMELINE_VARS) this.truncatedFields.add('timeline.vars');
      for (const [rawName, rawVal] of entries.slice(0, MAX_TIMELINE_VARS)) {
        const name = str(rawName, 120);
        if (!name) continue;
        if (looksSecretName(rawName)) {
          this.redactions += 1;
          vars[name] = REDACTED;
        } else {
          vars[name] = this.output(rawVal, MAX_TIMELINE_VAR_CHARS, 'timeline.vars') ?? '';
        }
      }
    }
    const log =
      value.log === 'log' || value.log === 'info' || value.log === 'warn' || value.log === 'error'
        ? value.log
        : undefined;
    return {
      index,
      line,
      ...(end !== undefined ? { end } : {}),
      frames,
      ...(int(value.depth) !== undefined ? { depth: int(value.depth) } : {}),
      ...(int(value.call) !== undefined ? { call: int(value.call) } : {}),
      vars,
      ...(log ? { log } : {}),
      ...(value.error === true ? { error: true as const } : {}),
      ...(int(value.ms) !== undefined ? { ms: int(value.ms) } : {}),
    };
  }

  private timeline(value: unknown): LocalMcpTimelineSummary | undefined {
    if (!isRecord(value)) return undefined;
    const currentIndex = int(value.currentIndex);
    const totalSteps = int(value.totalSteps);
    const recordedSteps = int(value.recordedSteps);
    if (currentIndex === undefined || totalSteps === undefined || recordedSteps === undefined) {
      return undefined;
    }
    const currentStep = this.timelineStep(value.currentStep);
    if (!currentStep) {
      return undefined;
    }
    const rawWindow = Array.isArray(value.window) ? value.window : [];
    if (rawWindow.length > MAX_TIMELINE_WINDOW) this.truncatedFields.add('timeline.window');
    const window = rawWindow
      .slice(0, MAX_TIMELINE_WINDOW)
      .map(step => this.timelineStep(step))
      .filter((step): step is LocalMcpTimelineStepSummary => step !== null);
    return {
      currentIndex,
      totalSteps,
      recordedSteps,
      truncated: value.truncated === true,
      ...(value.live === true ? { live: true as const } : {}),
      ...(int(value.ms) !== undefined ? { ms: int(value.ms) } : {}),
      currentStep,
      window,
    };
  }

  private workspace(value: unknown, tabKind: LocalMcpTabKind): LocalMcpWorkspaceSummary | undefined {
    if (!isRecord(value)) return undefined;
    if (tabKind === 'sql' && value.kind === 'sql') {
      const engine = value.engine === 'remote' ? 'remote' : value.engine === 'local-duckdb' ? 'local-duckdb' : null;
      const storageMode = value.storageMode === 'opfs' ? 'opfs' : value.storageMode === 'memory' ? 'memory' : null;
      const openQueryCount = int(value.openQueryCount);
      if (!engine || !storageMode || openQueryCount === undefined) return undefined;
      const activeQueryName =
        typeof value.activeQueryName === 'string'
          ? this.output(value.activeQueryName, MAX_TITLE_CHARS, 'workspace.name')
          : undefined;
      let sql: string | undefined;
      if (engine === 'local-duckdb' && typeof value.sql === 'string') {
        const preMasked = redactSqlSecretsOnAnyEngine(value.sql);
        if (preMasked !== value.sql) this.redactions += 1;
        sql = this.code(preMasked, MAX_WORKSPACE_SQL_CHARS, 'sql', 'workspace.sql');
      }
      let lastResponse: Extract<LocalMcpWorkspaceSummary, { kind: 'sql' }>['lastResponse'];
      if (isRecord(value.lastResponse) && typeof value.lastResponse.status === 'string') {
        const r = value.lastResponse;
        const durationMs = int(r.durationMs);
        const rowCount = int(r.rowCount);
        const status = str(r.status, 40);
        if (status && durationMs !== undefined && rowCount !== undefined) {
          let columns: Array<{ name: string; type: string }> | undefined;
          if (Array.isArray(r.columns)) {
            if (r.columns.length > MAX_WORKSPACE_COLUMNS) this.truncatedFields.add('workspace.columns');
            columns = r.columns.slice(0, MAX_WORKSPACE_COLUMNS).flatMap(col => {
              if (!isRecord(col) || typeof col.name !== 'string') return [];
              const preMaskedName = redactSqlSecretsOnAnyEngine(col.name);
              if (preMaskedName !== col.name) this.redactions += 1;
              const name = this.output(preMaskedName, 120, 'workspace.columns');
              const type = str(col.type, 80);
              return name && type ? [{ name, type }] : [];
            });
          }
          let errorMessage: string | undefined;
          if (engine !== 'remote' && typeof r.errorMessage === 'string') {
            const preMaskedErr = redactSqlSecretsOnAnyEngine(r.errorMessage);
            if (preMaskedErr !== r.errorMessage) this.redactions += 1;
            errorMessage = this.output(preMaskedErr, MAX_CONSOLE_LINE_CHARS, 'workspace.errorMessage');
          }
          lastResponse = {
            status,
            durationMs,
            rowCount,
            ...(r.rowCountIsLowerBound === true ? { rowCountIsLowerBound: true } : {}),
            ...(r.tooLarge === true ? { tooLarge: true } : {}),
            ...(columns?.length ? { columns } : {}),
            ...(errorMessage ? { errorMessage } : {}),
          };
        }
      }
      return {
        kind: 'sql',
        ...(activeQueryName ? { activeQueryName } : {}),
        engine,
        storageMode,
        openQueryCount,
        ...(sql !== undefined ? { sql } : {}),
        ...(lastResponse ? { lastResponse } : {}),
      };
    }

    if (tabKind === 'http' && value.kind === 'http') {
      const method = str(value.method, 16);
      const transport = HTTP_TRANSPORTS.has(value.transport as string)
        ? (value.transport as 'http' | 'sse' | 'websocket')
        : null;
      const requestCount = int(value.requestCount);
      if (!method || !transport || requestCount === undefined) return undefined;
      const activeRequestName =
        typeof value.activeRequestName === 'string'
          ? this.output(value.activeRequestName, MAX_TITLE_CHARS, 'workspace.name')
          : undefined;
      const rawUrlTarget = sanitizeSafeOriginPath(value.urlTarget);
      const urlTarget =
        rawUrlTarget !== undefined ? this.output(rawUrlTarget, MAX_URL_TARGET_CHARS, 'workspace.urlTarget') : undefined;
      let lastResponse: Extract<LocalMcpWorkspaceSummary, { kind: 'http' }>['lastResponse'];
      if (isRecord(value.lastResponse) && typeof value.lastResponse.kind === 'string') {
        const r = value.lastResponse;
        const kind = str(r.kind, 40);
        const status = int(r.status);
        const sizeBytes = int(r.sizeBytes);
        const durationMs = int(r.durationMs);
        if (kind && status !== undefined && sizeBytes !== undefined && durationMs !== undefined) {
          const errorMessage =
            typeof r.errorMessage === 'string'
              ? this.output(
                  r.errorMessage.replace(/\b(?:https?|wss?):\/\/[^\s'"<>]+/giu, match => sanitizeSafeOriginPath(match) ?? REDACTED),
                  MAX_CONSOLE_LINE_CHARS,
                  'workspace.errorMessage'
                )
              : undefined;
          lastResponse = {
            kind,
            status,
            statusText: str(r.statusText, 64) ?? '',
            sizeBytes,
            durationMs,
            ...(r.tooLarge === true ? { tooLarge: true } : {}),
            ...(errorMessage ? { errorMessage } : {}),
          };
        }
      }
      return {
        kind: 'http',
        ...(activeRequestName ? { activeRequestName } : {}),
        method,
        transport,
        ...(urlTarget ? { urlTarget } : {}),
        requestCount,
        executing: value.executing === true,
        ...(lastResponse ? { lastResponse } : {}),
      };
    }
    return undefined;
  }

  testsSummary(value: unknown): LocalMcpProjectTestsSummary | undefined {
    if (!isRecord(value) || value.rootId !== this.policy.rootId) return undefined;
    const status = value.status as LocalMcpProjectTestsSummary['status'];
    if (!TEST_STATUSES.has(status)) return undefined;
    const passed = int(value.passed) ?? 0;
    const failed = int(value.failed) ?? 0;
    const skipped = int(value.skipped) ?? 0;
    const framework = typeof value.framework === 'string' ? str(value.framework, 40) ?? null : null;
    const kind = typeof value.kind === 'string' ? str(value.kind, 40) : undefined;
    const durationMs = int(value.durationMs);
    return {
      status,
      framework,
      ...(kind ? { kind } : {}),
      passed,
      failed,
      skipped,
      ...(durationMs !== undefined ? { durationMs } : {}),
    };
  }

  testsDetail(value: unknown, options?: SanitizeWorkbenchTestsOptions): LocalMcpProjectTestsSnapshot {
    if (!isRecord(value) || value.rootId !== this.policy.rootId) {
      return { status: 'idle', framework: null, summary: { passed: 0, failed: 0, skipped: 0 }, cases: [] };
    }
    const status = TEST_STATUSES.has(value.status as LocalMcpProjectTestsSnapshot['status'])
      ? (value.status as LocalMcpProjectTestsSnapshot['status'])
      : 'idle';
    const framework = typeof value.framework === 'string' ? str(value.framework, 40) ?? null : null;
    const kind = typeof value.kind === 'string' ? str(value.kind, 40) : undefined;
    const durationMs = int(value.durationMs);

    const statusFilter = options?.status ?? 'failed';
    const fileFilter = options?.file;
    const rawCases = Array.isArray(value.cases) ? value.cases : [];

    const cap = Math.min(MAX_TEST_CASES_CAP, Math.max(1, options?.maxCases ?? DEFAULT_MAX_TEST_CASES));
    let passed = 0;
    let failed = 0;
    let skipped = 0;
    let casesCapped = false;
    const cases: LocalMcpProjectTestCase[] = [];

    for (const raw of rawCases) {
      if (!isRecord(raw)) continue;
      const rawFile = typeof raw.file === 'string' ? raw.file : '';
      const file = rawFile.trim().length > 0 ? rawFile : '';
      const failureFile =
        typeof raw.failureFile === 'string' && raw.failureFile.trim().length > 0 ? raw.failureFile : undefined;
      if (
        !file ||
        this.policy.isSensitivePath(file) ||
        this.policy.isOutsideProject?.(file) === true ||
        (failureFile !== undefined &&
          (this.policy.isSensitivePath(failureFile) || this.policy.isOutsideProject?.(failureFile) === true))
      ) {
        continue;
      }
      const caseStatus = raw.status as LocalMcpProjectTestCase['status'];
      if (!TEST_CASE_STATUSES.has(caseStatus)) continue;
      if (caseStatus === 'passed') passed += 1;
      else if (caseStatus === 'failed') failed += 1;
      else skipped += 1;

      if (statusFilter !== 'all' && caseStatus !== statusFilter) continue;
      if (fileFilter !== undefined && file !== fileFilter) continue;

      if (cases.length >= cap) {
        casesCapped = true;
        continue;
      }

      const rawPath = Array.isArray(raw.path) ? raw.path : [];
      const pathParts = rawPath
        .slice(0, MAX_TEST_PATH_PARTS)
        .filter((part): part is string => typeof part === 'string')
        .map(part => this.output(part, 200, 'tests.cases') ?? '');

      cases.push({
        file: str(file, 500) ?? file,
        path: pathParts,
        status: caseStatus,
        ...(raw.stale === true ? { stale: true as const } : {}),
        ...(int(raw.durationMs) !== undefined ? { durationMs: int(raw.durationMs) } : {}),
        ...(posInt(raw.declarationLine) !== undefined ? { declarationLine: posInt(raw.declarationLine) } : {}),
        ...(failureFile ? { failureFile: str(failureFile, 500) } : {}),
        ...(posInt(raw.failureLine) !== undefined ? { failureLine: posInt(raw.failureLine) } : {}),
        ...(typeof raw.failureMessage === 'string'
          ? { failureMessage: this.output(raw.failureMessage, MAX_CONSOLE_LINE_CHARS, 'tests.cases') }
          : {}),
        ...(typeof raw.expected === 'string'
          ? { expected: this.output(raw.expected, 400, 'tests.cases') }
          : {}),
        ...(typeof raw.received === 'string'
          ? { received: this.output(raw.received, 400, 'tests.cases') }
          : {}),
      });
    }

    if (casesCapped || value.casesTruncated === true) {
      this.truncatedFields.add('tests.cases');
    }

    let focusedFailure: LocalMcpProjectTestsSnapshot['focusedFailure'];
    if (
      isRecord(value.focusedFailure) &&
      typeof value.focusedFailure.file === 'string' &&
      value.focusedFailure.file.trim().length > 0 &&
      !this.policy.isSensitivePath(value.focusedFailure.file) &&
      this.policy.isOutsideProject?.(value.focusedFailure.file) !== true
    ) {
      const fPath = Array.isArray(value.focusedFailure.path)
        ? value.focusedFailure.path
            .slice(0, MAX_TEST_PATH_PARTS)
            .filter((part): part is string => typeof part === 'string')
            .map(part => this.output(part, 200, 'tests.cases') ?? '')
        : [];
      focusedFailure = { file: str(value.focusedFailure.file, 500) ?? '', path: fPath };
    }

    const shouldIncludeOutput =
      options?.includeOutput === true ||
      (rawCases.length === 0 && (kind === 'failed' || kind === 'timed-out' || status === 'running'));
    const output =
      shouldIncludeOutput && typeof value.output === 'string'
        ? this.output(value.output, MAX_TEST_OUTPUT_CHARS, 'tests.output')
        : undefined;

    return {
      status,
      framework,
      ...(kind ? { kind } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      summary: { passed, failed, skipped },
      ...(focusedFailure ? { focusedFailure } : {}),
      cases,
      ...(value.casesTruncated === true || casesCapped ? { casesTruncated: true } : {}),
      ...(output ? { output } : {}),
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
    const timelineSteps = !isSensitive && kind === 'code' ? posInt(value.timelineSteps) : undefined;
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
      ...(timelineSteps !== undefined ? { timelineSteps } : {}),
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
    // Withheld tabs keep no text, input, debug frame, timeline, workspace metadata, or run.
    if (summary.withheld) return summary;

    const fullSummary = summary as LocalMcpTabSummary;
    const isCode = fullSummary.kind === 'code';
    const isNotebook = fullSummary.kind === 'notebook';
    const want = (section: LocalMcpReadTabSection) => !options?.sections || options.sections.includes(section);

    const debug = isCode && want('debug') ? this.debugFrame(value.debug, fullSummary.language) : undefined;
    const timeline = isCode && want('timeline') ? this.timeline(value.timeline) : undefined;
    const workspace =
      (fullSummary.kind === 'sql' || fullSummary.kind === 'http') && want('workspace')
        ? this.workspace(value.workspace, fullSummary.kind)
        : undefined;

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

    // Focus-first key order: paused debug frame, run outcome/error, timeline, workspace, and inputs precede large buffers.
    return {
      ...fullSummary,
      ...(debug ? { debug } : {}),
      ...(run ? { run } : {}),
      ...(timeline ? { timeline } : {}),
      ...(workspace ? { workspace } : {}),
      ...(input ? { input } : {}),
      ...(contentRange ? { contentRange } : {}),
      ...(content !== undefined ? { content } : {}),
      ...(cells ? { notebookCells: cells } : {}),
    };
  }
}

/** Bounds and redacts the renderer's tab list; inactive outside-project tabs are omitted. */
export function sanitizeWorkbenchTabs(value: unknown, policy: WorkbenchPolicy, testsSummary?: unknown) {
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
  const tests = testsSummary !== undefined ? sanitizer.testsSummary(testsSummary) : undefined;
  const truncated = Array.isArray(value) && value.length > MAX_TABS;
  return {
    schemaVersion: 1 as const,
    tabs,
    ...(tests ? { tests } : {}),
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
  if ('timeline' in tab && tab.timeline) untrusted.push('tab.timeline');
  if ('workspace' in tab && tab.workspace) untrusted.push('tab.workspace');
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

/** Bounds and redacts project test runner results collected from the owner window. */
export function sanitizeWorkbenchTests(
  value: unknown,
  policy: WorkbenchPolicy,
  options?: SanitizeWorkbenchTestsOptions
) {
  const sanitizer = new Sanitizer(policy);
  const tests = sanitizer.testsDetail(value, options);
  const truncatedFields = [...sanitizer.truncatedFields];
  const untrusted: string[] = [];
  if (tests.cases.length > 0 || tests.focusedFailure) untrusted.push('tests.cases');
  if (tests.output) untrusted.push('tests.output');
  return {
    schemaVersion: 1 as const,
    tests,
    redaction: { version: REDACTION_VERSION, count: sanitizer.redactions },
    redactions: sanitizer.redactions,
    truncated: truncatedFields.length > 0,
    ...(truncatedFields.length > 0 ? { truncatedFields } : {}),
    untrusted,
  };
}
