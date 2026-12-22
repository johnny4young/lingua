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

const workerGlobal = typeof self !== 'undefined' ? self : globalThis;
const ctx = workerGlobal as unknown as Worker;

/**
 * Snapshot of the worker's globals BEFORE any user
 * code runs. The variable inspector subtracts this set from the
 * post-execute `Object.getOwnPropertyNames(self)` so only user-
 * declared bindings survive. Anything injected after module load
 * (the AsyncFunction parameters, `prompt`, `readline`) is still
 * caught by the static `INTERNAL_JS_SYMBOLS` list defined in
 * `src/shared/scopeSnapshot.ts`.
 */
const BOOT_TIME_GLOBALS: ReadonlySet<string> = new Set(Object.getOwnPropertyNames(workerGlobal));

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
  const names = Object.getOwnPropertyNames(workerGlobal);
  const variables: ScopeVariable[] = [];
  for (const name of names) {
    if (BOOT_TIME_GLOBALS.has(name)) continue;
    if (INTERNAL_JS_SYMBOLS.has(name)) continue;
    let value: unknown;
    try {
      value = (workerGlobal as unknown as Record<string, unknown>)[name];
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

const DROP_LEAF = Symbol('drop-leaf');
const ABORT_VALUE = Symbol('abort-value');
const MAX_STRUCTURED_FALLBACK_DEPTH = 64;
const MAX_STRUCTURED_FALLBACK_NODES = 100_000;

function isPlainObject(value: object): boolean {
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === null || proto === Object.prototype;
  } catch {
    return false;
  }
}

function setSafeOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

function cloneStandardTypedArray(
  value: ArrayBufferView,
  state: { nodes: number }
): ArrayBufferView | typeof DROP_LEAF | typeof ABORT_VALUE {
  try {
    const typed =
      value instanceof Uint8Array ||
      value instanceof Int8Array ||
      value instanceof Uint8ClampedArray ||
      value instanceof Uint16Array ||
      value instanceof Int16Array ||
      value instanceof Uint32Array ||
      value instanceof Int32Array ||
      value instanceof Float32Array ||
      value instanceof Float64Array ||
      value instanceof BigInt64Array ||
      value instanceof BigUint64Array
        ? value
        : null;
    if (typed === null) return DROP_LEAF;
    const len = typed.length;
    if (len > MAX_STRUCTURED_FALLBACK_NODES - state.nodes) return ABORT_VALUE;
    state.nodes += len;
    if (typed instanceof Uint8Array) return new Uint8Array(typed);
    if (typed instanceof Int8Array) return new Int8Array(typed);
    if (typed instanceof Uint8ClampedArray) return new Uint8ClampedArray(typed);
    if (typed instanceof Uint16Array) return new Uint16Array(typed);
    if (typed instanceof Int16Array) return new Int16Array(typed);
    if (typed instanceof Uint32Array) return new Uint32Array(typed);
    if (typed instanceof Int32Array) return new Int32Array(typed);
    if (typed instanceof Float32Array) return new Float32Array(typed);
    if (typed instanceof Float64Array) return new Float64Array(typed);
    if (typed instanceof BigInt64Array) return new BigInt64Array(typed);
    return new BigUint64Array(typed);
  } catch {
    return DROP_LEAF;
  }
}

function cloneStructuredFallback(
  value: unknown,
  depth: number,
  state: { seen: WeakSet<object>; nodes: number }
): unknown {
  state.nodes += 1;
  if (state.nodes > MAX_STRUCTURED_FALLBACK_NODES) return ABORT_VALUE;

  if (value === null || value === undefined) return value;
  const kind = typeof value;
  if (kind === 'string' || kind === 'boolean' || kind === 'number' || kind === 'bigint') {
    return value;
  }
  if (kind !== 'object') return DROP_LEAF;
  if (depth > MAX_STRUCTURED_FALLBACK_DEPTH) return ABORT_VALUE;

  const obj = value as object;
  if (obj instanceof Date) {
    try {
      return new Date(obj.getTime());
    } catch {
      return DROP_LEAF;
    }
  }
  if (obj instanceof RegExp) {
    try {
      return new RegExp(obj.source, obj.flags);
    } catch {
      return DROP_LEAF;
    }
  }
  if (obj instanceof ArrayBuffer) {
    try {
      const len = obj.byteLength;
      if (len > MAX_STRUCTURED_FALLBACK_NODES - state.nodes) return ABORT_VALUE;
      state.nodes += len;
      return obj.slice(0);
    } catch {
      return DROP_LEAF;
    }
  }
  if (ArrayBuffer.isView(obj)) {
    return cloneStandardTypedArray(obj, state);
  }

  if (state.seen.has(obj)) return ABORT_VALUE;
  state.seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      let len: number;
      try {
        len = obj.length;
      } catch {
        return DROP_LEAF;
      }
      if (len > MAX_STRUCTURED_FALLBACK_NODES - state.nodes) return ABORT_VALUE;
      const out: unknown[] = new Array(len);
      for (let i = 0; i < len; i += 1) {
        let item: unknown;
        try {
          item = obj[i];
        } catch {
          return ABORT_VALUE;
        }
        const next = cloneStructuredFallback(item, depth + 1, state);
        // Abort whole array on uncloneable elements instead of shifting indices.
        if (next === ABORT_VALUE || next === DROP_LEAF) return ABORT_VALUE;
        out[i] = next;
      }
      return out;
    }
    if (obj instanceof Map) {
      let size: number;
      let entries: IterableIterator<[unknown, unknown]>;
      try {
        size = obj.size;
        if (size > MAX_STRUCTURED_FALLBACK_NODES - state.nodes) return ABORT_VALUE;
        entries = obj.entries();
      } catch {
        return DROP_LEAF;
      }
      const out = new Map<unknown, unknown>();
      for (const [k, v] of entries) {
        const nextKey = cloneStructuredFallback(k, depth + 1, state);
        if (nextKey === ABORT_VALUE) return ABORT_VALUE;
        if (nextKey === DROP_LEAF) continue;
        const nextVal = cloneStructuredFallback(v, depth + 1, state);
        if (nextVal === ABORT_VALUE) return ABORT_VALUE;
        if (nextVal === DROP_LEAF) continue;
        out.set(nextKey, nextVal);
      }
      return out;
    }
    if (obj instanceof Set) {
      let size: number;
      let values: IterableIterator<unknown>;
      try {
        size = obj.size;
        if (size > MAX_STRUCTURED_FALLBACK_NODES - state.nodes) return ABORT_VALUE;
        values = obj.values();
      } catch {
        return DROP_LEAF;
      }
      const out = new Set<unknown>();
      for (const item of values) {
        const next = cloneStructuredFallback(item, depth + 1, state);
        if (next === ABORT_VALUE) return ABORT_VALUE;
        if (next !== DROP_LEAF) out.add(next);
      }
      return out;
    }
    if (!isPlainObject(obj)) return DROP_LEAF;

    let keys: string[];
    try {
      keys = Object.keys(obj);
    } catch {
      return DROP_LEAF;
    }
    if (keys.length > MAX_STRUCTURED_FALLBACK_NODES - state.nodes) return ABORT_VALUE;
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      let item: unknown;
      try {
        item = (obj as Record<string, unknown>)[key];
      } catch {
        continue;
      }
      const next = cloneStructuredFallback(item, depth + 1, state);
      if (next === ABORT_VALUE) return ABORT_VALUE;
      if (next === DROP_LEAF) continue;
      setSafeOwnProperty(out, key, next);
    }
    return out;
  } finally {
    state.seen.delete(obj);
  }
}

