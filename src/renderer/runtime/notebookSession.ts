/**
 * Runner-owned notebook session manager.
 *
 * Per-tab session that keeps a long-lived sandbox object so cell N
 * can read variables declared in cells 1..N-1 WITHOUT polluting
 * the worker's `globalThis`. The 2026-05-20 research triage
 * explicitly rejected raw `globalThis.eval()`
 * because it would bypass the runner instrumentation, timeout,
 * debugger, console, and stop contracts that already exist.
 *
 * Architecture (structured sandbox delta):
 *
 *   1. The session manager allocates one `NotebookSessionState` per
 *      `tabId`. The state holds a sandbox object (string → serializable
 *      value map), a `constKeys` set preserving `const` immutability,
 *      and an in-flight flag.
 *   2. Each cell run composes a JavaScript source via
 *      `composeNotebookCellSource` that:
 *      - Wraps the user's cell code in `(async () => { ... })()`.
 *      - Captures built-in constructors outside the user `try` block so
 *        user shadowing never triggers TDZ on pull-ins.
 *      - Pre-injects `const NAME = ...;` or `let NAME = ...;` for every
 *        existing sandbox key and registers live end-of-cell closures.
 *      - Registers live capture closures for top-level declarations and
 *        invokes them in `finally` so post-loop/post-mutation/pre-throw
 *        values are captured accurately.
 *      - Captures `console.log` / `.error` into stdout / stderr buffers.
 *      - Resolves to `{ stdout, stderr, sessionDelta, declaredConst, declaredMutable, thrown }`.
 *   3. The renderer reads `result.structuredResult.sessionDelta`,
 *      preserves supported structured types (`Date`, `Map`, `Set`,
 *      `RegExp`, `ArrayBuffer`, TypedArrays, `BigInt`, `NaN`, `Infinity`,
 *      `-0`, `undefined`, arrays, plain objects), filters unchanged
 *      inherited keys, and merges updates into the per-tab sandbox.
 *   4. Tab close + language change call `dispose(tabId)` which drops
 *      the sandbox and `constKeys` so the next session starts clean.
 *
 * The composed source runs through `runnerManager.execute` with the
 * existing JS / TS worker pipeline — so all timeout
 * presets + hardening apply unchanged.
 */

// acorn parses the cell body for the cross-cell rewriter. Static import
// on purpose: the renderer already ships acorn for the debugger and the
// dependency detector, so the notebook chunk reaches it for free. It
// replaces a lazy `import('typescript')` that pulled the ~0.9 MB gzip
// compiler on EVERY cell run, JavaScript cells included.
import { parse } from 'acorn';
import type { Program as AcornProgram } from 'acorn';
import { forEachPatternName } from './instrumentAst';
import { loadEsbuild } from '../runners/esbuildLoader';
import { runnerManager } from '../runners';
import { executeQuery, getDuckDbDataGeneration, type DuckDbExecuteOutcome } from './duckdbClient';
import { executeCrossSourceCellQuery } from './sqlCrossSourceClient';
import {
  claimNotebookRunner,
  notebookCellRunnerKey,
  type NotebookRunnerKey,
} from '../stores/notebookRunnerLockStore';
import {
  isValidNotebookOutputVar,
  MAX_ANSWERS_PER_CELL,
  MAX_ANSWER_TEXT_LENGTH,
  NOTEBOOK_CELL_LANGUAGES,
  type NotebookCellLanguage,
  type NotebookLineAnswerV1,
} from '../../shared/notebook';
import { JS_WORKER_USER_SOURCE, createSourcePositionMapper } from '../../shared/sourcePosition';
import {
  NOTEBOOK_ANSWER_FN,
  capAnswerText,
  instrumentJsAnswers,
  jsAnswers,
  pythonAnswers,
  sqlAnswerTarget,
  sqlCellEffects,
  sqlErrorLine,
  type SqlCellEffects,
  type SqlMadeRelation,
  type NotebookJsAnswerCapture,
  type SqlAnswerTarget,
} from './notebookAnswers';
import { pythonMadeNames } from '../utils/notebookVarFlow';

// ---------------------------------------------------------------------------
// Closed enums
// ---------------------------------------------------------------------------

/**
 * Per-cell run outcome bucket used by the telemetry event + the
 * status pill in the cell row. Mirrored on update-server with a
 * 3-way parity test cross-importing this canonical tuple.
 */
export const NOTEBOOK_CELL_STATUSES = ['ok', 'error', 'stopped'] as const;
export type NotebookCellStatus = (typeof NOTEBOOK_CELL_STATUSES)[number];

/**
 * Closed-enum reject reasons surfaced when the manager refuses to
 * run a cell. The UI maps each code to a localized hint via
 * `notebook.notice.<reason>` i18n keys.
 */
export const NOTEBOOK_SESSION_REJECT_REASONS = [
  'language-not-supported',
  'session-disposed',
  'concurrent-run',
  'runtime-busy',
] as const;
export type NotebookSessionRejectReason =
  (typeof NOTEBOOK_SESSION_REJECT_REASONS)[number];

/**
 * Code-cell run gate. JavaScript runs directly; TypeScript
 * is type-stripped to JavaScript by esbuild — the same
 * transpiler the TypeScript runner uses — and then runs through the
 * identical `'javascript'` worker pipeline, so
 * cross-cell sharing, timeouts, and the structured-result channel all
 * apply unchanged. Python  runs through the existing
 * Python runner (web Pyodide / desktop native) but INDEPENDENTLY per
 * cell — it does NOT join the JS composed-source + serialized-sandbox
 * cross-cell channel (that channel only round-trips JS values). True
 * cross-cell Python state needs a persistent interpreter and stays a
 * separate future work. SQL  runs through the shared DuckDB-WASM
 * engine (`executeQuery`); its result set is emitted as a JSON-array
 * stdout entry that the rich-output layer renders as a table. It also
 * sits outside the JS sandbox channel, but — because the DuckDB engine is
 * a renderer-wide singleton — SQL cells DO share table state with each
 * other and with the SQL workspace through the shared connection.
 */
export const NOTEBOOK_RUNNABLE_LANGUAGES: ReadonlySet<NotebookCellLanguage> =
  new Set(['javascript', 'typescript', 'python', 'sql']);

export function isNotebookRunnableLanguage(
  language: NotebookCellLanguage
): boolean {
  return NOTEBOOK_RUNNABLE_LANGUAGES.has(language);
}

// ---------------------------------------------------------------------------
// Caps
// ---------------------------------------------------------------------------

/** Hard cap per output text length. Mirrors `MAX_OUTPUT_TEXT_LENGTH` in the
 * schema so a cell run can't produce a single output bigger than what
 * `parseNotebook` allows on rehydrate. */
export const MAX_NOTEBOOK_CELL_OUTPUT_TEXT_LENGTH = 16 * 1024;

/** Hard cap on total outputs per cell run. */
export const MAX_NOTEBOOK_CELL_OUTPUTS = 50;

/** Hard cap on the number of sandbox keys that survive cross-cell. Bounds
 * the cost of the pull-in injection step + the JSON serialization of the
 * delta. */
export const MAX_NOTEBOOK_SANDBOX_KEYS = 128;

/** Maximum rows exposed when a SQL cell binds `outputVar` for downstream JS/TS/Python cells. */
export const MAX_NOTEBOOK_SQL_CROSS_CELL_ROWS = 1000;

function normalizeSqlCellValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'bigint') {
    const asNum = Number(value);
    return Number.isSafeInteger(asNum) ? asNum : value.toString();
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (value instanceof Uint8Array) {
    return Array.from(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeSqlCellValue(item));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = normalizeSqlCellValue(v);
    }
    return out;
  }
  return String(value);
}

/**
 * Convert DuckDB result rows into bounded JSON-safe plain objects so a named
 * SQL `outputVar` round-trips cleanly into both JS/TS (`session.sandbox`) and
 * Python (`scopeId` JSON preamble) without choking on `BigInt` or `NaN`.
 */
export function normalizeSqlRowsForCrossCell(
  rows: ReadonlyArray<Record<string, unknown>>
): Array<Record<string, unknown>> {
  return rows.slice(0, MAX_NOTEBOOK_SQL_CROSS_CELL_ROWS).map((row) => {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(row)) {
      out[key] = normalizeSqlCellValue(val);
    }
    return out;
  });
}

/**
 * Serialize as many leading rows as fit under the per-output text cap while
 * keeping the payload **valid JSON** so the rich-output layer
 * (`tableFromOutputText`) can `JSON.parse` it into a table. Slicing the
 * serialized string to fit the cap corrupts the JSON and makes the table
 * silently disappear, so we drop whole rows instead. Rows are homogeneous, so
 * the average serialized size gives a close first estimate; the two bounded
 * correction loops make the fit exact. `shownRows` is how many rows the
 * returned JSON actually contains (0 → `[]`, when even one row exceeds the
 * cap). Callers compare it against the full `rowCount` to decide whether a
 * truncation note is needed.
 */
function stringifySqlRows(rows: ReadonlyArray<Record<string, unknown>>): string {
  return JSON.stringify(rows, (_key, val: unknown) => {
    if (typeof val === 'bigint') {
      const asNum = Number(val);
      return Number.isSafeInteger(asNum) ? asNum : val.toString();
    }
    return val;
  });
}

export function serializeRowsWithinCap(rows: Array<Record<string, unknown>>): {
  text: string;
  shownRows: number;
} {
  const full = stringifySqlRows(rows);
  if (full.length <= MAX_NOTEBOOK_CELL_OUTPUT_TEXT_LENGTH) {
    return { text: full, shownRows: rows.length };
  }
  const avgPerRow = full.length / rows.length;
  let count = Math.min(
    rows.length,
    Math.max(0, Math.floor(MAX_NOTEBOOK_CELL_OUTPUT_TEXT_LENGTH / avgPerRow))
  );
  // Shrink while the estimate is still over the cap.
  while (
    count > 0 &&
    stringifySqlRows(rows.slice(0, count)).length >
      MAX_NOTEBOOK_CELL_OUTPUT_TEXT_LENGTH
  ) {
    count -= 1;
  }
  // Grow while the next row still fits (the estimate can be conservative).
  while (
    count < rows.length &&
    stringifySqlRows(rows.slice(0, count + 1)).length <=
      MAX_NOTEBOOK_CELL_OUTPUT_TEXT_LENGTH
  ) {
    count += 1;
  }
  return { text: stringifySqlRows(rows.slice(0, count)), shownRows: count };
}

