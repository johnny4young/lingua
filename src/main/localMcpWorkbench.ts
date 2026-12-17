import {
  looksSecretName,
  REDACTED,
  redactSecretsFromExcerpt,
  redactSecretsFromOutput,
} from '../shared/ai/explainError';
import type {
  LocalMcpConsoleLine,
  LocalMcpNotebookCell,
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

type Record_ = Record<string, unknown>;

const isRecord = (value: unknown): value is Record_ => typeof value === 'object' && value !== null && !Array.isArray(value);
const TRUNCATED = '…[truncated]';
const str = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' ? (value.length > max ? `${value.slice(0, max)}${TRUNCATED}` : value) : undefined;
const PRIVATE_KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;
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

/** Applies the bounds and the redaction this server promises; counts what it replaced. */
class Sanitizer {
  redactions = 0;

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
  private clip(value: unknown, max: number, redact: (text: string) => { code: string; redactedCount: number }) {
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
    let clipped = result.code.slice(0, max);
    const lastOpen = clipped.lastIndexOf('<');
    if (lastOpen !== -1 && REDACTED.startsWith(clipped.slice(lastOpen)) && clipped.slice(lastOpen) !== REDACTED) {
      clipped = clipped.slice(0, lastOpen);
    }
    return `${clipped}${TRUNCATED}`;
  }

  code(value: unknown, max: number, language = 'plaintext'): string | undefined {
    return this.clip(value, max, text => redactSecretsFromExcerpt(text, language));
  }

  output(value: unknown, max: number): string | undefined {
    return this.clip(value, max, text => redactSecretsFromOutput(this.scrubHostPaths(text)));
  }

  private scrubHostPaths(text: string): string {
    return this.hostPaths.reduce((result, entry) => result.replace(entry.pattern, entry.to), text);
  }

  /** `--password hunter2` arrives as two arguments; the value after a secret-named flag is masked. */
  args(values: readonly unknown[]): string[] {
    return values.slice(0, MAX_ARGS).map((arg, index) => {
      const flag = SECRET_FLAG.exec(typeof values[index - 1] === 'string' ? (values[index - 1] as string) : '');
      if (flag && typeof arg === 'string' && !arg.startsWith('-') && looksSecretName(flag[1]!)) {
        this.redactions += 1;
        return REDACTED;
      }
      return this.output(arg, 1_000) ?? '';
    });
  }

  /** Console entries are redacted one by one, tracking multi-line keys even if BEGIN appeared before the slice. */
  console(entries: readonly unknown[]): LocalMcpConsoleLine[] {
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
        text = this.output(raw, MAX_CONSOLE_LINE_CHARS) ?? '';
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
    return {
      id,
      title,
      kind,
      language: str(value.language, 40) ?? 'plaintext',
      ...(file ? { file } : {}),
      unsaved: value.unsaved === true,
      active: value.active === true,
      ...(lastRun ? { lastRun } : {}),
      ...(isSensitive ? { withheld: 'sensitive-path' as const } : {}),
    };
  }

  /** Secret-bearing files keep their metadata but never their text. Checked on raw untruncated paths/titles. */
  private sensitive(file: string | undefined, title: string): boolean {
    return (file !== undefined && this.policy.isSensitivePath(file)) || this.policy.isSensitivePath(title);
  }

  detail(value: unknown): LocalMcpTabDetailResult | null {
    const summary = this.summary(value);
    if (!summary || !isRecord(value)) return null;
    // Withheld tabs keep no text, input, or run.
    if (summary.withheld) return summary;

    const fullSummary = summary as LocalMcpTabSummary;
    const isCode = fullSummary.kind === 'code';
    const isNotebook = fullSummary.kind === 'notebook';
    const content = isCode ? this.code(value.content, MAX_CONTENT_CHARS, fullSummary.language) : undefined;
    const cells =
      isNotebook && Array.isArray(value.notebookCells)
        ? value.notebookCells.slice(0, MAX_CELLS).flatMap((cell): LocalMcpNotebookCell[] => {
            if (!isRecord(cell) || (cell.kind !== 'code' && cell.kind !== 'markdown')) return [];
            const id = str(cell.id, MAX_TITLE_CHARS);
            if (!id) return [];
            const cellLanguage = str(cell.language, 40);
            const output = this.output(cell.output, MAX_CELL_OUTPUT_CHARS);
            return [
              {
                id,
                kind: cell.kind,
                ...(cellLanguage ? { language: cellLanguage } : {}),
                source: this.code(cell.source, MAX_CELL_SOURCE_CHARS, cellLanguage ?? 'plaintext') ?? '',
                ...(str(cell.status, 20) ? { status: str(cell.status, 20) } : {}),
                ...(output ? { output } : {}),
              },
            ];
          })
        : undefined;

    let input: LocalMcpTabDetail['input'];
    if (isCode && isRecord(value.input)) {
      const stdin = this.output(value.input.stdin, MAX_STDIN_CHARS);
      const args = Array.isArray(value.input.args) ? this.args(value.input.args) : undefined;
      const inputSet = str(value.input.inputSet, MAX_TITLE_CHARS);
      if (stdin || args?.length || inputSet) {
        input = { ...(stdin ? { stdin } : {}), ...(args?.length ? { args } : {}), ...(inputSet ? { inputSet } : {}) };
      }
    }

    let run: LocalMcpTabDetail['run'];
    if (isCode && isRecord(value.run) && RUN_STATUSES.has(value.run.status as LocalMcpRunStatus)) {
      const source = value.run;
      const error = isRecord(source.error)
        ? {
            message: this.output(source.error.message, MAX_CONSOLE_LINE_CHARS) ?? '',
            ...(int(source.error.line) !== undefined ? { line: int(source.error.line) } : {}),
            ...(int(source.error.column) !== undefined ? { column: int(source.error.column) } : {}),
            ...(str(source.error.stack, MAX_STACK_CHARS) ? { stack: this.output(source.error.stack, MAX_STACK_CHARS) } : {}),
          }
        : undefined;
      const consoleLines = Array.isArray(source.console) ? this.console(source.console) : undefined;
      const lineValues = Array.isArray(source.lineValues)
        ? source.lineValues.slice(0, MAX_LINE_VALUES).flatMap(entry => {
            if (!isRecord(entry) || int(entry.line) === undefined) return [];
            return [{ line: int(entry.line)!, value: this.output(entry.value, MAX_LINE_VALUE_CHARS) ?? '' }];
          })
        : undefined;
      const output = this.output(source.output, MAX_OUTPUT_CHARS);
      run = {
        status: source.status as LocalMcpRunStatus,
        ...(int(source.number) !== undefined ? { number: int(source.number) } : {}),
        ...(int(source.durationMs) !== undefined ? { durationMs: int(source.durationMs) } : {}),
        ...(error ? { error } : {}),
        ...(consoleLines?.length ? { console: consoleLines } : {}),
        ...(lineValues?.length ? { lineValues } : {}),
        ...(output ? { output } : {}),
        ...(source.detailsLimitedToActiveTab === true ? { detailsLimitedToActiveTab: true as const } : {}),
      };
    }

    return {
      ...fullSummary,
      ...(content !== undefined ? { content } : {}),
      ...(cells ? { notebookCells: cells } : {}),
      ...(input ? { input } : {}),
      ...(run ? { run } : {}),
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
  return {
    tabs,
    truncated: Array.isArray(value) && value.length > MAX_TABS,
    ...(omittedOutsideProjectCount > 0 ? { omittedOutsideProjectCount } : {}),
  };
}

/** Bounds and redacts one tab's detail; secret-bearing and out-of-project files are withheld. */
export function sanitizeWorkbenchTab(value: unknown, policy: WorkbenchPolicy) {
  const sanitizer = new Sanitizer(policy);
  const tab = sanitizer.detail(value);
  return tab ? { tab, redactions: sanitizer.redactions } : null;
}