/**
 * Isolate cycle tracking and node budgets per top-level property (and per
 * `sessionDelta` entry) so one oversized or cyclic user binding cannot starve
 * control metadata or sibling bindings.
 */
function clonePlainObjectEntriesIsolated(
  obj: object,
  ancestors: ReadonlyArray<object>,
  isolateSessionDelta: boolean
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const keys = Object.keys(obj);
  for (const key of keys) {
    let item: unknown;
    try {
      item = (obj as Record<string, unknown>)[key];
    } catch {
      continue;
    }
    if (
      isolateSessionDelta &&
      key === 'sessionDelta' &&
      item !== null &&
      typeof item === 'object' &&
      !Array.isArray(item) &&
      isPlainObject(item)
    ) {
      try {
        setSafeOwnProperty(
          out,
          key,
          clonePlainObjectEntriesIsolated(item, [...ancestors, item], false)
        );
      } catch {
        continue;
      }
      continue;
    }
    const next = cloneStructuredFallback(item, 1, {
      seen: new WeakSet<object>(ancestors),
      nodes: 0,
    });
    if (next === DROP_LEAF || next === ABORT_VALUE) continue;
    setSafeOwnProperty(out, key, next);
  }
  return out;
}

/** Snapshot a worker result with `structuredClone`, falling back per leaf on `DataCloneError`. */
export function safeJsWorkerStructuredResult(value: unknown): unknown {
  try {
    return structuredClone(value);
  } catch {
    // Guard getter/proxy throws so capture failures never break an otherwise-clean run.
    try {
      const cloned =
        value !== null && typeof value === 'object' && !Array.isArray(value) && isPlainObject(value)
          ? clonePlainObjectEntriesIsolated(value, [value], true)
          : cloneStructuredFallback(value, 0, { seen: new WeakSet(), nodes: 0 });
      if (cloned === DROP_LEAF || cloned === ABORT_VALUE) return undefined;
      // Validate postMessage cloneability while returning the current-realm copy.
      structuredClone(cloned);
      return cloned;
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
