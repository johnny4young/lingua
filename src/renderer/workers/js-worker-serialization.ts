import type { SerializeScopeValueOptions } from '../../shared/scopeSnapshot';
import { MAX_CONSOLE_ENTRIES, MAX_MAGIC_COMMENT_ENTRIES } from '../../shared/runnerLimits';
import { truncateSerialized } from '../runners/limits';
import {
  DEFAULT_SCOPE_DEPTH,
  INTERNAL_JS_SYMBOLS,
  type ScopeSnapshot,
  type ScopeVariable,
  finalizeScopeSnapshot,
  serializeScopeValue,
} from '../../shared/scopeSnapshot';
import {
  type RichOutputPayload,
  type RichOutputTable,
  forceTablePayload,
  serializeRichValue,
} from '../../shared/richOutput';

const ctx = self as unknown as Worker;

/**
 * Snapshot of the worker's globals BEFORE any user
 * code runs. The variable inspector subtracts this set from the
 * post-execute `Object.getOwnPropertyNames(self)` so only user-
 * declared bindings survive. Anything injected after module load
 * (the AsyncFunction parameters, `prompt`, `readline`) is still
 * caught by the static `INTERNAL_JS_SYMBOLS` list defined in
 * `src/shared/scopeSnapshot.ts`.
 */
const BOOT_TIME_GLOBALS: ReadonlySet<string> = new Set(Object.getOwnPropertyNames(self));

/** Override console methods to capture output and send to main thread */
const originalConsole = {
  log: console.log.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
  info: console.info.bind(console),
  // `console.table` becomes a first-class method via
  // the proxy shim. The native worker `console.table` is a no-op in
  // most environments; saving the bound original here keeps parity
  // with the other methods even though we never call it after
  // restoration (worker is single-shot today).
  table: typeof console.table === 'function' ? console.table.bind(console) : undefined,
};

/** Fallback only used for malformed legacy messages without a marker. */
export const JS_WORKER_FALLBACK_RESULT_TRUNCATION_MARKER = '[result truncated]';

export function truncateJsWorkerValue(value: string, marker: string): string {
  return truncateSerialized(value, marker);
}

/**
 * variable-inspector scope capture.
 *
 * Walks `globalThis` keys, filters against the boot-time snapshot
 * + the static internal-symbol list, and serializes each remaining
 * binding via the shared `serializeScopeValue` helper. Returns a
 * payload-bounded `ScopeSnapshot` ready for postMessage.
 *
 * Failure modes are contained — a getter that throws on access is
 * caught inside the per-key loop and emitted as a `kind: 'error'`
 * entry rather than aborting the whole capture.
 */
export function captureJsScope(
  language: string,
  scopeDepth: number | undefined,
  marker: string
): ScopeSnapshot {
  const names = Object.getOwnPropertyNames(self);
  const variables: ScopeVariable[] = [];
  for (const name of names) {
    if (BOOT_TIME_GLOBALS.has(name)) continue;
    if (INTERNAL_JS_SYMBOLS.has(name)) continue;
    let value: unknown;
    try {
      value = (self as unknown as Record<string, unknown>)[name];
    } catch (err) {
      variables.push({
        name,
        value: {
          kind: 'error',
          message: err instanceof Error ? err.message : 'Access error',
        },
      });
      continue;
    }
    try {
      variables.push({
        name,
        value: serializeScopeValue(value, {
          truncate: input => truncateJsWorkerValue(input, marker),
          maxDepth: scopeDepth ?? DEFAULT_SCOPE_DEPTH,
        }),
      });
    } catch (err) {
      variables.push({
        name,
        value: {
          kind: 'error',
          message: err instanceof Error ? err.message : 'Serialization error',
        },
      });
    }
  }
  return finalizeScopeSnapshot(language, variables);
}

export function captureLexicalScope(
  getters: Record<string, () => unknown>,
  scopeDepth: number | undefined,
  marker: string
): ScopeVariable[] {
  const variables: ScopeVariable[] = [];
  for (const [name, getter] of Object.entries(getters)) {
    try {
      variables.push({
        name,
        value: serializeScopeValue(getter(), {
          truncate: input => truncateJsWorkerValue(input, marker),
          maxDepth: scopeDepth ?? DEFAULT_SCOPE_DEPTH,
        }),
      });
    } catch (err) {
      variables.push({
        name,
        value: {
          kind: 'error',
          message: err instanceof Error ? err.message : 'Access error',
        },
      });
    }
  }
  return variables;
}

