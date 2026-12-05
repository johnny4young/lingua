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
 * Architecture (JSON-serializable sandbox delta):
 *
 *   1. The session manager allocates one `NotebookSessionState` per
 *      `tabId`. The state holds a JSON-serializable sandbox object
 *      (string → primitive/object/array map) + in-flight flag.
 *   2. Each cell run composes a JavaScript source via
 *      `composeNotebookCellSource` that:
 *      - Wraps the user's cell code in `(async () => { ... })()`.
 *      - Pre-injects `const NAME = <JSON literal>;` for every
 *        existing sandbox key at the top of the body, so cell N
 *        reads of cell 1's declarations resolve naturally.
 *      - After the user's source, captures top-level
 *        `const`/`let`/`function` declarations into a
 *        `_sessionDelta` object (regex rewriter).
 *      - Captures `console.log` / `.error` into stdout / stderr
 *        buffers.
 *      - Resolves to `{ stdout, stderr, sessionDelta }`.
 *   3. The renderer reads `result.structuredResult.sessionDelta` and
 *      merges it into the per-tab sandbox. The run sets
 *      `captureStructuredResult` so the worker forwards the live
 *      `{ stdout, stderr, sessionDelta }` object via the postMessage
 *      structured clone — NOT `result.result`, which is a display string
 *      the worker truncates at MAX_RESULT_BYTES (that truncation silently
 *      dropped the cross-cell delta). JSON-only
 *      round-trip is still the sandbox contract: primitives + plain
 *      objects + arrays survive; functions / class instances / Promises /
 *      Maps / Sets do NOT. A later work promotes to a per-tab worker
 *      instance with a real shared `globalThis` so non-serializable
 *      values persist.
 *   4. Tab close + language change call `dispose(tabId)` which
 *      drops the sandbox object so the next session for the same
 *      tab id starts clean.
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

/**
 * Rewrite top-level declarations to ALSO assign their
 * bindings onto the local `_sessionDelta` object so the post-run capture
 * step shares them with later cells. ONLY top-level statements are
 * rewritten — declarations nested inside `if` / `for` / functions stay
 * local + invisible to subsequent cells, exactly as before.
 *
 * This replaces the implementation column-zero regex with an AST walk,
 * which robustly handles the cases the regex could not: object/array
 * destructuring (incl. rest, renamed, defaults, holes), multi-line
 * declarations, `var`, and `class Name {}` — all now shared across
 * cells.
 *
 * The rewrite preserves source ordering and never deletes user code: it
 * splices `try { _sessionDelta.NAME = NAME; } catch {}` in after each
 * top-level declaration's end, so the original binding still resolves
 * normally inside the SAME cell. Functions / classes are not
 * JSON-serializable, so their delta assignment is dropped by
 * `extractSerializableDelta`; the in-cell binding is unaffected.
 *
 * A parse failure (invalid JS) returns the source unchanged — the run
 * pipeline surfaces the syntax error as it does today.
 *
 * Still async: the only caller (`composeNotebookCellSource`) already
 * runs inside the async `runNotebookCell` path, and keeping the
 * signature confines this change to the parser.
 */
