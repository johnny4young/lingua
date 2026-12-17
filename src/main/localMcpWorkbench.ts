import { REDACTED, redactSecretsFromCode, redactSecretsFromOutput } from '../shared/ai/explainError';
import { looksSecret } from '../shared/httpEnvironment';
import type {
  LocalMcpConsoleLine,
  LocalMcpNotebookCell,
  LocalMcpRunStatus,
  LocalMcpTabDetail,
  LocalMcpTabKind,
  LocalMcpTabSummary,
} from '../shared/localMcp';

const MAX_TABS = 100;
const MAX_TITLE_CHARS = 200;
const MAX_CONTENT_CHARS = 64 * 1024;
const MAX_CONSOLE_LINES = 200;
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

const TAB_KINDS = new Set<LocalMcpTabKind>(['code', 'notebook', 'sql', 'http', 'utilities']);
const RUN_STATUSES = new Set<LocalMcpRunStatus>(['running', 'success', 'error', 'timeout', 'stopped']);
const CONSOLE_TYPES = new Set<LocalMcpConsoleLine['type']>(['log', 'warn', 'error', 'info', 'result']);

type Record_ = Record<string, unknown>;

const isRecord = (value: unknown): value is Record_ => typeof value === 'object' && value !== null && !Array.isArray(value);
const TRUNCATED = '…[truncated]';
const str = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' ? (value.length > max ? `${value.slice(0, max)}${TRUNCATED}` : value) : undefined;
const PRIVATE_KEY_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const PRIVATE_KEY_END = /-----END [A-Z ]*PRIVATE KEY-----/;
const SECRET_FLAG = /^--?([A-Za-z][\w-]*)$/;

export interface WorkbenchPolicy {
  /** The approved project; file tabs of any other root are withheld. */
  readonly rootId: string;
  readonly isSensitivePath: (relativePath: string) => boolean;
  /** Host path prefixes rewritten in output, such as the project root and the home folder. */
  readonly hostPaths?: ReadonlyArray<{ readonly from: string; readonly to: string }>;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
const int = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;

/** Applies the bounds and the redaction this server promises; counts what it replaced. */
class Sanitizer {
  redactions = 0;

  private readonly hostPaths: ReadonlyArray<{ readonly pattern: RegExp; readonly to: string }>;

  constructor(private readonly policy: WorkbenchPolicy) {
    // Longest first, so the project root wins over the home folder that contains it.
    this.hostPaths = [...(policy.hostPaths ?? [])]
      .filter(entry => entry.from.length > 1)
      .sort((a, b) => b.from.length - a.from.length)
      .map(entry => ({ pattern: new RegExp(escapeRegExp(entry.from), 'g'), to: entry.to }));
  }

  /** Cut to the bound before redacting, and mark the cut after, so a pattern cut short still matches. */
  private clip(value: unknown, max: number, redact: (text: string) => { code: string; redactedCount: number }) {
    if (typeof value !== 'string') return undefined;
    const cut = value.length > max;
    const result = redact(cut ? value.slice(0, max) : value);
    this.redactions += result.redactedCount;
    return cut ? `${result.code}${TRUNCATED}` : result.code;
  }