// ---------------------------------------------------------------------------
// Composed-source helpers
// ---------------------------------------------------------------------------

/**
 * Parse a cell body.
 *
 * The composed source is the BODY of an `AsyncFunction`, so top-level
 * `await`, `return` and `using` are legal there. `sourceType: 'module'`
 * accepts all three — script mode rejects a top-level `using` — and
 * parses strict, matching the composed body's `"use strict"`. `import` /
 * `export` still parse here but fail when the cell runs, as they always
 * did.
 *
 * Returns `null` on a syntax error instead of throwing. The previous
 * implementation read `parseDiagnostics` off the returned SourceFile, a
 * property the TypeScript typings never exposed; acorn simply throws,
 * so the intent no longer needs an undocumented field to express it.
 */
function parseCellBody(source: string): AcornProgram | null {
  try {
    return parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
    });
  } catch {
    return null;
  }
}

/**
 * Outcome of type-stripping a TypeScript cell. `js` is
 * the emitted JavaScript on success; `message` carries a human-readable
 * compiler diagnostic (with a `line:col` suffix) when the cell
 * has a syntax error, so the cell surfaces a precise message instead of
 * a generic failure.
 */
/** The narrow shape this module reads off an esbuild TransformFailure. */
interface EsbuildTransformError {
  readonly text: string;
  readonly location: {
    readonly line: number;
    readonly column: number;
  } | null;
}

export type NotebookTranspileResult =
  /** `map` is esbuild's source map from `js` back to the TypeScript cell. */
  | { readonly ok: true; readonly js: string; readonly map?: string }
  | { readonly ok: false; readonly message: string; readonly line: number | null };

/**
 * type-strip a TypeScript cell to JavaScript so it runs
 * through the JS worker pipeline. Uses the same esbuild the TypeScript
 * runner already loads, so the product carries ONE transpiler instead
 * of a second compiler for this path alone.
 *
 * `loader: 'ts'` mirrors the old `fileName: 'notebook-cell.ts'`: angle
 * bracket casts stay legal and JSX stays out, which is what a cell
 * whose sandbox has no React runtime wants. No `format` is set, so the
 * output keeps the input's module shape the way `module: Preserve`
 * did. `enum` / `namespace` still emit a serializable runtime value
 * that the cross-cell rewriter captures — the reason strip-only
 * transpilers were rejected for this path.
 *
 * esbuild does NOT type-check; the reported errors are parser-level
 * syntax errors only. We surface the first one and
 * leave a clean cell unchanged. The emitted JS then flows through the
 * existing rewriter + `composeNotebookCellSource` untouched, so a TS
 * cell shares declarations cross-cell exactly like a JS cell.
 */
export async function transpileTypescriptCell(
  source: string
): Promise<NotebookTranspileResult> {
  const esbuild = await loadEsbuild();
  try {
    const result = await esbuild.transform(source, {
      loader: 'ts',
      target: 'es2022',
      sourcefile: 'notebook-cell.ts',
      sourcemap: 'external',
    });
    return { ok: true, js: result.code, ...(result.map ? { map: result.map } : {}) };
  } catch (err) {
    const failure = err as {
      errors?: ReadonlyArray<EsbuildTransformError>;
    };
    const firstError = failure.errors?.[0];
    if (firstError === undefined) throw err;
    let position = '';
    let line: number | null = null;
    if (firstError.location !== null && firstError.location !== undefined) {
      // esbuild lines are already 1-based; its columns are not. Display
      // both 1-based, mirroring how editors report TS errors.
      line = firstError.location.line;
      position = ` (${line}:${firstError.location.column + 1})`;
    }
    return { ok: false, message: `TypeScript: ${firstError.text}${position}`, line };
  }
}

function isConstDeclarationKind(kind: string): boolean {
  return kind === 'const' || kind === 'using' || kind === 'await using';
}

/** Register live `finally` capture closures on each top-level declaration's own line. */
export async function rewriteTopLevelDeclarationsForSession(
  source: string
): Promise<string> {
  // Do not splice into broken input: the user's original syntax error is
  // clearer than a secondary error from a best-effort insert.
  const program = parseCellBody(source);
  if (program === null) return source;
  const inserts: Array<{ end: number; names: string[]; isConst: boolean }> = [];
  for (const statement of program.body) {
    const names: string[] = [];
    let isConst = false;
    if (statement.type === 'VariableDeclaration') {
      isConst = isConstDeclarationKind(statement.kind);
      for (const declaration of statement.declarations) {
        forEachPatternName(declaration.id, (name) => {
          if (isValidSandboxKey(name)) names.push(name);
        });
      }
    } else if (
      (statement.type === 'FunctionDeclaration' ||
        statement.type === 'ClassDeclaration') &&
      statement.id !== null &&
      isValidSandboxKey(statement.id.name)
    ) {
      names.push(statement.id.name);
    }
    if (names.length > 0) {
      inserts.push({ end: statement.end, names, isConst });
    }
  }
  if (inserts.length === 0) return source;
  // Splice descending so earlier end offsets stay valid as we insert.
  let out = source;
  for (let i = inserts.length - 1; i >= 0; i -= 1) {
    const insert = inserts[i]!;
    const declList = insert.isConst
      ? '__notebook_declared_const'
      : '__notebook_declared_mutable';
    const pushes = insert.names
      .map(
        (name) =>
          `__notebook_capture_fns.push(() => { try { _sessionDelta.${name} = ${name}; ${declList}.push(${JSON.stringify(name)}); } catch {} });`
      )
      .join(' ');
    // Leading semicolon handles semicolon-less declarations (`const a = 1`) on the same line.
    out = `${out.slice(0, insert.end)};${pushes}${out.slice(insert.end)}`;
  }
  return out;
}

function collectTopLevelDeclarationKinds(source: string): {
  constNames: Set<string>;
  mutableNames: Set<string>;
} {
  const constNames = new Set<string>();
  const mutableNames = new Set<string>();
  const program = parseCellBody(source);
  if (program === null) return { constNames, mutableNames };
  for (const statement of program.body) {
    if (statement.type === 'VariableDeclaration') {
      const target = isConstDeclarationKind(statement.kind) ? constNames : mutableNames;
      for (const declaration of statement.declarations) {
        forEachPatternName(declaration.id, (name) => target.add(name));
      }
    } else if (
      (statement.type === 'FunctionDeclaration' ||
        statement.type === 'ClassDeclaration') &&
      statement.id !== null
    ) {
      mutableNames.add(statement.id.name);
    }
  }
  return { constNames, mutableNames };
}

/**
 * Collect the names a cell's TOP-LEVEL statements declare (variables —
 * initialized or not — plus function and class declarations) so pull-ins
 * skip keys the cell itself re-declares.
 */
export async function collectTopLevelDeclaredNames(
  source: string
): Promise<ReadonlySet<string>> {
  const { constNames, mutableNames } = collectTopLevelDeclarationKinds(source);
  return new Set([...constNames, ...mutableNames]);
}

// ---------------------------------------------------------------------------
// Structured sandbox value helpers (strict parity: cloner, equality, emitter)
// ---------------------------------------------------------------------------

const MAX_SANDBOX_DEPTH = 64;
const MAX_SANDBOX_NODES = 100_000;
const DROP_LEAF = Symbol('drop-leaf');
const ABORT_VALUE = Symbol('abort-value');

type SupportedTypedArray =
  | Uint8Array
  | Int8Array
  | Uint8ClampedArray
  | Uint16Array
  | Int16Array
  | Uint32Array
  | Int32Array
  | Float32Array
  | Float64Array
  | BigInt64Array
  | BigUint64Array;

type SupportedTypedArrayName =
  | 'Uint8Array'
  | 'Int8Array'
  | 'Uint8ClampedArray'
  | 'Uint16Array'
  | 'Int16Array'
  | 'Uint32Array'
  | 'Int32Array'
  | 'Float32Array'
  | 'Float64Array'
  | 'BigInt64Array'
  | 'BigUint64Array';

function isValidSandboxKey(key: string): boolean {
  return /^[A-Za-z_$][\w$]*$/.test(key) && key !== '__proto__';
}

function isPlainObject(value: object): boolean {
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === null || proto === Object.prototype;
  } catch {
    return false;
  }
}

function getSupportedTypedArrayName(value: unknown): SupportedTypedArrayName | null {
  // Require a real internal view slot so `Object.create(Uint8Array.prototype)` is rejected.
  if (!ArrayBuffer.isView(value)) return null;
  if (value instanceof Uint8Array) return 'Uint8Array';
  if (value instanceof Int8Array) return 'Int8Array';
  if (value instanceof Uint8ClampedArray) return 'Uint8ClampedArray';
  if (value instanceof Uint16Array) return 'Uint16Array';
  if (value instanceof Int16Array) return 'Int16Array';
  if (value instanceof Uint32Array) return 'Uint32Array';
  if (value instanceof Int32Array) return 'Int32Array';
  if (value instanceof Float32Array) return 'Float32Array';
  if (value instanceof Float64Array) return 'Float64Array';
  if (value instanceof BigInt64Array) return 'BigInt64Array';
  if (value instanceof BigUint64Array) return 'BigUint64Array';
  return null;
}