export async function rewriteTopLevelDeclarationsForSession(
  source: string
): Promise<string> {
  // Do not splice into broken input: the user's original syntax error is
  // clearer than a secondary error from a best-effort insert.
  const program = parseCellBody(source);
  if (program === null) return source;
  // One insertion per top-level declaration: its source end offset + the
  // names it binds. Uninitialized top-level variables are deferred to
  // end-of-cell because a transpiled `namespace` lowers to
  // `var Name; ((Name) => { ... })(Name || (Name = {}));`; capturing
  // immediately after `var Name;` would snapshot `undefined` and drop
  // the serializable object that construct creates.
  const inserts: Array<{ end: number; names: string[] }> = [];
  const deferredVariableNames: string[] = [];
  for (const statement of program.body) {
    const names: string[] = [];
    if (statement.type === 'VariableDeclaration') {
      for (const declaration of statement.declarations) {
        const declarationNames: string[] = [];
        forEachPatternName(declaration.id, (name) => declarationNames.push(name));
        if (declaration.init === null || declaration.init === undefined) {
          deferredVariableNames.push(...declarationNames);
        } else {
          names.push(...declarationNames);
        }
      }
    } else if (
      (statement.type === 'FunctionDeclaration' ||
        statement.type === 'ClassDeclaration') &&
      statement.id !== null
    ) {
      names.push(statement.id.name);
    }
    if (names.length > 0) {
      inserts.push({ end: statement.end, names });
    }
  }
  if (deferredVariableNames.length > 0) {
    inserts.push({ end: source.length, names: deferredVariableNames });
  }
  if (inserts.length === 0) return source;
  // Splice descending so earlier end offsets stay valid as we insert.
  let out = source;
  for (let i = inserts.length - 1; i >= 0; i -= 1) {
    const insert = inserts[i]!;
    const assignments = insert.names
      .map(
        (name) =>
          `try { _sessionDelta.${name} = ${name}; } catch { /* non-serializable */ }`
      )
      .join(' ');
    // On the declaration's line so the cell keeps its line numbers; the
    // end-of-cell capture gets its own line since the cell may end in a comment.
    out =
      insert.end === source.length
        ? `${out.slice(0, insert.end)}\n${assignments}${out.slice(insert.end)}`
        : `${out.slice(0, insert.end)};${assignments}${out.slice(insert.end)}`;
  }
  return out;
}

/**
 * Collect the names a cell's TOP-LEVEL statements declare (variables —
 * initialized or not — plus function and class declarations). Used by
 * `composeNotebookCellSource` to skip sandbox pull-ins the cell itself
 * re-declares: the pull-in `const NAME = …;` lands in the SAME block as
 * the user's source, so without this exclusion re-running `let x = 1`
 * after `x` entered the sandbox throws
 * `SyntaxError: Identifier 'x' has already been declared` on the second
 * run of every cell. Parse failures return an empty set — the run
 * pipeline surfaces the user's syntax error on execution.
 */
export async function collectTopLevelDeclaredNames(
  source: string
): Promise<ReadonlySet<string>> {
  const declared = new Set<string>();
  const program = parseCellBody(source);
  if (program === null) return declared;
  for (const statement of program.body) {
    if (statement.type === 'VariableDeclaration') {
      for (const declaration of statement.declarations) {
        forEachPatternName(declaration.id, (name) => declared.add(name));
      }
    } else if (
      (statement.type === 'FunctionDeclaration' ||
        statement.type === 'ClassDeclaration') &&
      statement.id !== null
    ) {
      declared.add(statement.id.name);
    }
  }
  return declared;
}

/**
 * Compose the JavaScript source for one cell run. The output is the
 * BODY of an `AsyncFunction` invoked by the JS worker
 * (`new AsyncFunction(...)(...)`).
 *
 * Cell-N reads of cell-1's declarations resolve via the pull-in
 * step at the top of the composed body: every existing sandbox key
 * is injected as `const KEY = <JSON literal>;`. Keys the cell itself
 * re-declares at top level are skipped — the user's declaration wins
 * (and injecting both would be a SyntaxError, see
 * `collectTopLevelDeclaredNames`). After the user's source runs, the
 * rewriter's `_sessionDelta` object is returned and merged into the
 * per-tab sandbox by the renderer.
 */