export function serializeJsWorkerValues(args: unknown[], marker: string): string[] {
  return args.map(arg => {
    if (arg === undefined) return 'undefined';
    if (arg === null) return 'null';
    if (typeof arg === 'string') return truncateJsWorkerValue(arg, marker);
    if (typeof arg === 'function') return `[Function: ${arg.name || 'anonymous'}]`;
    if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
    try {
      // JSON.stringify answers undefined, without throwing, for a symbol or
      // a toJSON that returns undefined.
      return truncateJsWorkerValue(JSON.stringify(arg, null, 2) ?? String(arg), marker);
    } catch {
      return truncateJsWorkerValue(String(arg), marker);
    }
  });
}

const isDropped = (source: unknown, copy: unknown) => copy === undefined && source !== undefined;

/**
 * Copy `value` leaf by leaf, leaving out what `structuredClone` rejects.
 * `copies` keeps shared references and cycles intact.
 */
function cloneShareableLeaves(value: unknown, copies: Map<object, unknown>): unknown {
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (typeof value !== 'object' || value === null) return value;
  if (copies.has(value)) return copies.get(value);
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    copies.set(value, out);
    out.length = value.length;
    value.forEach((item, index) => {
      const copy = cloneShareableLeaves(item, copies);
      // `null`, as JSON does, so the other items keep their index.
      out[index] = isDropped(item, copy) ? null : copy;
    });
    return out;
  }
  if (value instanceof Map) {
    const out = new Map<unknown, unknown>();
    copies.set(value, out);
    for (const [key, item] of value) {
      const keyCopy = cloneShareableLeaves(key, copies);
      const copy = cloneShareableLeaves(item, copies);
      if (!isDropped(key, keyCopy) && !isDropped(item, copy)) out.set(keyCopy, copy);
    }
    return out;
  }
  if (value instanceof Set) {
    const out = new Set<unknown>();
    copies.set(value, out);
    for (const item of value) {
      const copy = cloneShareableLeaves(item, copies);
      if (!isDropped(item, copy)) out.add(copy);
    }
    return out;
  }
  if (Object.prototype.toString.call(value) !== '[object Object]') {
    // Date, RegExp, buffers and errors clone whole; a Promise throws and its owner drops it.
    const copy = structuredClone(value);
    copies.set(value, copy);
    return copy;
  }
  // Class instances become plain data, as `structuredClone` makes them.
  const out: Record<string, unknown> = {};
  copies.set(value, out);
  for (const key of Object.keys(value)) {
    try {
      const item = (value as Record<string, unknown>)[key];
      const copy = cloneShareableLeaves(item, copies);
      if (!isDropped(item, copy)) out[key] = copy;
    } catch {
      // A throwing getter, or a leaf `structuredClone` rejects, drops alone.
    }
  }
  return out;
}

/**
 * Snapshot for the `captureStructuredResult` channel. `structuredClone` is all
 * or nothing, and a notebook cell often declares a function beside its data, so
 * a failed clone falls back to a copy that drops only the leaves it rejects.
 */
export function safeJsWorkerStructuredResult(value: unknown): unknown {
  try {
    return structuredClone(value);
  } catch {
    // An exotic proxy can still throw; a failed capture must not break the run.
    try {
      return cloneShareableLeaves(value, new Map());
    } catch {
      return undefined;
    }
  }
}

/**
 * Produce typed `RichOutputPayload` payloads aligned
 * by index with the legacy `args: string[]` array. The text path stays
 * the canonical fallback; payloads are *additive* on `ConsoleOutput`,
 * never replacing the strings the renderer already paints today.
 */
function serializePayloads(args: unknown[], marker: string, errorStack?: SerializeScopeValueOptions['errorStack']): RichOutputPayload[] {
  return args.map(arg =>
    serializeRichValue(arg, {
      truncate: input => truncateJsWorkerValue(input, marker),
      errorStack,
    })
  );
}

/**
 * `console.table(rows, columns?)` honors a
 * second-arg column-subset list, matching Chrome DevTools behavior.
 * The shim runs over the original `unknown[]`-shaped args, so it has
 * access to the runtime value (not just the stringified preview) and
 * can apply `forceTablePayload` end-to-end.
 *
 * Returns the table payload that should occupy index 0 of the
 * `console.table` payload array. Falls back to a vanilla
 * `forceTablePayload(rows)` when the user passed no column subset, or
 * the requested columns aren't a non-empty subset.
 */