function cloneSupportedTypedArray(value: SupportedTypedArray): SupportedTypedArray | typeof DROP_LEAF {
  try {
    if (value instanceof Uint8Array) return new Uint8Array(value);
    if (value instanceof Int8Array) return new Int8Array(value);
    if (value instanceof Uint8ClampedArray) return new Uint8ClampedArray(value);
    if (value instanceof Uint16Array) return new Uint16Array(value);
    if (value instanceof Int16Array) return new Int16Array(value);
    if (value instanceof Uint32Array) return new Uint32Array(value);
    if (value instanceof Int32Array) return new Int32Array(value);
    if (value instanceof Float32Array) return new Float32Array(value);
    if (value instanceof Float64Array) return new Float64Array(value);
    if (value instanceof BigInt64Array) return new BigInt64Array(value);
    return new BigUint64Array(value);
  } catch {
    return DROP_LEAF;
  }
}

function escapeJsStringLiteral(value: string): string {
  return JSON.stringify(value)
    .replace(/\u2028/gu, '\\u2028')
    .replace(/\u2029/gu, '\\u2029');
}

function serializeNumberLiteral(value: number): string {
  if (Number.isNaN(value)) return '0/0';
  if (value === Infinity) return '1/0';
  if (value === -Infinity) return '-1/0';
  if (Object.is(value, -0)) return '-0';
  return String(value);
}

function serializePullInValueInner(
  value: unknown,
  neededIntrinsics: Set<string>,
  seen: WeakSet<object>,
  depth: number,
  state: { nodes: number }
): string | null {
  state.nodes += 1;
  if (state.nodes > MAX_SANDBOX_NODES) return null;

  if (value === null) return 'null';
  if (value === undefined) return 'void 0';
  const kind = typeof value;
  if (kind === 'boolean') return value ? 'true' : 'false';
  if (kind === 'string') return escapeJsStringLiteral(value as string);
  if (kind === 'number') return serializeNumberLiteral(value as number);
  if (kind === 'bigint') return `${value}n`;
  if (kind !== 'object') return null;

  if (depth > MAX_SANDBOX_DEPTH) return null;

  const obj = value as object;
  if (obj instanceof Date) {
    try {
      const ms = obj.getTime();
      neededIntrinsics.add('Date');
      return Number.isNaN(ms) ? 'new __nb_Date(0/0)' : `new __nb_Date(${ms})`;
    } catch {
      return null;
    }
  }
  if (obj instanceof RegExp) {
    try {
      const src = obj.source;
      const flags = obj.flags;
      neededIntrinsics.add('RegExp');
      return `new __nb_RegExp(${escapeJsStringLiteral(src)},${escapeJsStringLiteral(flags)})`;
    } catch {
      return null;
    }
  }
  if (obj instanceof ArrayBuffer) {
    try {
      const byteLen = obj.byteLength;
      if (byteLen > MAX_SANDBOX_NODES - state.nodes) return null;
      state.nodes += byteLen;
      const bytes = new Uint8Array(obj);
      neededIntrinsics.add('Uint8Array');
      const parts: string[] = [];
      for (let i = 0; i < bytes.length; i += 1) {
        parts.push(String(bytes[i]!));
      }
      return `new __nb_Uint8Array([${parts.join(',')}]).buffer`;
    } catch {
      return null;
    }
  }
  const taName = getSupportedTypedArrayName(obj);
  if (taName !== null) {
    try {
      const ta = obj as SupportedTypedArray;
      const taLen = ta.length;
      if (taLen > MAX_SANDBOX_NODES - state.nodes) return null;
      state.nodes += taLen;
      neededIntrinsics.add(taName);
      const parts: string[] = [];
      if (ta instanceof BigInt64Array || ta instanceof BigUint64Array) {
        for (let i = 0; i < taLen; i += 1) {
          parts.push(`${ta[i]!}n`);
        }
      } else {
        for (let i = 0; i < taLen; i += 1) {
          parts.push(serializeNumberLiteral(ta[i]!));
        }
      }
      return `new __nb_${taName}([${parts.join(',')}])`;
    } catch {
      return null;
    }
  }

  if (seen.has(obj)) return null;
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      let len: number;
      try {
        len = obj.length;
      } catch {
        return null;
      }
      if (len > MAX_SANDBOX_NODES - state.nodes) return null;
      const parts: string[] = [];
      for (let i = 0; i < len; i += 1) {
        let item: unknown;
        try {
          item = obj[i];
        } catch {
          return null;
        }
        const part = serializePullInValueInner(item, neededIntrinsics, seen, depth + 1, state);
        if (part === null) return null;
        parts.push(part);
      }
      return `[${parts.join(',')}]`;
    }
    if (obj instanceof Map) {
      let size: number;
      let iter: IterableIterator<[unknown, unknown]>;
      try {
        size = obj.size;
        if (size > MAX_SANDBOX_NODES - state.nodes) return null;
        iter = obj.entries();
      } catch {
        return null;
      }
      neededIntrinsics.add('Map');
      const entries: string[] = [];
      for (const [k, v] of iter) {
        const sk = serializePullInValueInner(k, neededIntrinsics, seen, depth + 1, state);
        const sv = serializePullInValueInner(v, neededIntrinsics, seen, depth + 1, state);
        if (sk === null || sv === null) return null;
        entries.push(`[${sk},${sv}]`);
      }
      return `new __nb_Map([${entries.join(',')}])`;
    }
    if (obj instanceof Set) {
      let size: number;
      let iter: IterableIterator<unknown>;
      try {
        size = obj.size;
        if (size > MAX_SANDBOX_NODES - state.nodes) return null;
        iter = obj.values();
      } catch {
        return null;
      }
      neededIntrinsics.add('Set');
      const items: string[] = [];
      for (const item of iter) {
        const si = serializePullInValueInner(item, neededIntrinsics, seen, depth + 1, state);
        if (si === null) return null;
        items.push(si);
      }
      return `new __nb_Set([${items.join(',')}])`;
    }
    if (!isPlainObject(obj)) return null;

    let keys: string[];
    try {
      keys = Object.keys(obj);
    } catch {
      return null;
    }
    if (keys.length > MAX_SANDBOX_NODES - state.nodes) return null;
    const props: string[] = [];
    for (const key of keys) {
      let item: unknown;
      try {
        item = (obj as Record<string, unknown>)[key];
      } catch {
        return null;
      }
      const sv = serializePullInValueInner(item, neededIntrinsics, seen, depth + 1, state);
      if (sv === null) return null;
      // Computed property avoids triggering Object.prototype.__proto__ setter.
      const propKey = key === '__proto__' ? '["__proto__"]' : escapeJsStringLiteral(key);
      props.push(`${propKey}:${sv}`);
    }
    return `{${props.join(',')}}`;
  } finally {
    seen.delete(obj);
  }
}

function serializePullInValue(
  value: unknown,
  neededIntrinsics: Set<string>
): string | null {
  const keyIntrinsics = new Set<string>();
  const literal = serializePullInValueInner(
    value,
    keyIntrinsics,
    new WeakSet(),
    0,
    { nodes: 0 }
  );
  if (literal === null) return null;
  for (const name of keyIntrinsics) neededIntrinsics.add(name);
  return literal;
}