  code(value: unknown, max: number): string | undefined {
    return this.clip(value, max, redactSecretsFromCode);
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
      if (flag && typeof arg === 'string' && !arg.startsWith('-') && looksSecret(flag[1]!.replace(/-/g, '_'))) {
        this.redactions += 1;
        return REDACTED;
      }
      return this.output(arg, 1_000) ?? '';
    });
  }

  /** Console entries are redacted one by one, so a key printed across entries is masked from BEGIN to END. */
  console(entries: readonly unknown[]): LocalMcpConsoleLine[] {
    let insideKey = false;
    return entries.slice(-MAX_CONSOLE_LINES).flatMap((entry): LocalMcpConsoleLine[] => {
      if (!isRecord(entry) || !CONSOLE_TYPES.has(entry.type as LocalMcpConsoleLine['type'])) return [];
      const raw = typeof entry.text === 'string' ? entry.text : '';
      let text: string;
      if (insideKey) {
        this.redactions += 1;
        text = REDACTED;
        if (PRIVATE_KEY_END.test(raw)) insideKey = false;
      } else {
        if (PRIVATE_KEY_BEGIN.test(raw) && !PRIVATE_KEY_END.test(raw)) insideKey = true;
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

  summary(value: unknown): LocalMcpTabSummary | null {
    if (!isRecord(value)) return null;
    const id = str(value.id, MAX_TITLE_CHARS);
    const title = str(value.title, MAX_TITLE_CHARS);
    const kind = value.kind as LocalMcpTabKind;
    if (!id || title === undefined || !TAB_KINDS.has(kind)) return null;
    const rawFile = str(value.file, 4_096);
    const outside = rawFile !== undefined && value.rootId !== this.policy.rootId;
    const file = outside ? undefined : rawFile;
    const lastRun = isRecord(value.lastRun) && RUN_STATUSES.has(value.lastRun.status as LocalMcpRunStatus)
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
      ...(outside ? { withheld: 'outside-project' as const } : {}),
      ...(!outside && this.sensitive(file, title) ? { withheld: 'sensitive-path' as const } : {}),
    };
  }

  /** Secret-bearing files keep their metadata but never their text. */
  private sensitive(file: string | undefined, title: string): boolean {
    return (file !== undefined && this.policy.isSensitivePath(file)) || this.policy.isSensitivePath(title);
  }

  detail(value: unknown): LocalMcpTabDetail | null {
    const summary = this.summary(value);
    if (!summary || !isRecord(value)) return null;
    // Withheld tabs keep their metadata; their text, input and run never leave main.
    if (summary.withheld) return summary;

    const content = this.code(value.content, MAX_CONTENT_CHARS);
    const cells = Array.isArray(value.notebookCells)
      ? value.notebookCells.slice(0, MAX_CELLS).flatMap((cell): LocalMcpNotebookCell[] => {
          if (!isRecord(cell) || (cell.kind !== 'code' && cell.kind !== 'markdown')) return [];
          const id = str(cell.id, MAX_TITLE_CHARS);
          if (!id) return [];
          const output = this.output(cell.output, MAX_CELL_OUTPUT_CHARS);
          return [
            {
              id,
              kind: cell.kind,
              ...(str(cell.language, 40) ? { language: str(cell.language, 40) } : {}),
              source: this.code(cell.source, MAX_CELL_SOURCE_CHARS) ?? '',
              ...(str(cell.status, 20) ? { status: str(cell.status, 20) } : {}),
              ...(output ? { output } : {}),
            },
          ];
        })
      : undefined;

    let input: LocalMcpTabDetail['input'];
    if (isRecord(value.input)) {
      const stdin = this.output(value.input.stdin, MAX_STDIN_CHARS);
      const args = Array.isArray(value.input.args) ? this.args(value.input.args) : undefined;
      const inputSet = str(value.input.inputSet, MAX_TITLE_CHARS);
      if (stdin || args?.length || inputSet) {
        input = { ...(stdin ? { stdin } : {}), ...(args?.length ? { args } : {}), ...(inputSet ? { inputSet } : {}) };
      }
    }

    let run: LocalMcpTabDetail['run'];
    if (isRecord(value.run) && RUN_STATUSES.has(value.run.status as LocalMcpRunStatus)) {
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
      };
    }

    return {
      ...summary,
      ...(content !== undefined ? { content } : {}),
      ...(cells ? { notebookCells: cells } : {}),
      ...(input ? { input } : {}),
      ...(run ? { run } : {}),
    };
  }
}

/** Bounds and redacts the renderer's tab list. */
export function sanitizeWorkbenchTabs(value: unknown, policy: WorkbenchPolicy) {
  const sanitizer = new Sanitizer(policy);
  const tabs = Array.isArray(value)
    ? value.slice(0, MAX_TABS).flatMap(tab => {
        const summary = sanitizer.summary(tab);
        return summary ? [summary] : [];
      })
    : [];
  return { tabs, truncated: Array.isArray(value) && value.length > MAX_TABS };
}

/** Bounds and redacts one tab's detail; secret-bearing and out-of-project files are withheld. */
export function sanitizeWorkbenchTab(value: unknown, policy: WorkbenchPolicy) {
  const sanitizer = new Sanitizer(policy);
  const tab = sanitizer.detail(value);
  return tab ? { tab, redactions: sanitizer.redactions } : null;
}