export async function composeNotebookCellSource(
  userSource: string,
  sandbox: Readonly<Record<string, unknown>>
): Promise<string> {
  return (await composeNotebookCellProgram(userSource, sandbox)).source;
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
  sandbox: Readonly<Record<string, unknown>>
): Promise<NotebookCellProgram> {
  const rewritten = await rewriteTopLevelDeclarationsForSession(userSource);
  const declaredInCell = await collectTopLevelDeclaredNames(userSource);
  // Pull-ins: emit `const KEY = <JSON literal>;` for every existing
  // sandbox key. Each key is a `[A-Za-z_$][\w$]*` slug (rewriter only
  // accepts these). JSON.stringify the value so primitives + plain
  // objects + arrays round-trip cleanly.
  const pullInLines: string[] = [];
  const seen = new Set<string>();
  for (const key of Object.keys(sandbox)) {
    if (!/^[A-Za-z_$][\w$]*$/.test(key)) continue;
    if (declaredInCell.has(key)) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    if (seen.size > MAX_NOTEBOOK_SANDBOX_KEYS) break;
    let literal: string;
    try {
      literal = JSON.stringify(sandbox[key]);
    } catch {
      continue;
    }
    if (literal === undefined) continue;
    pullInLines.push(`  const ${key} = ${literal};`);
  }
  const head = [
    'return (async () => {',
    '  "use strict";',
    '  const _sessionDelta = {};',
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
    '    console.log = __notebook_original_log;',
    '    console.error = __notebook_original_error;',
    '  }',
    '  return { stdout: __notebook_console_buffer_stdout, stderr: __notebook_console_buffer_stderr, stdoutLines: __notebook_console_lines_stdout, stderrLines: __notebook_console_lines_stderr, answers: __notebook_answers, sessionDelta: _sessionDelta, thrown: __notebook_thrown };',
    '})();',
  ].join('\n');
  return { source, userStartLine };
}

/**
 * Filter a raw sessionDelta to JSON-serializable entries only. The
 * composed source's `try { _sessionDelta.NAME = NAME; } catch` block
 * swallows the throw on non-assignable values, but a stray Function
 * or Map could still land in the delta if its property descriptors
 * happen to allow it. We post-filter here for defense in depth.
 */
export function extractSerializableDelta(
  raw: unknown
): Record<string, unknown> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const safe: Record<string, unknown> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (!/^[A-Za-z_$][\w$]*$/.test(key)) continue;
    try {
      const literal = JSON.stringify(value);
      if (literal === undefined) continue;
      safe[key] = JSON.parse(literal);
      count += 1;
      if (count >= MAX_NOTEBOOK_SANDBOX_KEYS) break;
    } catch {
      continue;
    }
  }
  return safe;
}

// ---------------------------------------------------------------------------
// Session manager
// ---------------------------------------------------------------------------

interface NotebookSessionState {
  /** JSON-serializable sandbox object. Keys are top-level declaration
   * names captured by the rewriter; values are JSON-round-trippable. */
  sandbox: Record<string, unknown>;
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
        delete session.pendingPythonSqlVars[previousVar];
        session.pendingPythonDeletes.add(previousVar);
        if (request.cellId) delete session.cellSqlOutputVars[request.cellId];
      }
      if (validOutputVar) {
        const crossCellRows = normalizeSqlRowsForCrossCell(outcome.rows);
        session.sandbox = enforceSandboxCap({
          ...session.sandbox,
          [validOutputVar]: crossCellRows,
        });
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
      session.sandbox
    );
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
    if (thrown) {
      // A throw keeps what ran before it on screen, and nothing it declared.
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
    // Merge the new top-level declarations into the per-tab sandbox.
    // The filter pass drops any non-serializable values defensively.
    const safeDelta = extractSerializableDelta(sessionDelta);
    // Capture the produced keys BEFORE the cap merge so the
    // variable-flow chip reflects exactly what this cell declared. The
    // cap merge below can only ever drop OLDER keys, never these.
    const producedKeys = Object.keys(safeDelta);
    session.sandbox = enforceSandboxCap({ ...session.sandbox, ...safeDelta });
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
  sandbox: Record<string, unknown>
): Record<string, unknown> {
  const keys = Object.keys(sandbox);
  if (keys.length <= MAX_NOTEBOOK_SANDBOX_KEYS) return sandbox;
  const trimmed: Record<string, unknown> = {};
  // Keep the LAST `MAX_NOTEBOOK_SANDBOX_KEYS` keys — most recent
  // declarations win, matching Jupyter's "later cell shadows earlier"
  // intuition.
  const kept = keys.slice(keys.length - MAX_NOTEBOOK_SANDBOX_KEYS);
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