function cloneSandboxValue(
  value: unknown,
  depth: number,
  state: { seen: WeakSet<object>; nodes: number }
): unknown {
  state.nodes += 1;
  if (state.nodes > MAX_SANDBOX_NODES) return ABORT_VALUE;

  if (value === null || value === undefined) return value;
  const kind = typeof value;
  if (kind === 'boolean' || kind === 'string' || kind === 'number' || kind === 'bigint') {
    return value;
  }
  if (kind !== 'object') return DROP_LEAF;
  if (depth > MAX_SANDBOX_DEPTH) return ABORT_VALUE;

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
      const byteLen = obj.byteLength;
      if (byteLen > MAX_SANDBOX_NODES - state.nodes) return ABORT_VALUE;
      state.nodes += byteLen;
      return obj.slice(0);
    } catch {
      return DROP_LEAF;
    }
  }
  const taName = getSupportedTypedArrayName(obj);
  if (taName !== null) {
    try {
      const ta = obj as SupportedTypedArray;
      const taLen = ta.length;
      if (taLen > MAX_SANDBOX_NODES - state.nodes) return ABORT_VALUE;
      state.nodes += taLen;
      return cloneSupportedTypedArray(ta);
    } catch {
      return DROP_LEAF;
    }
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
      if (len > MAX_SANDBOX_NODES - state.nodes) return ABORT_VALUE;
      const out: unknown[] = new Array(len);
      for (let i = 0; i < len; i += 1) {
        let item: unknown;
        try {
          item = obj[i];
        } catch {
          return ABORT_VALUE;
        }
        const next = cloneSandboxValue(item, depth + 1, state);
        // Abort whole array on uncloneable elements instead of shifting indices.
        if (next === ABORT_VALUE || next === DROP_LEAF) return ABORT_VALUE;
        out[i] = next;
      }
      return out;
    }
    if (obj instanceof Map) {
      let size: number;
      let iter: IterableIterator<[unknown, unknown]>;
      try {
        size = obj.size;
        if (size > MAX_SANDBOX_NODES - state.nodes) return ABORT_VALUE;
        iter = obj.entries();
      } catch {
        return DROP_LEAF;
      }
      const out = new Map<unknown, unknown>();
      for (const [k, v] of iter) {
        const nextKey = cloneSandboxValue(k, depth + 1, state);
        if (nextKey === ABORT_VALUE) return ABORT_VALUE;
        if (nextKey === DROP_LEAF) continue;
        const nextVal = cloneSandboxValue(v, depth + 1, state);
        if (nextVal === ABORT_VALUE) return ABORT_VALUE;
        if (nextVal === DROP_LEAF) continue;
        out.set(nextKey, nextVal);
      }
      return out;
    }
    if (obj instanceof Set) {
      let size: number;
      let iter: IterableIterator<unknown>;
      try {
        size = obj.size;
        if (size > MAX_SANDBOX_NODES - state.nodes) return ABORT_VALUE;
        iter = obj.values();
      } catch {
        return DROP_LEAF;
      }
      const out = new Set<unknown>();
      for (const item of iter) {
        const next = cloneSandboxValue(item, depth + 1, state);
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
    if (keys.length > MAX_SANDBOX_NODES - state.nodes) return ABORT_VALUE;
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      let item: unknown;
      try {
        item = (obj as Record<string, unknown>)[key];
      } catch {
        return ABORT_VALUE;
      }
      const next = cloneSandboxValue(item, depth + 1, state);
      if (next === ABORT_VALUE) return ABORT_VALUE;
      if (next === DROP_LEAF) continue;
      if (key === '__proto__') {
        Object.defineProperty(out, key, {
          value: next,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        out[key] = next;
      }
    }
    return out;
  } finally {
    state.seen.delete(obj);
  }
}

function areSandboxValuesEqual(
  a: unknown,
  b: unknown,
  depth = 0,
  seen: WeakMap<object, WeakSet<object>> = new WeakMap()
): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  if (depth > MAX_SANDBOX_DEPTH) return false;

  if (a instanceof Date || b instanceof Date) {
    if (!(a instanceof Date && b instanceof Date)) return false;
    try {
      return Object.is(a.getTime(), b.getTime());
    } catch {
      return false;
    }
  }
  if (a instanceof RegExp || b instanceof RegExp) {
    if (!(a instanceof RegExp && b instanceof RegExp)) return false;
    try {
      return a.source === b.source && a.flags === b.flags;
    } catch {
      return false;
    }
  }
  if (a instanceof ArrayBuffer || b instanceof ArrayBuffer) {
    if (!(a instanceof ArrayBuffer && b instanceof ArrayBuffer)) return false;
    try {
      if (a.byteLength !== b.byteLength) return false;
      const bytesA = new Uint8Array(a);
      const bytesB = new Uint8Array(b);
      for (let i = 0; i < bytesA.length; i += 1) {
        if (bytesA[i] !== bytesB[i]) return false;
      }
      return true;
    } catch {
      return false;
    }
  }
  const taNameA = getSupportedTypedArrayName(a);
  const taNameB = getSupportedTypedArrayName(b);
  if (taNameA !== null || taNameB !== null) {
    if (taNameA !== taNameB) return false;
    try {
      const taA = a as SupportedTypedArray;
      const taB = b as SupportedTypedArray;
      if (taA.length !== taB.length) return false;
      for (let i = 0; i < taA.length; i += 1) {
        if (!Object.is(taA[i], taB[i])) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  let paired = seen.get(a);
  if (paired?.has(b)) return true;
  if (!paired) {
    paired = new WeakSet();
    seen.set(a, paired);
  }
  paired.add(b);
  try {
    if (Array.isArray(a) || Array.isArray(b)) {
      if (!(Array.isArray(a) && Array.isArray(b))) return false;
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i += 1) {
        if (!areSandboxValuesEqual(a[i], b[i], depth + 1, seen)) return false;
      }
      return true;
    }
    if (a instanceof Map || b instanceof Map) {
      if (!(a instanceof Map && b instanceof Map)) return false;
      try {
        if (a.size !== b.size) return false;
        const iterA = a.entries();
        const iterB = b.entries();
        for (let i = 0; i < a.size; i += 1) {
          const entryA = iterA.next().value as [unknown, unknown];
          const entryB = iterB.next().value as [unknown, unknown];
          if (!areSandboxValuesEqual(entryA[0], entryB[0], depth + 1, seen)) return false;
          if (!areSandboxValuesEqual(entryA[1], entryB[1], depth + 1, seen)) return false;
        }
        return true;
      } catch {
        return false;
      }
    }
    if (a instanceof Set || b instanceof Set) {
      if (!(a instanceof Set && b instanceof Set)) return false;
      try {
        if (a.size !== b.size) return false;
        const iterA = a.values();
        const iterB = b.values();
        for (let i = 0; i < a.size; i += 1) {
          if (!areSandboxValuesEqual(iterA.next().value, iterB.next().value, depth + 1, seen)) {
            return false;
          }
        }
        return true;
      } catch {
        return false;
      }
    }
    if (!isPlainObject(a) || !isPlainObject(b)) return false;
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (const key of keysA) {
      if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
      if (
        !areSandboxValuesEqual(
          (a as Record<string, unknown>)[key],
          (b as Record<string, unknown>)[key],
          depth + 1,
          seen
        )
      ) {
        return false;
      }
    }
    return true;
  } finally {
    paired.delete(b);
  }
}

function pickFreshPullInsId(
  userSource: string,
  declaredInCell: ReadonlySet<string>,
  sandbox: Readonly<Record<string, unknown>>
): string {
  const base = '__notebook_pullins';
  let candidate = base;
  let suffix = 1;
  while (
    declaredInCell.has(candidate) ||
    Object.prototype.hasOwnProperty.call(sandbox, candidate) ||
    userSource.includes(candidate)
  ) {
    candidate = `${base}_${suffix}`;
    suffix += 1;
  }
  return candidate;
}

/**
 * Compose the JavaScript source for one cell run. The output is the
 * BODY of an `AsyncFunction` invoked by the JS worker
 * (`new AsyncFunction(...)(...)`).
 */
export async function composeNotebookCellSource(
  userSource: string,
  sandbox: Readonly<Record<string, unknown>>,
  constKeys?: ReadonlySet<string>
): Promise<string> {
  return (await composeNotebookCellProgram(userSource, sandbox, constKeys)).source;
}


export interface NotebookCellProgram {
  readonly source: string;
  /** 1-based line of the composed source where the cell's first line sits. */
  readonly userStartLine: number;
}

/**
 * `composeNotebookCellSource` plus where the cell starts in it. The cell is
 * spliced in line for line, so a composed line maps back to a cell line by
 * subtracting `userStartLine - 1`.
 */
export async function composeNotebookCellProgram(
  userSource: string,
  sandbox: Readonly<Record<string, unknown>>,
  constKeys?: ReadonlySet<string>
): Promise<NotebookCellProgram> {
  const rewritten = await rewriteTopLevelDeclarationsForSession(userSource);
  const declaredInCell = await collectTopLevelDeclaredNames(userSource);
  const pullInsId = pickFreshPullInsId(userSource, declaredInCell, sandbox);
  const neededIntrinsics = new Set<string>();
  const intrinsicPullInExprs: string[] = [];
  const pullInLines: string[] = [];
  const seen = new Set<string>();
  for (const key of Object.keys(sandbox)) {
    if (!isValidSandboxKey(key)) continue;
    if (declaredInCell.has(key)) continue;
    if (seen.has(key)) continue;
    if (pullInLines.length >= MAX_NOTEBOOK_SANDBOX_KEYS) break;
    const keyIntrinsics = new Set<string>();
    const literal = serializePullInValue(sandbox[key], keyIntrinsics);
    if (literal === null) continue;
    seen.add(key);
    const declKeyword = constKeys?.has(key) ? 'const' : 'let';
    let rhs = literal;
    if (keyIntrinsics.size > 0) {
      for (const name of keyIntrinsics) neededIntrinsics.add(name);
      const index = intrinsicPullInExprs.length;
      intrinsicPullInExprs.push(literal);
      rhs = `${pullInsId}[${index}]`;
    }
    pullInLines.push(
      `  ${declKeyword} ${key} = ${rhs}; __notebook_inherited_fns.push(() => { try { _sessionDelta.${key} = ${key}; } catch {} });`
    );
  }
  // Capture intrinsics and construct rich pull-ins outside the inner async arrow
  // function so hoisted `var Map` / TS `enum Map` / `const __nb_Map` cannot shadow or TDZ-block them.
  const intrinsicNames = [...neededIntrinsics];
  const outerHead =
    intrinsicNames.length > 0
      ? [
          `return ((${intrinsicNames.map((name) => `__nb_${name}`).join(', ')}) => {`,
          `  const ${pullInsId} = [${intrinsicPullInExprs.join(', ')}];`,
          '  return (async () => {',
        ]
      : ['return (async () => {'];
  const outerTail =
    intrinsicNames.length > 0
      ? `  })(); })(${intrinsicNames.join(', ')});`
      : '})();';
  const head = [
    ...outerHead,
    '  "use strict";',
    '  const _sessionDelta = Object.create(null);',
    '  const __notebook_capture_fns = [];',
    '  const __notebook_inherited_fns = [];',
    '  const __notebook_declared_const = [];',
    '  const __notebook_declared_mutable = [];',
    '  const __notebook_console_buffer_stdout = [];',
    '  const __notebook_console_buffer_stderr = [];',
    '  const __notebook_console_lines_stdout = [];',
    '  const __notebook_console_lines_stderr = [];',
    '  const __notebook_answers = [];',
    '  const __notebook_original_log = console.log.bind(console);',
    '  const __notebook_original_error = console.error.bind(console);',
    // The first user-code frame is the console override (on `selfLine`), the
    // next is its caller; their distance survives any constant offset.
    '  const __notebook_frame_lines = (stack) =>',
    `    (String(stack ?? "").match(/${JS_WORKER_USER_SOURCE}:\\d+/g) ?? []).map((frame) => Number(frame.slice(frame.lastIndexOf(":") + 1)));`,
    '  const __notebook_line_of = (stack, selfLine) => {',
    '    const frames = __notebook_frame_lines(stack);',
    '    return frames.length < 2 ? null : selfLine + frames[1] - frames[0];',
    '  };',
    // A throw keeps the answers before it; its line comes from the stack the same way.
    '  let __notebook_thrown = null;',
    '  const __notebook_describe_error = (error, here, selfLine) => {',
    '    const isError = error instanceof Error;',
    '    const thrown = isError ? __notebook_frame_lines(error.stack)[0] : undefined;',
    '    const self = __notebook_frame_lines(here)[0];',
    '    let message = "";',
    '    let text = "";',
    '    try { message = isError ? String(error.message) : String(error); text = isError ? `${error.name}: ${message}` : message; } catch { text = message = "Error"; }',
    '    return { message, text, line: thrown !== undefined && self !== undefined ? selfLine + thrown - self : null };',
    '  };',
    '  const __notebook_capture = (buffer, lines, line, ...args) => {',
    '    try {',
    '      const text = args',
    '        .map((a) => (typeof a === "string" ? a : JSON.stringify(a)))',
    '        .join(" ");',
    `      if (buffer.length < ${MAX_NOTEBOOK_CELL_OUTPUTS}) {`,
    `        buffer.push(text.length > ${MAX_NOTEBOOK_CELL_OUTPUT_TEXT_LENGTH} ? text.slice(0, ${MAX_NOTEBOOK_CELL_OUTPUT_TEXT_LENGTH - 1}) + "…" : text);`,
    '        lines.push(line);',
    '      }',
    '    } catch { /* ignore stringify failures */ }',
    '  };',
    `  const ${NOTEBOOK_ANSWER_FN} = (line, value) => {`,
    `    if (value === undefined || __notebook_answers.length >= ${MAX_ANSWERS_PER_CELL}) return value;`,
    '    try {',
    '      let type = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;',
    '      let size;',
    '      let text;',
    '      if (Array.isArray(value)) { size = value.length; text = JSON.stringify(value); }',
    '      else if (value instanceof Error) { type = "error"; text = `${value.name}: ${value.message}`; }',
    '      else if (value instanceof Map || value instanceof Set) { type = value instanceof Map ? "map" : "set"; size = value.size; text = JSON.stringify([...value]); }',
    '      else if (value instanceof Date) { type = "date"; text = Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString(); }',
    '      else if (type === "object" && typeof value.then === "function") { type = "promise"; text = "Promise"; }',
    '      else if (type === "object") { size = Object.keys(value).length; text = JSON.stringify(value); }',
    '      else if (type === "string") text = JSON.stringify(value);',
    '      else if (type === "bigint") text = `${value}n`;',
    '      else if (type === "function") text = `ƒ ${value.name || "anonymous"}`;',
    '      else text = String(value);',
    '      if (typeof text !== "string") text = String(value);',
    `      if (text.length > ${MAX_ANSWER_TEXT_LENGTH}) text = text.slice(0, ${MAX_ANSWER_TEXT_LENGTH - 1}) + "…";`,
    '      __notebook_answers.push(size === undefined ? { line, type, text } : { line, type, size, text });',
    '    } catch { /* an answer never breaks the run */ }',
    '    return value;',
    '  };',
  ];
  // Each override creates its Error on the line it reports as `selfLine`.
  const logLine = head.length + 2;
  head.push(
    '  console.log = (...args) => {',
    `    __notebook_capture(__notebook_console_buffer_stdout, __notebook_console_lines_stdout, __notebook_line_of(new Error().stack, ${logLine}), ...args);`,
    '    __notebook_original_log(...args);',
    '  };'
  );
  const errorLine = head.length + 2;
  head.push(
    '  console.error = (...args) => {',
    `    __notebook_capture(__notebook_console_buffer_stderr, __notebook_console_lines_stderr, __notebook_line_of(new Error().stack, ${errorLine}), ...args);`,
    '    __notebook_original_error(...args);',
    '  };',
    '  try {',
    ...pullInLines
  );
  const userStartLine = head.length + 1;
  // The catch reads its own line from the stack on the line after `catch`.
  const describeLine = userStartLine + rewritten.split('\n').length + 1;
  const source = [
    ...head,
    rewritten,
    '  } catch (__notebook_error) {',
    `    __notebook_thrown = __notebook_describe_error(__notebook_error, new Error().stack, ${describeLine});`,
    '  } finally {',
    '    for (const __notebook_fn of __notebook_capture_fns) { __notebook_fn(); }',
    '    for (const __notebook_fn of __notebook_inherited_fns) { __notebook_fn(); }',
    '    console.log = __notebook_original_log;',
    '    console.error = __notebook_original_error;',
    '  }',
    '  return { thrown: __notebook_thrown, declaredConst: __notebook_declared_const, declaredMutable: __notebook_declared_mutable, stdout: __notebook_console_buffer_stdout, stderr: __notebook_console_buffer_stderr, stdoutLines: __notebook_console_lines_stdout, stderrLines: __notebook_console_lines_stderr, answers: __notebook_answers, sessionDelta: _sessionDelta };',
    outerTail,
  ].join('\n');
  return { source, userStartLine };
}

/**
 * Filter a raw sessionDelta to the closed set of supported sandbox values,
 * dropping non-serializable or cyclic entries defensively.
 */
export function extractSerializableDelta(
  raw: unknown
): Record<string, unknown> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const safe: Record<string, unknown> = {};
  let count = 0;
  for (const key of Object.keys(raw)) {
    if (!isValidSandboxKey(key)) continue;
    let cloned: unknown;
    try {
      const value = (raw as Record<string, unknown>)[key];
      cloned = cloneSandboxValue(value, 0, { seen: new WeakSet(), nodes: 0 });
    } catch {
      continue;
    }
    if (cloned === DROP_LEAF || cloned === ABORT_VALUE) continue;
    safe[key] = cloned;
    count += 1;
    if (count >= MAX_NOTEBOOK_SANDBOX_KEYS) break;
  }
  return safe;
}

/**
 * Filter a cell's raw delta against the previous sandbox: drop unchanged
 * inherited keys before applying `MAX_NOTEBOOK_SANDBOX_KEYS`, and prioritize
 * cell-declared keys ahead of modified inherited keys.
 */
function extractDeltaForSession(
  raw: unknown,
  previousSandbox: Readonly<Record<string, unknown>>,
  declaredKeys: ReadonlySet<string>
): {
  safeDelta: Record<string, unknown>;
  declaredCaptured: string[];
  changedInherited: string[];
} {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { safeDelta: {}, declaredCaptured: [], changedInherited: [] };
  }
  const declaredEntries: Array<[string, unknown]> = [];
  const changedInheritedEntries: Array<[string, unknown]> = [];
  for (const key of Object.keys(raw)) {
    if (!isValidSandboxKey(key)) continue;
    let cloned: unknown;
    try {
      const value = (raw as Record<string, unknown>)[key];
      cloned = cloneSandboxValue(value, 0, { seen: new WeakSet(), nodes: 0 });
    } catch {
      continue;
    }
    if (cloned === DROP_LEAF || cloned === ABORT_VALUE) continue;
    if (declaredKeys.has(key)) {
      declaredEntries.push([key, cloned]);
    } else if (
      !Object.prototype.hasOwnProperty.call(previousSandbox, key) ||
      !areSandboxValuesEqual(cloned, previousSandbox[key])
    ) {
      changedInheritedEntries.push([key, cloned]);
    }
  }
  const safeDelta: Record<string, unknown> = {};
  const declaredCaptured: string[] = [];
  const changedInherited: string[] = [];
  let count = 0;
  for (const [key, value] of declaredEntries) {
    if (count >= MAX_NOTEBOOK_SANDBOX_KEYS) break;
    safeDelta[key] = value;
    declaredCaptured.push(key);
    count += 1;
  }
  for (const [key, value] of changedInheritedEntries) {
    if (count >= MAX_NOTEBOOK_SANDBOX_KEYS) break;
    safeDelta[key] = value;
    changedInherited.push(key);
    count += 1;
  }
  return { safeDelta, declaredCaptured, changedInherited };
}