function buildConsoleTablePayload(args: unknown[], errorStack?: SerializeScopeValueOptions['errorStack']): RichOutputTable {
  const [rows, columns] = args;
  const subset =
    Array.isArray(columns) && columns.every(c => typeof c === 'string')
      ? (columns as string[])
      : null;
  const base = forceTablePayload(rows, { errorStack });
  if (!subset || subset.length === 0) return base;
  const indices: number[] = [];
  for (const col of subset) {
    const idx = base.columns.indexOf(col);
    if (idx >= 0) indices.push(idx);
  }
  if (indices.length === 0) return base;
  const filteredColumns = indices.map(i => base.columns[i]!);
  const filteredRows = base.rows.map(row => indices.map(i => row[i]!));
  if (base.truncatedRowCount !== undefined) {
    return {
      kind: 'table',
      columns: filteredColumns,
      rows: filteredRows,
      truncatedRowCount: base.truncatedRowCount,
    };
  }
  return { kind: 'table', columns: filteredColumns, rows: filteredRows };
}

// Allow MAX_CONSOLE_ENTRIES + 1 messages so the runner emits its localized truncation notice once.
const JS_WORKER_CONSOLE_CAP = MAX_CONSOLE_ENTRIES + 1;

export function installJsWorkerConsoleProxy(
  runId: string,
  marker: string,
  callingLine: () => number | undefined,
  sourceMappingEnabled: boolean,
  errorStack?: SerializeScopeValueOptions['errorStack'],
  passOf?: () => number
) {
  let stdoutCount = 0;
  let stderrCount = 0;
  const methods = ['log', 'warn', 'error', 'info'] as const;
  for (const method of methods) {
    const isStderr = method === 'warn' || method === 'error';
    console[method] = (...args: unknown[]) => {
      if (isStderr) {
        if (stderrCount >= JS_WORKER_CONSOLE_CAP) return;
        stderrCount += 1;
      } else {
        if (stdoutCount >= JS_WORKER_CONSOLE_CAP) return;
        stdoutCount += 1;
      }
      const line = sourceMappingEnabled ? callingLine() : undefined;
      const payload = serializePayloads(args, marker, errorStack);
      // Stamp the captured source line onto each
      // payload as `origin.line` so the renderer-side
      // `<OutputLineBadge>` can render a chip without re-deriving the
      // line from the top-level `line` field. The main-thread runner
      // passes `sourceMappingEnabled=false` when the user disables the
      // Settings master toggle, so the worker skips stack capture and
      // does not leak origin metadata into history capsules.
      if (typeof line === 'number' && line > 0 && payload) {
        for (const p of payload) {
          if (p && typeof p === 'object' && !p.origin) {
            (p as { origin?: { line: number } }).origin = { line };
          }
        }
      }
      ctx.postMessage({
        type: 'console',
        runId,
        method,
        args: serializeJsWorkerValues(args, marker),
        payload,
        line,
        ...(passOf ? { pass: passOf() } : {}),
      });
    };
  }

  // `console.table(rows, columns?)` shim. Routes to
  // a `log` console entry (matches Chrome DevTools behavior) but
  // overrides the payload[0] with a forced `RichOutputTable`, honoring
  // the optional column-subset second argument.
  //
  // Two edge cases worth noting:
  //   - The `columns` argument is consumed by `buildConsoleTablePayload`
  //     and intentionally NOT emitted as a separate payload (it would
  //     surface to the renderer as a meaningless `ScopeValueArray` of
  //     the column names and break the args ↔ payload 1:1 invariant).
  //   - `console.table()` with no arguments emits a single empty-table
  //     entry rather than `Table(1×1)` over an undefined cell.
  (console as { table?: (...a: unknown[]) => void }).table = (...args: unknown[]) => {
    if (stdoutCount >= JS_WORKER_CONSOLE_CAP) return;
    stdoutCount += 1;
    const line = sourceMappingEnabled ? callingLine() : undefined;
    // Mirror the per-method `origin.line`
    // stamp from `createConsoleProxy` (lines 282-292) so the
    // `console.table` shim's table payload also carries an origin.
    // Without this, `console.table([...])` rows never render the
    // `<OutputLineBadge>` chip even when the source line is known.
    // Stamp respects the same `sourceMappingEnabled` gate.
    const stampTableOrigin = (payload: RichOutputPayload) => {
      if (
        sourceMappingEnabled &&
        typeof line === 'number' &&
        line > 0 &&
        payload &&
        typeof payload === 'object' &&
        !payload.origin
      ) {
        (payload as { origin?: { line: number } }).origin = { line };
      }
    };
    if (args.length === 0) {
      const emptyTable: RichOutputPayload = {
        kind: 'table',
        columns: [],
        rows: [],
      } as RichOutputPayload;
      stampTableOrigin(emptyTable);
      ctx.postMessage({
        type: 'console',
        runId,
        method: 'log',
        args: ['Table(0×0)'],
        payload: [emptyTable],
        line,
        ...(passOf ? { pass: passOf() } : {}),
        consoleTableInvoked: true,
      });
      return;
    }
    const tablePayload = buildConsoleTablePayload(args, errorStack);
    const rowCount = tablePayload.rows.length + (tablePayload.truncatedRowCount ?? 0);
    // The optional `columns` subset argument is consumed by
    // `buildConsoleTablePayload`; do not echo it into the fallback
    // text, or the legacy path renders `Table(...) ["col"]`.
    const textArgs = [`Table(${rowCount}×${tablePayload.columns.length})`];
    stampTableOrigin(tablePayload);
    // Only the table payload occupies the payload array.
    const payloads: RichOutputPayload[] = [tablePayload];
    ctx.postMessage({
      type: 'console',
      runId,
      method: 'log',
      args: textArgs,
      payload: payloads,
      line,
      ...(passOf ? { pass: passOf() } : {}),
      // `console.table` adoption signal — surfaced as a separate
      // `runtime.console_table_called` telemetry event by the runner
      // when it sees this flag (the worker is renderer-blind).
      consoleTableInvoked: true,
    });
  };
}

export function restoreJsWorkerConsole() {
  console.log = originalConsole.log;
  console.warn = originalConsole.warn;
  console.error = originalConsole.error;
  console.info = originalConsole.info;
  if (originalConsole.table) {
    console.table = originalConsole.table;
  } else {
    delete (console as { table?: unknown }).table;
  }
}

interface SerializedMagicComment {
  value: string;
  pass: number | undefined;
  isError: boolean;
  error?: unknown;
}

/** Caps per-run magic-comment IPC volume while preserving eagerly-snapshotted latest values per line. */
export function createJsWorkerMagicCommentEmitter(
  postMessage: (message: Record<string, unknown>) => void,
  runId: string,
  marker: string,
  parseError: (error: unknown) => unknown,
  passOf?: () => number
) {
  let count = 0;
  const overflowByLine = new Map<number, SerializedMagicComment>();
  // Per line: passes answered on, as the inline answer counts them (per distinct pass, else per emission), and the last pass.
  const passesByLine = new Map<number, [number, number | undefined]>();

  const post = (line: number, entry: SerializedMagicComment, total?: number) => {
    postMessage({
      type: 'magic-comment',
      runId,
      line,
      value: entry.value,
      ...(entry.pass !== undefined ? { pass: entry.pass } : {}),
      ...(total !== undefined ? { passes: total } : {}),
      ...(entry.isError ? { isError: true, error: entry.error } : {}),
    });
  };

  const emit = (line: number, value: unknown): unknown => {
    const pass = passOf ? passOf() : undefined;
    let serialized: string;
    try {
      serialized = serializeJsWorkerValues([value], marker)[0]!;
    } catch {
      serialized = truncateJsWorkerValue(String(value), marker);
    }
    const entry: SerializedMagicComment =
      value instanceof Error
        ? { value: serialized, pass, isError: true, error: parseError(value) }
        : { value: serialized, pass, isError: false };
    const seen = passesByLine.get(line);
    if (!seen) passesByLine.set(line, [1, pass]);
    else if (pass === undefined || pass !== seen[1]) [seen[0], seen[1]] = [seen[0] + 1, pass];
    if (count < MAX_MAGIC_COMMENT_ENTRIES) {
      count += 1;
      post(line, entry);
    } else {
      overflowByLine.set(line, entry);
    }
    return value;
  };

  const flush = () => {
    if (overflowByLine.size === 0) return;
    const pending = [...overflowByLine.entries()];
    overflowByLine.clear();
    for (const [line, entry] of pending) {
      post(line, entry, passesByLine.get(line)?.[0]);
    }
  };

  return { emit, flush };
}