// ---------------------------------------------------------------------------
// Session manager
// ---------------------------------------------------------------------------

interface NotebookSessionState {
  /** Structured sandbox map of top-level bindings captured across cells. */
  sandbox: Record<string, unknown>;
  /** Keys originally declared with `const` so pull-ins preserve immutability. */
  constKeys: Set<string>;
  /** SQL `outputVar` bindings queued to sync into this tab's Python `scopeId` before the next Python run. */
  pendingPythonSqlVars: Record<string, Array<Record<string, unknown>>>;
  /** Old SQL `outputVar` names queued to `del` from Python `scopeId` when renamed or cleared. */
  pendingPythonDeletes: Set<string>;
  /** Tracks the last `outputVar` bound by each SQL `cellId` so renames/clears evict stale keys. */
  cellSqlOutputVars: Record<string, string>;
  /** Per-cell in-flight flag — blocks `'concurrent-run'`. */
  isRunning: boolean;
  /** Shared runner the in-flight cell holds; SQL cells hold none. */
  heldRunner: { readonly key: NotebookRunnerKey; readonly release: () => void } | null;
}

const sessions = new Map<string, NotebookSessionState>();

/**
 * Allocate the sandbox only when the first cell actually runs. Notebook tabs
 * can be created, renamed, rehydrated, and deleted without ever touching the
 * runner layer; lazy allocation keeps those UI-only flows from pulling runtime
 * state into memory and gives `disposeNotebookSession` a simple Map delete.
 */
function getOrCreateSession(tabId: string): NotebookSessionState {
  let state = sessions.get(tabId);
  if (!state) {
    state = {
      sandbox: {},
      constKeys: new Set(),
      pendingPythonSqlVars: {},
      pendingPythonDeletes: new Set(),
      cellSqlOutputVars: {},
      isRunning: false,
      heldRunner: null,
    };
    sessions.set(tabId, state);
  }
  return state;
}

export interface NotebookCellRunOutcome {
  readonly status: NotebookCellStatus;
  /** stdout entries captured by the cell's `console.log` patch. */
  readonly stdout: ReadonlyArray<string>;
  /** stderr entries captured by `console.error` AND the thrown error message. */
  readonly stderr: ReadonlyArray<string>;
  /** Optional rejection reason; populated when status === 'error'. */
  readonly errorMessage?: string;
  /** Number of sandbox keys after merge (post-run). For tests + tooling. */
  readonly sandboxKeyCount: number;
  /**
   * The top-level declaration names this cell PRODUCED
   * (`Object.keys(safeDelta)`), i.e. the new sandbox keys the merge
   * added on the ok path. Surfaced as the `→ name` variable-flow chip
   * in the cell header. Empty on stopped / error / non-producing runs.
   * Additive only — this does NOT change the kernel merge behavior.
   */
  readonly producedKeys: ReadonlyArray<string>;
  /** SQL cells: the tables and views the cell made, without its bound `outputVar`; the next run's `replaces`. */
  readonly madeRelations?: ReadonlyArray<string>;
  /** What the cell answered on its lines; absent when the kernel gave none. */
  readonly answers?: ReadonlyArray<NotebookLineAnswerV1>;
  /** SQL cells: the DuckDB data generation the cell ran against. */
  readonly sqlEngineGeneration?: number;
  /** SQL cells: the run read a database connection through `remote()`. */
  readonly fromConnection?: true;
}

export type NotebookCellRunResult =
  | { readonly ok: true; readonly outcome: NotebookCellRunOutcome }
  | { readonly ok: false; readonly reason: NotebookSessionRejectReason };

export interface NotebookCellRunRequest {
  readonly tabId: string;
  readonly cellId?: string;
  readonly language: NotebookCellLanguage;
  readonly source: string;
  /** Optional timeout ms; falls back to the runner default. */
  readonly timeoutMs?: number;
  /** SQL: relations this cell made on its last run, replaced instead of failing as existing. */
  readonly replaces?: ReadonlyArray<string>;
  /** SQL: optional variable name exposing bounded query rows to downstream JS/TS and Python cells. */
  readonly outputVar?: string;
}

/**
 * Execute one cell against the session sandbox. Always settles to a
 * discriminated outcome — never throws.
 *
 * Concurrency: the session blocks `'concurrent-run'` for the SAME tab.
 * Cells in different notebook tabs run in parallel only on different
 * runners; a runner another notebook holds rejects with `'runtime-busy'`.
 */
export async function runNotebookCell(
  request: NotebookCellRunRequest
): Promise<NotebookCellRunResult> {
  if (!isNotebookRunnableLanguage(request.language)) {
    return { ok: false, reason: 'language-not-supported' };
  }
  const session = getOrCreateSession(request.tabId);
  if (session.isRunning) {
    return { ok: false, reason: 'concurrent-run' };
  }
  // Claim synchronously, before any await: the shared runner would otherwise
  // terminate whichever run another tab or notebook has in flight.
  const runnerKey = notebookCellRunnerKey(request.language);
  let heldRunner: NotebookSessionState['heldRunner'] = null;
  if (runnerKey) {
    const release = claimNotebookRunner(runnerKey, request.tabId);
    if (!release) return { ok: false, reason: 'runtime-busy' };
    heldRunner = { key: runnerKey, release };
  }
  session.heldRunner = heldRunner;
  session.isRunning = true;
  // Closing or restarting a tab removes its session. An older async cell may
  // still settle after a same-id tab has opened a new session; it must not
  // publish an outcome or continue dispatching work into that new lifetime.
  const isCurrentSession = () => sessions.get(request.tabId) === session;
  try {
    // SQL cells run through the shared DuckDB-WASM engine
    // (`executeQuery`), INDEPENDENTLY of the JS composed-source + sandbox
    // channel (that channel round-trips JS values only). A successful
    // result set is emitted as a single stdout entry containing the rows
    // as a JSON array, so the notebook's rich-output layer
    // renders it as a table exactly like a homogeneous array output. DDL /
    // DML statements with no result set emit a short status line instead.
    // The DuckDB engine is a renderer-wide singleton, so tables created in
    // one SQL cell are visible to later SQL cells (and to the SQL
    // workspace) — cross-cell SQL state comes for free from the shared
    // connection. The per-tab JS sandbox is left untouched and
    // `producedKeys` is empty.
    if (request.language === 'sql') {
      const sandboxKeyCount = Object.keys(session.sandbox).length;
      const effects = sqlCellEffects(request.source);
      const replaced = replacedRelations(effects, request.replaces);
      const replacedLabels = [...new Set(replaced.map((relation) => relation.label))];
      // Read before the run: an engine dropped while it runs leaves its tables in the older generation.
      const sqlEngineGeneration = getDuckDbDataGeneration();
      const outcome = await executeSqlCell(
        request.source,
        replaced,
        request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}
      );
      if (!isCurrentSession()) return { ok: false, reason: 'session-disposed' };
      // `too-large` is a capped SUCCESS — DuckDB returned a row preview and
      // set `tooLarge` because the full result exceeded the engine cap. Only
      // sql-error / timeout / engine-load-failed are real failures.
      const isSuccess =
        outcome.status === 'success' || outcome.status === 'too-large';
      if (!isSuccess) {
        const errorMessage =
          outcome.errorMessage ?? `SQL ${outcome.status}`;
        return {
          ok: true,
          outcome: {
            status: 'error',
            stdout: [],
            stderr: [errorMessage],
            errorMessage,
            sandboxKeyCount,
            // The failed run rolled back, so what it would have replaced is still there for the next run.
            producedKeys: replacedLabels,
            madeRelations: replacedLabels,
            sqlEngineGeneration,
            ...(outcome.fromConnection ? { fromConnection: true as const } : {}),
            answers: [
              {
                line: sqlErrorLine(errorMessage, request.source),
                kind: 'error',
                text: capAnswerText(errorMessage.split('\n')[0] ?? errorMessage),
              },
            ],
          },
        };
      }
      const stdout: string[] = [];
      if (outcome.rows.length > 0) {
        // Emit the preview rows as a JSON array → the rich-output layer
        // detects the homogeneous object array and renders a table. Drop
        // whole rows (never slice the string) when the payload exceeds the
        // per-output cap so the emitted text stays valid JSON.
        const { text, shownRows } = serializeRowsWithinCap(outcome.rows);
        stdout.push(text);
        // `rowCount` is the full result size; `shownRows` is what survived
        // both the engine cap and the text cap. One note covers both kinds
        // of truncation.
        if (shownRows < outcome.rowCount) {
          stdout.push(
            `Showing the first ${shownRows} of ${outcome.rowCount} rows.`
          );
        }
      } else {
        stdout.push(`Query OK — ${outcome.rowCount} row(s).`);
      }
      const target = sqlAnswerTarget(request.source);
      const answers = target ? await sqlCellAnswers(target, outcome, request.timeoutMs) : [];
      if (!isCurrentSession()) return { ok: false, reason: 'session-disposed' };
      const validOutputVar = isValidNotebookOutputVar(request.outputVar)
        ? request.outputVar
        : undefined;
      const previousVar = request.cellId ? session.cellSqlOutputVars[request.cellId] : undefined;
      if (previousVar && previousVar !== validOutputVar) {
        delete session.sandbox[previousVar];
        session.constKeys.delete(previousVar);
        delete session.pendingPythonSqlVars[previousVar];
        session.pendingPythonDeletes.add(previousVar);
        if (request.cellId) delete session.cellSqlOutputVars[request.cellId];
      }
      if (validOutputVar) {
        const crossCellRows = normalizeSqlRowsForCrossCell(outcome.rows);
        const nextSandbox = { ...session.sandbox };
        delete nextSandbox[validOutputVar];
        nextSandbox[validOutputVar] = crossCellRows;
        session.constKeys.delete(validOutputVar);
        session.sandbox = enforceSandboxCap(nextSandbox, session.constKeys);
        session.pendingPythonSqlVars[validOutputVar] = crossCellRows;
        session.pendingPythonDeletes.delete(validOutputVar);
        if (request.cellId) session.cellSqlOutputVars[request.cellId] = validOutputVar;
      }
      const nextSandboxKeyCount = Object.keys(session.sandbox).length;
      const madeRelations = [...new Set(effects.made.map((relation) => relation.label))];
      return {
        ok: true,
        outcome: {
          status: 'ok',
          stdout,
          stderr: [],
          sandboxKeyCount: nextSandboxKeyCount,
          // A CREATE leaves a table for SQL cells below; outputVar binds rows for JS/TS/Python cells below.
          producedKeys: [...new Set([...madeRelations, ...(validOutputVar ? [validOutputVar] : [])])],
          madeRelations,
          answers,
          sqlEngineGeneration,
          ...(outcome.fromConnection ? { fromConnection: true as const } : {}),
        },
      };
    }
    // Python cells run through the existing Python
    // runner (Pyodide on web + desktop) with a per-notebook kernel scope
    // (`scopeId: tabId`): cells in this notebook share Python state
    // (imports, DataFrames, functions), isolated from the editor scratchpad
    // and other notebooks. Any SQL `outputVar` bindings queued since the last
    // Python run are injected into `scopeId: tabId` beforehand without shifting
    // the user cell's line numbers.
    if (request.language === 'python') {
      const pendingSqlEntries = Object.entries(session.pendingPythonSqlVars);
      const pendingDeletes = [...session.pendingPythonDeletes];
      if (pendingSqlEntries.length > 0 || pendingDeletes.length > 0) {
        const preambleLines: string[] = [];
        for (const oldVar of pendingDeletes) {
          preambleLines.push(`try:\n  del ${oldVar}\nexcept NameError:\n  pass`);
        }
        if (pendingSqlEntries.length > 0) {
          preambleLines.push('import json as __lingua_sql_json');
          for (const [varName, rowsVal] of pendingSqlEntries) {
            const encoded = JSON.stringify(JSON.stringify(rowsVal))
              .replace(/\u2028/gu, '\\u2028')
              .replace(/\u2029/gu, '\\u2029');
            preambleLines.push(`${varName} = __lingua_sql_json.loads(${encoded})`);
          }
          preambleLines.push('del __lingua_sql_json');
        }
        const injectResult = await runnerManager.execute('python', preambleLines.join('\n'), {
          language: 'python',
          scopeId: request.tabId,
          ...(request.timeoutMs !== undefined ? { timeout: request.timeoutMs } : {}),
        });
        if (!isCurrentSession()) return { ok: false, reason: 'session-disposed' };
        if (injectResult.kind === 'stopped' || injectResult.cancelled === true) {
          return {
            ok: true,
            outcome: {
              status: 'stopped',
              stdout: [],
              stderr: [],
              sandboxKeyCount: Object.keys(session.sandbox).length,
              producedKeys: [],
            },
          };
        }
        session.pendingPythonSqlVars = {};
        session.pendingPythonDeletes.clear();
        if (injectResult.error?.message) {
          const injectErr = injectResult.error.message;
          return {
            ok: true,
            outcome: {
              status: 'error',
              stdout: flattenStdoutText(injectResult.stdout),
              stderr: [...flattenStdoutText(injectResult.stderr), injectErr],
              errorMessage: injectErr,
              sandboxKeyCount: Object.keys(session.sandbox).length,
              producedKeys: [],
            },
          };
        }
      }
      const result = await runnerManager.execute('python', request.source, {
        language: 'python',
        // Every module-level expression and assignment answers on its line.
        autoLog: 'cell',
        // Run this cell against the notebook's persistent Python
        // kernel scope (keyed by tabId) so cells in this notebook share
        // state, isolated from the editor scratchpad + other notebooks.
        scopeId: request.tabId,
        ...(request.timeoutMs !== undefined ? { timeout: request.timeoutMs } : {}),
      });
      if (!isCurrentSession()) return { ok: false, reason: 'session-disposed' };
      const sandboxKeyCount = Object.keys(session.sandbox).length;
      if (result.kind === 'stopped' || result.cancelled === true) {
        return {
          ok: true,
          outcome: {
            status: 'stopped',
            stdout: [],
            stderr: [],
            sandboxKeyCount,
            producedKeys: [],
          },
        };
      }
      const stdout = flattenStdoutText(result.stdout);
      const stderr = flattenStdoutText(result.stderr);
      const errorMessage = result.error?.message;
      const answers = pythonAnswers(result, request.source);
      if (errorMessage !== undefined && errorMessage.length > 0) {
        return {
          ok: true,
          outcome: {
            status: 'error',
            stdout,
            stderr: [...stderr, errorMessage],
            errorMessage,
            sandboxKeyCount,
            producedKeys: [],
            answers,
          },
        };
      }
      return {
        ok: true,
        outcome: {
          status: 'ok',
          stdout,
          stderr,
          sandboxKeyCount,
          producedKeys: pythonMadeNames(request.source),
          answers,
        },
      };
    }
    // TypeScript cells are type-stripped to JavaScript
    // BEFORE the rewriter + compose, then run through the identical JS
    // pipeline. A transpile (syntax) error short-circuits to an `error`
    // outcome carrying the precise compiler message; JS cells
    // skip this hop entirely.
    let runnableSource = request.source;
    let typescriptMap: string | undefined;
    if (request.language === 'typescript') {
      const transpiled = await transpileTypescriptCell(request.source);
      if (!isCurrentSession()) return { ok: false, reason: 'session-disposed' };
      if (!transpiled.ok) {
        return {
          ok: true,
          outcome: {
            status: 'error',
            stdout: [],
            stderr: [transpiled.message],
            errorMessage: transpiled.message,
            sandboxKeyCount: Object.keys(session.sandbox).length,
            producedKeys: [],
            answers: jsAnswers({
              source: request.source,
              captures: [],
              stdout: [],
              stderr: [],
              error: { message: transpiled.message, line: transpiled.line },
              mapLine: line => line,
            }),
          },
        };
      }
      runnableSource = transpiled.js;
      typescriptMap = transpiled.map;
    }
    const program = await composeNotebookCellProgram(
      instrumentJsAnswers(runnableSource),
      session.sandbox,
      session.constKeys
    );
    const staticDeclKinds = collectTopLevelDeclarationKinds(runnableSource);
    // Answers arrive in lines of the JavaScript that ran; map them to the cell.
    const mapLine = createCellLineMapper(request.source, runnableSource, typescriptMap);
    const jsLine = (composedLine: unknown): number | null =>
      typeof composedLine === 'number' && Number.isInteger(composedLine)
        ? composedLine - program.userStartLine + 1
        : null;
    if (!isCurrentSession()) return { ok: false, reason: 'session-disposed' };
    const result = await runnerManager.execute('javascript', program.source, {
      language: 'javascript',
      // Ask the worker to forward the cell's structured
      // return value losslessly on `result.structuredResult`. The default
      // `result.result` is a display string the worker truncates at
      // MAX_RESULT_BYTES, which silently dropped the cross-cell delta.
      captureStructuredResult: true,
      ...(request.timeoutMs !== undefined ? { timeout: request.timeoutMs } : {}),
    });
    if (!isCurrentSession()) return { ok: false, reason: 'session-disposed' };
    if (result.kind === 'stopped' || result.cancelled === true) {
      return {
        ok: true,
        outcome: {
          status: 'stopped',
          stdout: [],
          stderr: [],
          sandboxKeyCount: Object.keys(session.sandbox).length,
          producedKeys: [],
        },
      };
    }
    const errorMessage = result.error?.message;
    if (errorMessage !== undefined && errorMessage.length > 0) {
      return {
        ok: true,
        outcome: {
          status: 'error',
          stdout: flattenStdoutText(result.stdout),
          stderr: [...flattenStdoutText(result.stderr), errorMessage],
          errorMessage,
          sandboxKeyCount: Object.keys(session.sandbox).length,
          producedKeys: [],
          answers: jsAnswers({
            source: request.source,
            captures: [],
            stdout: [],
            stderr: [],
            error: { message: errorMessage, line: jsLine(result.error?.line) },
            mapLine,
          }),
        },
      };
    }
    // The composed source resolves to `{ stdout, stderr, sessionDelta }`,
    // forwarded losslessly as `structuredResult` because we set
    // `captureStructuredResult` on the run (NOT `result.result`, which is
    // a truncated display string). Fall back to the runner's own
    // stdout/stderr arrays when the structured value is missing (defensive
    // — e.g. a non-cloneable return, which should never happen for the
    // JSON-clean composed object).
    const composedResult = result.structuredResult;
    let composedStdout: string[] = [];
    let composedStderr: string[] = [];
    let stdoutLines: unknown[] = [];
    let stderrLines: unknown[] = [];
    let captures: NotebookJsAnswerCapture[] = [];
    let sessionDelta: unknown = {};
    let declaredConst: Set<string> | null = null;
    let declaredMutable: Set<string> | null = null;
    let thrown: NotebookJsThrown | null = null;
    if (
      composedResult !== undefined &&
      composedResult !== null &&
      typeof composedResult === 'object'
    ) {
      const obj = composedResult as Record<string, unknown>;
      if (Array.isArray(obj.stdout)) {
        composedStdout = obj.stdout
          .filter((entry): entry is string => typeof entry === 'string')
          .slice(0, MAX_NOTEBOOK_CELL_OUTPUTS);
      }
      if (Array.isArray(obj.stderr)) {
        composedStderr = obj.stderr
          .filter((entry): entry is string => typeof entry === 'string')
          .slice(0, MAX_NOTEBOOK_CELL_OUTPUTS);
      }
      sessionDelta = obj.sessionDelta;
      if (Array.isArray(obj.declaredConst) && Array.isArray(obj.declaredMutable)) {
        declaredConst = new Set(
          obj.declaredConst.filter((entry): entry is string => typeof entry === 'string')
        );
        declaredMutable = new Set(
          obj.declaredMutable.filter((entry): entry is string => typeof entry === 'string')
        );
      }
      if (Array.isArray(obj.stdoutLines)) stdoutLines = obj.stdoutLines;
      if (Array.isArray(obj.stderrLines)) stderrLines = obj.stderrLines;
      captures = readJsAnswerCaptures(obj.answers);
      thrown = readJsThrown(obj.thrown);
    }
    if (composedStdout.length === 0) {
      composedStdout = flattenStdoutText(result.stdout);
    }
    if (composedStderr.length === 0) {
      composedStderr = flattenStdoutText(result.stderr);
    }
    const answerInput = {
      source: request.source,
      captures,
      stdout: composedStdout.map((text, index) => ({ text, line: jsLine(stdoutLines[index]) })),
      stderr: composedStderr.map((text, index) => ({ text, line: jsLine(stderrLines[index]) })),
      mapLine,
    };
    const executedConst = declaredConst ?? staticDeclKinds.constNames;
    const executedMutable = declaredMutable ?? staticDeclKinds.mutableNames;
    const declaredKeys = new Set([...executedConst, ...executedMutable]);
    // Merge captured state even when the cell threw so declarations and
    // mutations completed before the throw remain visible to later cells.
    const { safeDelta, declaredCaptured, changedInherited } = extractDeltaForSession(
      sessionDelta,
      session.sandbox,
      declaredKeys
    );
    const updatedKeys = new Set([...declaredCaptured, ...changedInherited]);
    if (updatedKeys.size > 0) {
      const merged: Record<string, unknown> = {};
      for (const key of Object.keys(session.sandbox)) {
        if (!updatedKeys.has(key)) merged[key] = session.sandbox[key];
      }
      // Keep newly declared keys at the tail so cap eviction prefers older untouched keys.
      for (const key of changedInherited) {
        merged[key] = safeDelta[key];
      }
      for (const key of declaredCaptured) {
        merged[key] = safeDelta[key];
        if (executedConst.has(key)) {
          session.constKeys.add(key);
        } else if (executedMutable.has(key)) {
          session.constKeys.delete(key);
        }
      }
      session.sandbox = enforceSandboxCap(merged, session.constKeys);
    }
    if (thrown) {
      return {
        ok: true,
        outcome: {
          status: 'error',
          stdout: composedStdout,
          stderr: [...composedStderr, thrown.message],
          errorMessage: thrown.message,
          sandboxKeyCount: Object.keys(session.sandbox).length,
          producedKeys: [],
          answers: jsAnswers({ ...answerInput, error: { message: thrown.text, line: jsLine(thrown.line) } }),
        },
      };
    }
    const producedKeys = [...declaredCaptured, ...changedInherited];
    return {
      ok: true,
      outcome: {
        status: 'ok',
        stdout: composedStdout,
        stderr: composedStderr,
        sandboxKeyCount: Object.keys(session.sandbox).length,
        producedKeys,
        answers: jsAnswers(answerInput),
      },
    };
  } catch (err) {
    if (!isCurrentSession()) return { ok: false, reason: 'session-disposed' };
    const errorMessage = err instanceof Error ? err.message : String(err);
    return {
      ok: true,
      outcome: {
        status: 'error',
        stdout: [],
        stderr: [errorMessage],
        errorMessage,
        sandboxKeyCount: Object.keys(session.sandbox).length,
        producedKeys: [],
      },
    };
  } finally {
    session.isRunning = false;
    heldRunner?.release();
    if (session.heldRunner === heldRunner) session.heldRunner = null;
  }
}

/** Stop the runner this notebook's in-flight cell holds, and nothing else. */
export function stopNotebookRun(tabId: string): void {
  const held = sessions.get(tabId)?.heldRunner;
  if (held) runnerManager.stop(held.key);
}

function enforceSandboxCap(
  sandbox: Record<string, unknown>,
  constKeys?: Set<string>
): Record<string, unknown> {
  const keys = Object.keys(sandbox);
  if (keys.length <= MAX_NOTEBOOK_SANDBOX_KEYS) return sandbox;
  const trimmed: Record<string, unknown> = {};
  const splitIndex = keys.length - MAX_NOTEBOOK_SANDBOX_KEYS;
  if (constKeys) {
    for (let i = 0; i < splitIndex; i += 1) {
      constKeys.delete(keys[i]!);
    }
  }
  const kept = keys.slice(splitIndex);
  for (const key of kept) {
    Object.defineProperty(trimmed, key, {
      value: sandbox[key],
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return trimmed;
}

/**
 * Dispose the per-tab session. Stops a cell still holding a shared
 * runner, drops the sandbox + flips the run flag back to clean.
 * Idempotent — calling on an unknown tabId is a no-op. Always invoked
 * by `editorStore.removeTab` + on language change.
 */
export function disposeNotebookSession(tabId: string): void {
  const state = sessions.get(tabId);
  // A closed notebook's cell must not keep the shared runner from editor runs.
  if (state?.heldRunner) {
    runnerManager.stop(state.heldRunner.key);
    state.heldRunner.release();
    state.heldRunner = null;
  }
  // Also drop this notebook's Python kernel scope in the worker so a
  // closed notebook's namespace does not linger (memory + a reopened
  // same-id tab starting dirty). Safe when no Python cell ever ran — the
  // runner no-ops when its worker was never created. Optional-chained on
  // `getPythonRunner` itself so a partial `runnerManager` test double (some
  // suites mock only `execute`/`stop`) is a no-op rather than a crash.
  runnerManager.getPythonRunner?.()?.resetScope(tabId);
  if (!state) return;
  state.constKeys.clear();
  state.isRunning = false;
  sessions.delete(tabId);
}

/**
 * Reset the global session map. Test-only seam so tests don't bleed
 * sandbox state across cases.
 */
export function resetNotebookSessionsForTests(): void {
  for (const tabId of sessions.keys()) {
    disposeNotebookSession(tabId);
  }
}

/**
 * Read the sandbox keys for a given session. Used by tests + a future
 * "Session inspector" affordance.
 */
export function getNotebookSessionKeys(tabId: string): string[] {
  const state = sessions.get(tabId);
  if (!state) return [];
  return Object.keys(state.sandbox);
}

/**
 * Read the full sandbox snapshot for a given session. Test-only
 * seam; the production UI uses `getNotebookSessionKeys` + targeted
 * lookups.
 */
export function getNotebookSessionSnapshotForTests(
  tabId: string
): Record<string, unknown> | undefined {
  const state = sessions.get(tabId);
  if (!state) return undefined;
  return { ...state.sandbox };
}

/**
 * A line of the JavaScript that ran back to a line of the cell. JavaScript
 * runs as written; TypeScript goes through esbuild's source map, read at the
 * first code column of the line.
 */
function createCellLineMapper(
  cellSource: string,
  runnableSource: string,
  typescriptMap: string | undefined
): (line: number) => number | null {
  const cellLines = cellSource.split('\n').length;
  const jsLines = runnableSource.split('\n');
  if (typescriptMap === undefined) {
    return (line) => (line >= 1 && line <= cellLines ? line : null);
  }
  const map = createSourcePositionMapper([typescriptMap], cellLines);
  return (line) => {
    const text = jsLines[line - 1];
    if (text === undefined) return null;
    const column = Math.max(1, text.length - text.trimStart().length + 1);
    return map({ line, column })?.line ?? null;
  };
}

interface NotebookJsThrown {
  readonly message: string;
  /** `Name: message`, as the error line answers. */
  readonly text: string;
  readonly line: number | null;
}

function readJsThrown(raw: unknown): NotebookJsThrown | null {
  if (raw === null || typeof raw !== 'object') return null;
  const { message, text, line } = raw as Record<string, unknown>;
  if (typeof message !== 'string' || typeof text !== 'string') return null;
  return {
    message: message || text || 'Error',
    text: text || message || 'Error',
    line: Number.isInteger(line) ? (line as number) : null,
  };
}

function readJsAnswerCaptures(raw: unknown): NotebookJsAnswerCapture[] {
  if (!Array.isArray(raw)) return [];
  const captures: NotebookJsAnswerCapture[] = [];
  for (const entry of raw.slice(0, MAX_ANSWERS_PER_CELL)) {
    if (entry === null || typeof entry !== 'object') continue;
    const { line, text, type, size } = entry as Record<string, unknown>;
    if (!Number.isInteger(line) || typeof text !== 'string') continue;
    captures.push({
      line: line as number,
      text,
      ...(typeof type === 'string' ? { type } : {}),
      ...(Number.isSafeInteger(size) && (size as number) >= 0 ? { size: size as number } : {}),
    });
  }
  return captures;
}

/**
 * The plain CREATEs whose relation this cell made last time, so running it
 * again replaces them. A cell with its own transaction runs as written.
 */
function replacedRelations(
  effects: SqlCellEffects,
  replaces: ReadonlyArray<string> | undefined
): ReadonlyArray<SqlMadeRelation> {
  if (!replaces?.length || effects.ownsTransaction) return [];
  const previous = new Set(replaces.map((label) => label.toLowerCase()));
  return effects.made.filter((relation) => relation.plain && previous.has(relation.label.toLowerCase()));
}

/**
 * Run a SQL cell. Relations it replaces are dropped in the same transaction,
 * so a failing cell rolls back and keeps the previous ones.
 */
async function executeSqlCell(
  source: string,
  replaced: ReadonlyArray<SqlMadeRelation>,
  options: { timeoutMs?: number }
): Promise<DuckDbExecuteOutcome> {
  const drops = replaced.map((relation) => `DROP ${relation.kind.toUpperCase()} IF EXISTS ${relation.name}`);
  return executeCrossSourceCellQuery(source, drops, options);
}

/** Count DuckDB reports for a write: one `Count` row. */
function writeCount(outcome: { rows: Array<Record<string, unknown>> }): number | undefined {
  if (outcome.rows.length !== 1) return undefined;
  const value = Number(outcome.rows[0]?.Count);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * A SQL cell answers on its last statement: a query with its rows × columns,
 * a CREATE with the made table's name and size, a write with its row count.
 */
async function sqlCellAnswers(
  target: SqlAnswerTarget,
  outcome: {
    rows: Array<Record<string, unknown>>;
    columns: ReadonlyArray<unknown>;
    rowCount: number;
  },
  timeoutMs: number | undefined
): Promise<NotebookLineAnswerV1[]> {
  const options = timeoutMs !== undefined ? { timeoutMs } : {};
  if (target.made) {
    // One query sizes the made table; a view keeps its column count only.
    const reported = target.made.kind === 'table' ? writeCount(outcome) : undefined;
    const counts =
      target.made.kind === 'table' && reported === undefined
        ? `(SELECT count(*) FROM ${target.made.name}) AS n, `
        : '';
    const shape = await executeQuery(
      `SELECT ${counts}(SELECT count(*) FROM (DESCRIBE ${target.made.name})) AS c`,
      options
    );
    const ok = shape.status === 'success';
    const counted = Number(shape.rows[0]?.n);
    const rows = reported ?? (ok && counts && Number.isSafeInteger(counted) ? counted : undefined);
    const columns = Number(shape.rows[0]?.c);
    return [
      {
        line: target.lastLine,
        kind: 'table',
        text: capAnswerText(target.made.label),
        ...(rows !== undefined ? { rows } : {}),
        ...(ok && Number.isSafeInteger(columns) ? { columns } : {}),
      },
    ];
  }
  if (target.isRead) {
    return [
      {
        line: target.firstLine,
        kind: 'result',
        text: '',
        rows: outcome.rowCount,
        columns: outcome.columns.length,
      },
    ];
  }
  const count = writeCount(outcome);
  return count === undefined
    ? []
    : [{ line: target.lastLine, kind: 'value', type: 'rows', text: String(count) }];
}

function flattenStdoutText(
  entries: ReadonlyArray<{ args: string[] }> | undefined
): string[] {
  // Runner stdout/stderr entries preserve console argument boundaries. Notebook
  // output rows are line-oriented, so normalize each entry to the same joined
  // text shape as the composed console capture path and enforce the same caps.
  if (!entries) return [];
  const lines: string[] = [];
  for (const entry of entries) {
    const text = entry.args
      .map((a) => (typeof a === 'string' ? a : String(a)))
      .join(' ');
    if (text.length === 0) continue;
    lines.push(
      text.length > MAX_NOTEBOOK_CELL_OUTPUT_TEXT_LENGTH
        ? `${text.slice(0, MAX_NOTEBOOK_CELL_OUTPUT_TEXT_LENGTH - 1)}…`
        : text
    );
    if (lines.length >= MAX_NOTEBOOK_CELL_OUTPUTS) break;
  }
  return lines;
}

/**
 * Closed-enum surface re-export — convenience for tests + UI gates.
 */
export type { NotebookCellLanguage };
export { NOTEBOOK_CELL_LANGUAGES };
