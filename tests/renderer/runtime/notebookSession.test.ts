/**
 * runner-owned session manager coverage.
 *
 * Tests the pure helpers (`composeNotebookCellSource`,
 * `rewriteTopLevelDeclarationsForSession`, `extractSerializableDelta`)
 * + the manager via a stubbed `runnerManager.execute`.
 *
 * @vitest-environment node
 *
 * The node environment is load-bearing: esbuild refuses to run under jsdom
 * (`new TextEncoder().encode('') instanceof Uint8Array` is false there,
 * which esbuild treats as a broken host), and the type-stripping cases below
 * are only worth anything against the REAL transpiler. This file touches no
 * DOM, so node costs it nothing.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The browser loader resolves the wasm through `new URL(..., import.meta.url)`,
// which has no meaning here. Swap in the same esbuild, initialised the way
// node can: the transpiler under test stays real, only its fetch does not.
vi.mock('../../../src/renderer/runners/esbuildLoader', async () => {
  const esbuild = await import('esbuild-wasm');
  await esbuild.initialize({}).catch(() => {});
  return { loadEsbuild: async () => esbuild };
});

const mockResetScope = vi.fn();
vi.mock('../../../src/renderer/runners', () => {
  return {
    runnerManager: {
      execute: vi.fn(),
      stop: vi.fn(),
      // The session reaches the Python runner to reset a notebook's
      // kernel scope on dispose / restart.
      getPythonRunner: vi.fn(() => ({ resetScope: mockResetScope })),
    },
  };
});

// The SQL cell branch calls `executeQuery` from the DuckDB client.
// Mock just that export so the session tests never stand up the WASM engine.
vi.mock('../../../src/renderer/runtime/duckdbClient', () => {
  return { executeQuery: vi.fn(), getDuckDbDataGeneration: vi.fn(() => 7) };
});

import {
  composeNotebookCellProgram,
  composeNotebookCellSource,
  disposeNotebookSession,
  extractSerializableDelta,
  getNotebookSessionKeys,
  getNotebookSessionSnapshotForTests,
  isNotebookRunnableLanguage,
  MAX_NOTEBOOK_SANDBOX_KEYS,
  NOTEBOOK_CELL_STATUSES,
  resetNotebookSessionsForTests,
  rewriteTopLevelDeclarationsForSession,
  runNotebookCell,
  stopNotebookRun,
  transpileTypescriptCell,
} from '../../../src/renderer/runtime/notebookSession';
import { runnerManager } from '../../../src/renderer/runners';
import { safeJsWorkerStructuredResult } from '../../../src/renderer/workers/js-worker-serialization';
import { JS_WORKER_USER_SOURCE } from '../../../src/shared/sourcePosition';
import {
  claimNotebookRunner,
  notebookRunnerOwner,
  resetNotebookRunnerLocksForTests,
} from '../../../src/renderer/stores/notebookRunnerLockStore';
import { executeQuery } from '../../../src/renderer/runtime/duckdbClient';
import type { NotebookCellLanguage } from '../../../src/shared/notebook';
import { parse } from 'acorn';

const mockExecuteQuery = executeQuery as unknown as ReturnType<typeof vi.fn>;

/** Build a DuckDbExecuteOutcome-shaped stub for the SQL cell tests. */
function sqlOutcome(
  overrides: Partial<{
    status: string;
    rows: Array<Record<string, unknown>>;
    columns: unknown[];
    rowCount: number;
    tooLarge: boolean;
    errorMessage: string;
  }> = {}
): unknown {
  return {
    status: 'success',
    rows: [],
    columns: [],
    rowCount: 0,
    durationMs: 1,
    tooLarge: false,
    statementCount: 1,
    ...overrides,
  };
}

const mockExecute = runnerManager.execute as unknown as ReturnType<typeof vi.fn>;
const mockStop = runnerManager.stop as unknown as ReturnType<typeof vi.fn>;

/**
 * Whether a source string parses at all, under the same rules the composed
 * cell body runs under: it is an `AsyncFunction` body, so top-level `await`
 * and `return` are legal there. Used by the round-trip
 * guard to assert the rewriter introduces no new syntax error.
 *
 * The compiler-based version of this helper counted `parseDiagnostics`, a
 * field the TypeScript typings never exposed. acorn throws on the first
 * syntax error, which is the same signal through a public API.
 */
function parses(source: string): boolean {
  try {
    parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
    });
    return true;
  } catch {
    return false;
  }
}

async function executeComposedNotebookSource(
  source: string
): Promise<{ sessionDelta: unknown }> {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as
    new (body: string) => () => Promise<{ sessionDelta: unknown }>;
  const fn = new AsyncFunction(await composeNotebookCellSource(source, {}));
  return fn();
}

describe('notebookSession closed enums', () => {
  it('NOTEBOOK_CELL_STATUSES stays the canonical tuple', () => {
    expect([...NOTEBOOK_CELL_STATUSES].sort()).toEqual(
      ['error', 'ok', 'stopped'].sort()
    );
  });

  it('isNotebookRunnableLanguage runs JS + TS + Python ', () => {
    expect(isNotebookRunnableLanguage('javascript')).toBe(true);
    // TypeScript is type-stripped + run through the JS pipeline.
    expect(isNotebookRunnableLanguage('typescript')).toBe(true);
    // Python runs independently through the Python runner.
    expect(isNotebookRunnableLanguage('python')).toBe(true);
  });
});

describe('rewriteTopLevelDeclarationsForSession', () => {
  it('captures top-level `const` assignments into _sessionDelta', async () => {
    const out = await rewriteTopLevelDeclarationsForSession('const x = 1;');
    expect(out).toContain('_sessionDelta.x = x');
  });

  it('captures top-level `let` assignments', async () => {
    const out = await rewriteTopLevelDeclarationsForSession('let y = 2;');
    expect(out).toContain('_sessionDelta.y = y');
  });

  it('captures top-level function declarations', async () => {
    const out = await rewriteTopLevelDeclarationsForSession('function foo() { return 1; }');
    expect(out).toContain('_sessionDelta.foo = foo');
  });

  it('captures top-level async function declarations', async () => {
    const out = await rewriteTopLevelDeclarationsForSession('async function bar() { return 1; }');
    expect(out).toContain('_sessionDelta.bar = bar');
  });

  it('captures top-level `var` declarations', async () => {
    const out = await rewriteTopLevelDeclarationsForSession('var v = 3;');
    expect(out).toContain('_sessionDelta.v = v');
  });

  it('captures multi-line declarations (previously skipped)', async () => {
    const src = 'const obj = {\n  a: 1,\n};';
    const out = await rewriteTopLevelDeclarationsForSession(src);
    expect(out).toContain('_sessionDelta.obj = obj');
    // The injection lands AFTER the full declaration, not mid-literal.
    expect(out).not.toContain('_sessionDelta.obj = obj;\n  a:');
  });

  it('captures `class` declarations (previously skipped)', async () => {
    const out = await rewriteTopLevelDeclarationsForSession('class Greeter { hi() { return 1; } }');
    expect(out).toContain('_sessionDelta.Greeter = Greeter');
  });

  it('captures object destructuring incl. renamed + rest ', async () => {
    const out = await rewriteTopLevelDeclarationsForSession(
      'const { a, b: c, ...rest } = obj;'
    );
    expect(out).toContain('_sessionDelta.a = a');
    expect(out).toContain('_sessionDelta.c = c'); // renamed binding, not `b`
    expect(out).not.toContain('_sessionDelta.b = b');
    expect(out).toContain('_sessionDelta.rest = rest');
  });

  it('captures array destructuring and skips holes ', async () => {
    const out = await rewriteTopLevelDeclarationsForSession('const [x, , y] = arr;');
    expect(out).toContain('_sessionDelta.x = x');
    expect(out).toContain('_sessionDelta.y = y');
  });

  it('captures multiple declarators in one statement', async () => {
    const out = await rewriteTopLevelDeclarationsForSession('let p = 1, q = 2;');
    expect(out).toContain('_sessionDelta.p = p');
    expect(out).toContain('_sessionDelta.q = q');
  });

  it('leaves declarations nested inside a block local', async () => {
    // A real nested decl (inside an `if` block) is NOT a top-level
    // statement, so it is never hoisted — unlike the regex,
    // which used a crude column-zero proxy.
    const out = await rewriteTopLevelDeclarationsForSession(
      'if (true) {\n  const nested = 1;\n}'
    );
    expect(out).not.toContain('_sessionDelta.nested');
  });

  it('hoists an indented top-level declaration (AST, not column-zero)', async () => {
    // Leading whitespace is trivia; this is still a top-level statement.
    const out = await rewriteTopLevelDeclarationsForSession('  const indented = 1;');
    expect(out).toContain('_sessionDelta.indented = indented');
  });

  it('returns the source unchanged when there are no top-level declarations', async () => {
    const src = 'console.log(1 + 2);';
    expect(await rewriteTopLevelDeclarationsForSession(src)).toBe(src);
  });

  it('returns parse-broken input unchanged instead of splicing into a recovery tree', async () => {
    const src = 'const broken = {';
    expect(await rewriteTopLevelDeclarationsForSession(src)).toBe(src);
  });

  // The injection must never corrupt the source: the rewriter
  // introduces no NEW syntax error vs the input (re-parsed with the TS
  // parser). Guards against a future regression that splices a broken
  // assignment mid-expression.
  it('introduces no new syntax errors for every shape', async () => {
    const inputs = [
      'const x = 1;',
      'const { a, b: c, ...rest } = obj;',
      'const [x, , y] = arr;',
      'const obj = {\n  a: 1,\n};',
      'class Greeter { hi() { return 1; } }',
      'function foo() { return 1; }',
      'let p = 1, q = 2;',
      'var v = 3;',
      'console.log(1);',
    ];
    for (const input of inputs) {
      const rewritten = await rewriteTopLevelDeclarationsForSession(input);
      expect(parses(rewritten), input).toBe(parses(input));
    }
  });

  // A destructuring default with a side effect must run once.
  // The hoist reads the BOUND name (`a`), never re-invokes the default,
  // so the delta capture has no double-evaluation hazard.
  it('hoists a destructuring default by binding name, not re-eval', async () => {
    const out = await rewriteTopLevelDeclarationsForSession(
      'const { a = sideEffect() } = obj;'
    );
    expect(out).toContain('_sessionDelta.a = a');
    // The default expression is never duplicated into the capture.
    expect(out).not.toContain('_sessionDelta.a = sideEffect()');
    expect(out.match(/sideEffect\(\)/gu) ?? []).toHaveLength(1);
  });
});

describe('composeNotebookCellSource', () => {
  it('emits pull-in `let` by default and `const` for keys in constKeys', async () => {
    const composedLet = await composeNotebookCellSource('console.log(x);', {
      x: 21,
    });
    expect(composedLet).toContain('let x = 21;');
    const composedConst = await composeNotebookCellSource(
      'console.log(x);',
      { x: 21 },
      new Set(['x'])
    );
    expect(composedConst).toContain('const x = 21;');
  });

  it('skips sandbox keys that are not valid identifiers', async () => {
    const composed = await composeNotebookCellSource('console.log(1);', {
      'not valid': 1,
      ok: 2,
    });
    expect(composed).toContain('let ok = 2;');
    expect(composed).not.toContain("'not valid'");
  });

  it('wraps the user source in an async IIFE that returns sessionDelta', async () => {
    const composed = await composeNotebookCellSource('const x = 1;', {});
    expect(composed).toContain('(async () =>');
    expect(composed).toContain('return { thrown:');
    expect(composed).toContain('stdout: __notebook_console_buffer_stdout');
    expect(composed).toContain('sessionDelta: _sessionDelta');
  });

  it('truncates pull-ins after MAX_NOTEBOOK_SANDBOX_KEYS keys', async () => {
    const sandbox: Record<string, number> = {};
    for (let i = 0; i < MAX_NOTEBOOK_SANDBOX_KEYS + 10; i += 1) {
      sandbox[`k${i}`] = i;
    }
    const composed = await composeNotebookCellSource('void 0;', sandbox);
    expect(composed).not.toContain(`let k${MAX_NOTEBOOK_SANDBOX_KEYS + 1} =`);
  });

  it('re-running a cell that re-declares a sandbox key does not throw (regression)', async () => {
    // First run put `x` in the sandbox; the second run of the SAME cell
    // must not inject a pull-in next to the user's `let x = 1`.
    const source = 'let x = 1;';
    const composed = await composeNotebookCellSource(source, { x: 1 });
    expect(composed).not.toContain('  let x = 1;');
    expect(composed).not.toContain('  const x = 1;');
    const AsyncFunction = Object.getPrototypeOf(async function () {})
      .constructor as new (body: string) => () => Promise<{
      sessionDelta: Record<string, unknown>;
    }>;
    const result = await new AsyncFunction(composed)();
    expect(result.sessionDelta).toMatchObject({ x: 1 });
  });

  it('a later cell re-declaring a sandbox name shadows the pull-in instead of throwing', async () => {
    const composed = await composeNotebookCellSource('const y = 2;', {
      y: 1,
      z: 3,
    });
    // `y` is declared by the cell → no pull-in; `z` still flows in.
    expect(composed).not.toContain('let y = 1;');
    expect(composed).toContain('let z = 3;');
    const AsyncFunction = Object.getPrototypeOf(async function () {})
      .constructor as new (body: string) => () => Promise<{
      sessionDelta: Record<string, unknown>;
    }>;
    const result = await new AsyncFunction(composed)();
    expect(result.sessionDelta).toMatchObject({ y: 2 });
  });

  it('skips pull-ins for cell-declared functions, classes, and destructured bindings', async () => {
    const source = [
      'function fn() { return 1; }',
      'class Klass {}',
      'const { a, ...rest } = { a: 1, b: 2 };',
      'let pending;',
    ].join('\n');
    const composed = await composeNotebookCellSource(source, {
      fn: 'stale',
      Klass: 'stale',
      a: 'stale',
      rest: 'stale',
      pending: 'stale',
      keep: 'fresh',
    });
    expect(composed).not.toContain('let fn = "stale";');
    expect(composed).not.toContain('let Klass = "stale";');
    expect(composed).not.toContain('let a = "stale";');
    expect(composed).not.toContain('let rest = "stale";');
    expect(composed).not.toContain('let pending = "stale";');
    expect(composed).toContain('let keep = "fresh";');
  });

  it('skips cyclic sandbox values cleanly without overflowing the stack', async () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    const composed = await composeNotebookCellSource('console.log(ok);', {
      cyclic,
      ok: 42,
    });
    expect(composed).not.toContain('let cyclic =');
    expect(composed).toContain('let ok = 42;');
  });
});

describe('transpileTypescriptCell ', () => {
  it('type-strips a typed declaration to runnable JavaScript', async () => {
    const result = await transpileTypescriptCell('const x: number = 41 + 1;');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.js).toContain('const x = 41 + 1');
    expect(result.js).not.toContain(': number');
  });

  it('erases type-only constructs (interface / type) to nothing runnable', async () => {
    const result = await transpileTypescriptCell(
      'interface Point { x: number }\ntype Id = string;\nconst n = 1;'
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.js).not.toContain('interface');
    expect(result.js).not.toContain('type Id');
    expect(result.js).toContain('const n = 1');
  });

  it('erases type-only imports/exports without emitting a runtime module marker', async () => {
    const result = await transpileTypescriptCell(
      'import type { Foo } from "./types";\nexport type Bar = Foo;\nconst n: number = 1;'
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.js).toContain('const n = 1');
    expect(result.js).not.toContain('import type');
    expect(result.js).not.toContain('export type');
    expect(result.js).not.toContain('export {}');
  });

  it('emits a serializable runtime value for `enum` so it crosses cells', async () => {
    const result = await transpileTypescriptCell('enum Color { Red, Green }');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // enum lowers to a `var Color` IIFE — a plain object the rewriter
    // captures + the JSON sandbox round-trips after the IIFE initializes it.
    expect(result.js).toContain('var Color');
    const executed = await executeComposedNotebookSource(result.js);
    const safe = extractSerializableDelta(executed.sessionDelta);
    expect(safe.Color).toMatchObject({ Red: 0, Green: 1 });
  });

  it('lowers a `namespace` to a captured object', async () => {
    const result = await transpileTypescriptCell(
      'namespace NS { export const v = 1; }'
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const executed = await executeComposedNotebookSource(result.js);
    const safe = extractSerializableDelta(executed.sessionDelta);
    expect(safe.NS).toMatchObject({ v: 1 });
  });

  it('surfaces a syntax error with a 1-based line:col position', async () => {
    const result = await transpileTypescriptCell('const y: number = ;');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain('TypeScript:');
    // The position suffix points at the offending line:col (1-based).
    expect(result.message).toMatch(/\(1:\d+\)/);
  });
});

describe('extractSerializableDelta', () => {
  it('keeps primitives, plain objects, and arrays', () => {
    const safe = extractSerializableDelta({
      a: 1,
      b: 'x',
      c: [1, 2, 3],
      d: { nested: true },
    });
    expect(safe).toEqual({
      a: 1,
      b: 'x',
      c: [1, 2, 3],
      d: { nested: true },
    });
  });

  it('drops functions, retains primitives next to non-serializable neighbors', () => {
    const raw = {
      keep: 1,
      fn: () => 1,
      sym: Symbol('s'),
    };
    const safe = extractSerializableDelta(raw);
    expect(safe.keep).toBe(1);
    expect(safe.fn).toBeUndefined();
    expect(safe.sym).toBeUndefined();
  });

  it('returns {} for non-object inputs', () => {
    expect(extractSerializableDelta(null)).toEqual({});
    expect(extractSerializableDelta('string')).toEqual({});
    expect(extractSerializableDelta([1, 2, 3])).toEqual({});
  });
});

describe('runNotebookCell + session manager', () => {
  beforeEach(() => {
    resetNotebookSessionsForTests();
    mockExecute.mockReset();
  });
  afterEach(() => {
    resetNotebookSessionsForTests();
  });

  it('rejects a non-code-cell language with `language-not-supported`', async () => {
    const result = await runNotebookCell({
      tabId: 'tab-1',
      // All three real code-cell languages (JS / TS / Python) now run, so
      // the reject path is exercised with an out-of-enum language cast.
      language: 'ruby' as NotebookCellLanguage,
      source: 'puts 1',
    });
    expect(result).toEqual({ ok: false, reason: 'language-not-supported' });
  });

  it('runs a Python cell through the python runner, independent of the JS sandbox ', async () => {
    mockExecute.mockResolvedValue({
      kind: 'ok',
      result: 'hello',
      // Runner stdout/stderr entries preserve console-arg boundaries:
      // `{ args: string[] }` per entry (see flattenStdoutText).
      stdout: [{ args: ['hello'] }],
      stderr: [],
    });
    const result = await runNotebookCell({
      tabId: 'tab-py',
      language: 'python',
      source: 'print("hello")',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outcome.status).toBe('ok');
    expect(result.outcome.stdout).toEqual(['hello']);
    // Generator/transform independence: Python never feeds the JS sandbox.
    expect(result.outcome.producedKeys).toEqual([]);
    expect(getNotebookSessionKeys('tab-py')).toEqual([]);
    // Routed to the python runner with the RAW source (no JS compose) and
    // WITHOUT the JS-only structured-result channel.
    expect(mockExecute.mock.calls[0]?.[0]).toBe('python');
    expect(mockExecute.mock.calls[0]?.[1]).toBe('print("hello")');
    // The cell runs against a per-notebook kernel scope keyed by tabId.
    expect(mockExecute.mock.calls[0]?.[2]).toMatchObject({
      language: 'python',
      scopeId: 'tab-py',
    });
    expect(mockExecute.mock.calls[0]?.[2]).not.toHaveProperty(
      'captureStructuredResult'
    );
  });

  it('names what a Python cell made: functions, classes, import aliases and chained targets', async () => {
    mockExecute.mockResolvedValue({ kind: 'ok', result: '', stdout: [], stderr: [] });
    const result = await runNotebookCell({
      tabId: 'tab-py-made',
      language: 'python',
      source: 'import math as m\nx = y = 2\ndef greet(name): print(name)\nclass Box: pass',
    });
    expect(result.ok && result.outcome.producedKeys).toEqual(['m', 'x', 'y', 'greet', 'Box']);
  });

  it('disposing a notebook session resets its Python kernel scope', () => {
    mockResetScope.mockClear();
    disposeNotebookSession('tab-restart');
    expect(mockResetScope).toHaveBeenCalledWith('tab-restart');
  });

  it('discards a Python cell result after its notebook scope is disposed', async () => {
    let finishPython!: (value: unknown) => void;
    mockExecute.mockImplementationOnce(() => new Promise(resolve => {
      finishPython = resolve;
    }));
    const pending = runNotebookCell({
      tabId: 'tab-python-closed',
      language: 'python',
      source: 'print("late")',
    });
    await vi.waitFor(() => expect(mockExecute).toHaveBeenCalledTimes(1));
    disposeNotebookSession('tab-python-closed');
    finishPython({ kind: 'ok', stdout: [{ args: ['late'] }], stderr: [] });

    expect(await pending).toEqual({ ok: false, reason: 'session-disposed' });
    expect(mockExecute.mock.calls[0]?.[2]).toMatchObject({ scopeId: 'tab-python-closed' });
  });

  it('surfaces a Python runtime error on the cell outcome ', async () => {
    mockExecute.mockResolvedValue({
      kind: 'ok',
      result: '',
      stdout: [],
      stderr: [{ args: ['Traceback (most recent call last):'] }],
      error: { message: "NameError: name 'x' is not defined" },
    });
    const result = await runNotebookCell({
      tabId: 'tab-py-err',
      language: 'python',
      source: 'print(x)',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outcome.status).toBe('error');
    expect(result.outcome.errorMessage).toContain('NameError');
    expect(result.outcome.stderr).toContain(
      "NameError: name 'x' is not defined"
    );
  });

  it('maps a stopped Python run to a stopped outcome ', async () => {
    // The real Python runner returns `runnerStoppedResult`: `cancelled:
    // true` WITH an `error.message` set (the "stopped" message). The
    // branch must check `cancelled` BEFORE `error.message`, so the outcome
    // is `stopped`, not `error`. Mocking the authentic shape locks that
    // precedence in (a `kind: 'stopped'` mock would not have caught it).
    mockExecute.mockResolvedValue({
      kind: 'stopped',
      result: undefined,
      stdout: [],
      stderr: [],
      cancelled: true,
      error: { message: 'Execution stopped' },
    });
    const result = await runNotebookCell({
      tabId: 'tab-py-stop',
      language: 'python',
      source: 'while True: pass',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outcome.status).toBe('stopped');
    // The stop message must NOT leak onto stderr as if it were an error.
    expect(result.outcome.stderr).toEqual([]);
  });

  it('keeps Python isolated from the JS cross-cell sandbox ', async () => {
    // A JS cell declares `x`; a later Python cell must NOT see it injected
    // and must NOT mutate the JS sandbox.
    mockExecute.mockResolvedValueOnce({
      kind: 'ok',
      result: '{ "sessionDelta": { "x": 1 } }',
      structuredResult: { stdout: [], stderr: [], sessionDelta: { x: 1 } },
      stdout: [],
      stderr: [],
    });
    await runNotebookCell({
      tabId: 'tab-mix',
      language: 'javascript',
      source: 'const x = 1;',
    });
    mockExecute.mockResolvedValueOnce({
      kind: 'ok',
      result: '',
      stdout: [{ args: ['ok'] }],
      stderr: [],
    });
    await runNotebookCell({
      tabId: 'tab-mix',
      language: 'python',
      source: 'print("ok")',
    });
    // The python run received the raw source, not a composed JS prelude
    // carrying `x`.
    const pythonSource = String(mockExecute.mock.calls[1]?.[1] ?? '');
    expect(pythonSource).toBe('print("ok")');
    // The JS sandbox still holds only `x` (python added nothing).
    expect(getNotebookSessionKeys('tab-mix')).toEqual(['x']);
  });

  it('records ok + merges sessionDelta into the per-tab sandbox', async () => {
    mockExecute.mockResolvedValue({
      kind: 'ok',
      // Faithful worker shape : `result` is a truncatable
      // display STRING; the live `{ stdout, stderr, sessionDelta }` rides
      // the dedicated `structuredResult` channel. The cross-cell merge
      // reads `structuredResult` — NOT `result` — so a stale mock that
      // put the object in `result` would (and historically did) hide the
      // truncation bug.
      result: '{\n  "stdout": ["42"],\n  "stderr": [],\n  "sessionDelta": { "x": 42 }\n}',
      structuredResult: {
        stdout: ['42'],
        stderr: [],
        sessionDelta: { x: 42 },
      },
      stdout: [],
      stderr: [],
    });
    const result = await runNotebookCell({
      tabId: 'tab-ok',
      language: 'javascript',
      source: 'const x = 42; console.log(x);',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outcome.status).toBe('ok');
    expect(result.outcome.stdout).toEqual(['42']);
    expect(getNotebookSessionKeys('tab-ok')).toContain('x');
    expect(getNotebookSessionSnapshotForTests('tab-ok')?.x).toBe(42);
    // The run must opt into the structured channel, else the worker
    // only sends the truncatable display string and the delta is lost.
    expect(mockExecute.mock.calls[0]?.[2]).toMatchObject({
      captureStructuredResult: true,
    });
  });

  it('does NOT merge from the display string when structuredResult is absent', async () => {
    // Regression guard for the earlier bug: the worker only
    // ever returned the delta inside the `result` DISPLAY STRING (which it
    // truncates at MAX_RESULT_BYTES), and the merge read it as if it were a
    // structured object — so nothing ever shared cross-cell in the real
    // app. The fix reads the dedicated `structuredResult` channel. Proving
    // a string-only `result` merges NOTHING locks that in: if a future
    // change reintroduces display-string parsing, this goes red.
    mockExecute.mockResolvedValue({
      kind: 'ok',
      result: '{\n  "sessionDelta": { "leaked": 1 }\n}',
      // structuredResult intentionally omitted (old worker shape).
      stdout: [],
      stderr: [],
    });
    const result = await runNotebookCell({
      tabId: 'tab-nostruct',
      language: 'javascript',
      source: 'const leaked = 1;',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outcome.status).toBe('ok');
    expect(getNotebookSessionKeys('tab-nostruct')).toEqual([]);
  });

  it('cell 2 reads cell 1 declarations via the pull-in step', async () => {
    mockExecute
      .mockResolvedValueOnce({
        kind: 'ok',
        result: '{ "sessionDelta": { "secret": 7 } }',
        structuredResult: { stdout: [], stderr: [], sessionDelta: { secret: 7 } },
        stdout: [],
        stderr: [],
      })
      .mockResolvedValueOnce({
        kind: 'ok',
        result: '{ "stdout": ["7"] }',
        structuredResult: { stdout: ['7'], stderr: [], sessionDelta: {} },
        stdout: [],
        stderr: [],
      });
    await runNotebookCell({
      tabId: 'tab-chain',
      language: 'javascript',
      source: 'const secret = 7;',
    });
    await runNotebookCell({
      tabId: 'tab-chain',
      language: 'javascript',
      source: 'console.log(secret);',
    });
    const composedForSecond = String(mockExecute.mock.calls[1]?.[1] ?? '');
    expect(composedForSecond).toContain('const secret = 7;');
  });

  it('shares JS declarations within one notebook but not a different tab', async () => {
    mockExecute
      .mockResolvedValueOnce({
        kind: 'ok',
        structuredResult: { stdout: [], stderr: [], sessionDelta: { secret: 7 } },
        stdout: [],
        stderr: [],
      })
      .mockResolvedValueOnce({
        kind: 'ok',
        structuredResult: { stdout: [], stderr: [], sessionDelta: { other: 1 } },
        stdout: [],
        stderr: [],
      })
      .mockResolvedValueOnce({
        kind: 'ok',
        structuredResult: { stdout: ['7'], stderr: [], sessionDelta: {} },
        stdout: [],
        stderr: [],
      });

    await runNotebookCell({ tabId: 'tab-a', language: 'javascript', source: 'const secret = 7;' });
    await runNotebookCell({ tabId: 'tab-b', language: 'javascript', source: 'const other = 1;' });
    await runNotebookCell({ tabId: 'tab-a', language: 'javascript', source: 'console.log(secret);' });

    expect(String(mockExecute.mock.calls[1]?.[1])).not.toContain('const secret = 7;');
    expect(String(mockExecute.mock.calls[2]?.[1])).toContain('const secret = 7;');
    expect(getNotebookSessionKeys('tab-a')).toEqual(['secret']);
    expect(getNotebookSessionKeys('tab-b')).toEqual(['other']);
  });

  it('type-strips a TypeScript cell before the runner + merges its delta', async () => {
    mockExecute.mockResolvedValue({
      kind: 'ok',
      result: '{ "sessionDelta": { "n": 7 } }',
      structuredResult: { stdout: [], stderr: [], sessionDelta: { n: 7 } },
      stdout: [],
      stderr: [],
    });
    const result = await runNotebookCell({
      tabId: 'tab-ts',
      language: 'typescript',
      source: 'const n: number = 7;',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outcome.status).toBe('ok');
    // The source handed to the runner is type-stripped JavaScript.
    const composed = String(mockExecute.mock.calls[0]?.[1] ?? '');
    expect(composed).not.toContain(': number');
    expect(composed).toContain('const n = 7');
    // Cross-cell delta still merges (TS rides the same structured channel).
    expect(getNotebookSessionKeys('tab-ts')).toContain('n');
  });

  it('surfaces a TypeScript syntax error as an error outcome, never reaching the runner', async () => {
    mockExecute.mockClear();
    const result = await runNotebookCell({
      tabId: 'tab-ts-err',
      language: 'typescript',
      source: 'const broken: number = ;',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outcome.status).toBe('error');
    expect(result.outcome.errorMessage).toContain('TypeScript:');
    expect(result.outcome.answers).toEqual([
      expect.objectContaining({ line: 1, kind: 'error', text: expect.stringContaining('TypeScript:') }),
    ]);
    // A transpile failure short-circuits before the worker round-trip.
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('answers a TypeScript syntax error on the line the compiler names', async () => {
    const result = await runNotebookCell({
      tabId: 'tab-ts-err-line',
      language: 'typescript',
      source: 'const ok = 1;\nconst broken: number = ;',
    });
    if (!result.ok) throw new Error('expected an outcome');
    expect(result.outcome.answers?.map(answer => [answer.line, answer.kind])).toEqual([[2, 'error']]);
  });

  it('records error + propagates the error message to stderr', async () => {
    mockExecute.mockResolvedValue({
      kind: 'error',
      error: { message: 'ReferenceError: ouch' },
      stdout: [],
      stderr: [],
    });
    const result = await runNotebookCell({
      tabId: 'tab-err',
      language: 'javascript',
      source: 'throw new Error("boom");',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outcome.status).toBe('error');
    expect(result.outcome.stderr).toContain('ReferenceError: ouch');
  });

  it('keeps the answers before a throw and answers the throw on its own line', async () => {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (body: string) => () => Promise<unknown>;
    // Runs the composed body the way the worker does, under its user-code source URL.
    mockExecute.mockImplementation(async (_language: string, body: string) => ({
      kind: 'ok',
      structuredResult: await new AsyncFunction(`${body}\n//# sourceURL=lingua-user-code`)(),
      stdout: [],
      stderr: [],
    }));
    const result = await runNotebookCell({
      tabId: 'tab-throw',
      language: 'javascript',
      source: "const prices = [12, 7.5, 30];\nprices.length\nconsole.log('before')\nconst gone = null;\ngone.size\n'never'",
    });
    mockExecute.mockReset();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outcome.status).toBe('error');
    expect(result.outcome.errorMessage).toMatch(/null/);
    expect(result.outcome.stdout).toEqual(['before']);
    expect(result.outcome.answers?.map(answer => [answer.line, answer.kind, answer.text.split(':')[0]])).toEqual([
      [2, 'value', '3'],
      [3, 'output', 'before'],
      [5, 'error', 'TypeError'],
    ]);
    // A cell that threw reports no success chips, while preserving bindings created before the throw.
    expect(result.outcome.producedKeys).toEqual([]);
    expect(getNotebookSessionKeys('tab-throw')).toEqual(['prices', 'gone']);
  });

  it('settles to an error outcome if runner execution rejects', async () => {
    mockExecute.mockRejectedValue(new Error('Runner unavailable'));
    const result = await runNotebookCell({
      tabId: 'tab-reject',
      language: 'javascript',
      source: 'const x = 1;',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outcome.status).toBe('error');
    expect(result.outcome.errorMessage).toBe('Runner unavailable');
    expect(result.outcome.stderr).toEqual(['Runner unavailable']);
    expect(getNotebookSessionKeys('tab-reject')).toEqual([]);
  });

  it('records stopped when the runner cancels mid-flight', async () => {
    mockExecute.mockResolvedValue({
      kind: 'stopped',
      cancelled: true,
      stdout: [],
      stderr: [],
    });
    const result = await runNotebookCell({
      tabId: 'tab-stop',
      language: 'javascript',
      source: 'while (true) {}',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outcome.status).toBe('stopped');
  });

  it('disposeNotebookSession drops the per-tab sandbox', async () => {
    mockExecute.mockResolvedValue({
      kind: 'ok',
      result: '{ "sessionDelta": { "z": 9 } }',
      structuredResult: { stdout: [], stderr: [], sessionDelta: { z: 9 } },
      stdout: [],
      stderr: [],
    });
    await runNotebookCell({
      tabId: 'tab-dispose',
      language: 'javascript',
      source: 'const z = 9;',
    });
    expect(getNotebookSessionKeys('tab-dispose')).toContain('z');
    disposeNotebookSession('tab-dispose');
    expect(getNotebookSessionKeys('tab-dispose')).toEqual([]);
  });

  it('rejects a late cell result after its notebook is disposed and reopened', async () => {
    let finishOldRun!: (value: unknown) => void;
    mockExecute
      .mockImplementationOnce(() => new Promise(resolve => {
        finishOldRun = resolve;
      }))
      .mockResolvedValueOnce({
        kind: 'ok',
        structuredResult: { stdout: ['fresh'], stderr: [], sessionDelta: { fresh: 2 } },
        stdout: [],
        stderr: [],
      });

    const oldRun = runNotebookCell({
      tabId: 'tab-reopened',
      language: 'javascript',
      source: 'const stale = 1;',
    });
    await vi.waitFor(() => expect(mockExecute).toHaveBeenCalledTimes(1));
    disposeNotebookSession('tab-reopened');

    const newRun = await runNotebookCell({
      tabId: 'tab-reopened',
      language: 'javascript',
      source: 'const fresh = 2;',
    });
    expect(newRun.ok).toBe(true);
    expect(getNotebookSessionKeys('tab-reopened')).toEqual(['fresh']);
    expect(String(mockExecute.mock.calls[1]?.[1])).not.toContain('const stale = 1;');

    finishOldRun({
      kind: 'ok',
      structuredResult: { stdout: ['stale'], stderr: [], sessionDelta: { stale: 1 } },
      stdout: [],
      stderr: [],
    });
    expect(await oldRun).toEqual({ ok: false, reason: 'session-disposed' });
    expect(getNotebookSessionKeys('tab-reopened')).toEqual(['fresh']);
  });

  describe('shared runner claims', () => {
    beforeEach(() => {
      resetNotebookRunnerLocksForTests();
      mockStop.mockReset();
    });

    it('rejects with runtime-busy while another notebook holds the runner', async () => {
      const release = claimNotebookRunner('javascript', 'other-notebook')!;
      const result = await runNotebookCell({
        tabId: 'tab-busy',
        language: 'typescript',
        source: 'const n: number = 1;',
      });
      expect(result).toEqual({ ok: false, reason: 'runtime-busy' });
      expect(mockExecute).not.toHaveBeenCalled();
      release();
    });

    it('holds the runner only while the cell runs', async () => {
      let settle!: (value: unknown) => void;
      mockExecute.mockImplementationOnce(() => new Promise(resolve => {
        settle = resolve;
      }));
      const run = runNotebookCell({ tabId: 'tab-hold', language: 'python', source: 'x = 1' });
      expect(notebookRunnerOwner('python')).toBe('tab-hold');
      await vi.waitFor(() => expect(mockExecute).toHaveBeenCalledTimes(1));
      settle({ kind: 'ok', stdout: [], stderr: [] });
      await run;
      expect(notebookRunnerOwner('python')).toBeNull();
    });

    it('stopNotebookRun stops only the runner the cell holds', async () => {
      mockExecute.mockImplementationOnce(() => new Promise(() => {}));
      void runNotebookCell({ tabId: 'tab-stop', language: 'python', source: 'while True: pass' });
      stopNotebookRun('tab-idle');
      expect(mockStop).not.toHaveBeenCalled();
      stopNotebookRun('tab-stop');
      expect(mockStop).toHaveBeenCalledTimes(1);
      expect(mockStop).toHaveBeenCalledWith('python');
    });

    it('disposing a notebook stops and releases the runner its cell holds', async () => {
      mockExecute.mockImplementationOnce(() => new Promise(() => {}));
      void runNotebookCell({ tabId: 'tab-close', language: 'javascript', source: 'for (;;) {}' });
      await vi.waitFor(() => expect(mockExecute).toHaveBeenCalledTimes(1));
      disposeNotebookSession('tab-close');
      expect(mockStop).toHaveBeenCalledWith('javascript');
      expect(notebookRunnerOwner('javascript')).toBeNull();
    });
  });
});

describe('runNotebookCell — SQL cells ', () => {
  beforeEach(() => {
    resetNotebookSessionsForTests();
    mockExecuteQuery.mockReset();
  });
  afterEach(() => {
    resetNotebookSessionsForTests();
  });

  it('treats sql as a runnable language', () => {
    expect(isNotebookRunnableLanguage('sql')).toBe(true);
  });

  it('discards a late SQL result after closing its notebook', async () => {
    let finishQuery!: (value: unknown) => void;
    mockExecuteQuery.mockImplementationOnce(() => new Promise(resolve => {
      finishQuery = resolve;
    }));
    const pending = runNotebookCell({
      tabId: 'tab-sql-closed',
      language: 'sql',
      source: 'SELECT 1;',
    });
    await vi.waitFor(() => expect(mockExecuteQuery).toHaveBeenCalledTimes(1));
    disposeNotebookSession('tab-sql-closed');
    finishQuery(sqlOutcome({ rows: [{ value: 1 }], rowCount: 1 }));

    expect(await pending).toEqual({ ok: false, reason: 'session-disposed' });
    expect(getNotebookSessionKeys('tab-sql-closed')).toEqual([]);
  });

  it('emits a result set as a JSON-array stdout entry (table output)', async () => {
    const rows = [
      { n: 1, label: 'a' },
      { n: 2, label: 'b' },
    ];
    mockExecuteQuery.mockResolvedValue(
      sqlOutcome({ rows, rowCount: rows.length })
    );
    const result = await runNotebookCell({
      tabId: 'tab-sql',
      language: 'sql',
      source: 'SELECT * FROM t;',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outcome.status).toBe('ok');
    expect(result.outcome.stdout).toHaveLength(1);
    // The single stdout entry is the JSON array → rich-output table.
    expect(JSON.parse(result.outcome.stdout[0]!)).toEqual(rows);
    expect(result.outcome.stderr).toEqual([]);
    // SQL never touches the JS sandbox.
    expect(result.outcome.producedKeys).toEqual([]);
    expect(getNotebookSessionKeys('tab-sql')).toEqual([]);
  });

  it('passes a per-cell timeout override through to executeQuery', async () => {
    mockExecuteQuery.mockResolvedValue(sqlOutcome({ rowCount: 0 }));
    await runNotebookCell({
      tabId: 'tab-sql-timeout',
      language: 'sql',
      source: 'SELECT 1;',
      timeoutMs: 1234,
    });
    expect(mockExecuteQuery).toHaveBeenCalledWith('SELECT 1;', {
      timeoutMs: 1234,
    });
  });

  it('summarises a zero-row (DDL/DML) statement instead of a table', async () => {
    mockExecuteQuery.mockResolvedValue(sqlOutcome({ rows: [], rowCount: 0 }));
    const result = await runNotebookCell({
      tabId: 'tab-ddl',
      language: 'sql',
      source: 'CREATE TABLE t (n INT);',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outcome.status).toBe('ok');
    expect(result.outcome.stdout).toEqual(['Query OK — 0 row(s).']);
  });

  it('emits non-finite values as text the rich table reads, and NULL as null', async () => {
    const rows = [{ x: 'Infinity' }, { x: 'NaN' }, { x: null }];
    mockExecuteQuery.mockResolvedValue(sqlOutcome({ rows, rowCount: 3 }));
    const result = await runNotebookCell({ tabId: 'tab-non-finite', language: 'sql', source: 'SELECT x FROM t;' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(JSON.parse(result.outcome.stdout[0]!)).toEqual(rows);
  });

  it('adds a truncation note when the result set is capped', async () => {
    const rows = [{ n: 1 }];
    mockExecuteQuery.mockResolvedValue(
      // Real DuckDB contract: a capped result reports status 'too-large'
      // (not 'success') with the preview rows + the full rowCount.
      sqlOutcome({ status: 'too-large', rows, rowCount: 5000, tooLarge: true })
    );
    const result = await runNotebookCell({
      tabId: 'tab-large',
      language: 'sql',
      source: 'SELECT * FROM big;',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outcome.stdout).toHaveLength(2);
    expect(result.outcome.stdout[1]).toContain('5000');
  });

  it('keeps the emitted rows valid JSON when the preview exceeds the text cap', async () => {
    // A full (un-capped by the engine) result whose serialized preview is
    // larger than MAX_NOTEBOOK_CELL_OUTPUT_TEXT_LENGTH. The old code sliced
    // the JSON string and appended an ellipsis, which broke JSON.parse and
    // made the table disappear; the fix drops whole rows so the payload
    // stays parseable.
    const rows = Array.from({ length: 400 }, (_, i) => ({
      id: i,
      blob: 'x'.repeat(100),
    }));
    mockExecuteQuery.mockResolvedValue(
      sqlOutcome({ rows, rowCount: rows.length })
    );
    const result = await runNotebookCell({
      tabId: 'tab-wide',
      language: 'sql',
      source: 'SELECT * FROM wide;',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outcome.status).toBe('ok');
    // stdout[0] must parse cleanly (never a sliced, ellipsis-terminated blob).
    const emitted = result.outcome.stdout[0]!;
    expect(emitted.length).toBeLessThanOrEqual(16 * 1024);
    const parsed = JSON.parse(emitted) as Array<Record<string, unknown>>;
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.length).toBeGreaterThan(0);
    expect(parsed.length).toBeLessThan(rows.length);
    // Rows are emitted from the top, unchanged.
    expect(parsed[0]).toEqual(rows[0]);
    // A note explains that only the first N of 400 rows are shown.
    expect(result.outcome.stdout[1]).toContain(String(rows.length));
    expect(result.outcome.stdout[1]).toContain(String(parsed.length));
  });

  it('surfaces a SQL error as an error outcome', async () => {
    mockExecuteQuery.mockResolvedValue(
      sqlOutcome({ status: 'sql-error', errorMessage: 'Catalog Error: no table' })
    );
    const result = await runNotebookCell({
      tabId: 'tab-err',
      language: 'sql',
      source: 'SELECT * FROM missing;',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outcome.status).toBe('error');
    expect(result.outcome.errorMessage).toBe('Catalog Error: no table');
    expect(result.outcome.stderr).toEqual(['Catalog Error: no table']);
    expect(result.outcome).not.toHaveProperty('fromConnection');
  });

  it('marks a run that read a connection, failed or not, so its output stays out of storage', async () => {
    mockExecuteQuery.mockResolvedValueOnce({ ...(sqlOutcome({ rows: [{ n: 1 }], rowCount: 1 }) as object), fromConnection: true });
    const ok = await runNotebookCell({ tabId: 'tab-remote-ok', language: 'sql', source: 'SELECT n FROM t;' });
    mockExecuteQuery.mockResolvedValueOnce({
      ...(sqlOutcome({ status: 'sql-error', errorMessage: 'ERROR: invalid input syntax' }) as object),
      fromConnection: true,
    });
    const failed = await runNotebookCell({ tabId: 'tab-remote-err', language: 'sql', source: 'SELECT n FROM t;' });
    expect(ok.ok && ok.outcome.fromConnection).toBe(true);
    expect(failed.ok && failed.outcome.fromConnection).toBe(true);
  });
});

describe('per-line answers', () => {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
    body: string
  ) => () => Promise<unknown>;

  /** Run the composed body the way the JS worker does, under its sourceURL. */
  function runLikeWorker(code: string): Promise<unknown> {
    return new AsyncFunction(`${code}\n//# sourceURL=${JS_WORKER_USER_SOURCE}`)();
  }

  beforeEach(() => {
    resetNotebookSessionsForTests();
    mockExecute.mockReset();
    mockExecuteQuery.mockReset();
  });
  afterEach(() => {
    resetNotebookSessionsForTests();
  });

  it('splices the cell in line for line and reports where it starts', async () => {
    const cell = 'const a = 1\nlet b = 2; // note\nfunction f() {}\nvar later;';
    const program = await composeNotebookCellProgram(cell, { prior: 3 });
    const lines = program.source.split('\n');
    expect(lines[program.userStartLine - 1]).toMatch(/^const a = 1;__notebook_capture_fns\.push\(/);
    expect(lines[program.userStartLine]).toMatch(/^let b = 2;;__notebook_capture_fns\.push\(.*\/\/ note$/);
    expect(lines[program.userStartLine + 2]).toMatch(/^var later;;__notebook_capture_fns\.push\(/);
    expect(lines[program.userStartLine - 2]).toMatch(/^ {2}let prior = 3; __notebook_inherited_fns\.push\(/);
  });

  it('runs a JavaScript cell and answers expressions and console lines on their lines', async () => {
    mockExecute.mockImplementation(async (_language: string, code: string) => ({
      stdout: [],
      stderr: [],
      executionTime: 1,
      structuredResult: await runLikeWorker(code),
    }));
    const result = await runNotebookCell({
      tabId: 'tab-answers',
      language: 'javascript',
      source: [
        "console.log('ready')",
        'const tickets = [151.2, 146.9]',
        'function warn() {',
        "  console.error('careful')",
        '}',
        'warn()',
        'tickets.length * 2',
        "'done'",
      ].join('\n'),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outcome.stdout).toEqual(['ready']);
    expect(result.outcome.answers).toEqual([
      { line: 1, kind: 'output', text: 'ready' },
      { line: 4, kind: 'error', text: 'careful' },
      { line: 7, kind: 'value', text: '4', type: 'number' },
      { line: 8, kind: 'value', text: '"done"', type: 'string' },
    ]);
    expect(getNotebookSessionKeys('tab-answers')).toEqual(['tickets']);
  });

  it('describes collections and errors by type', async () => {
    mockExecute.mockImplementation(async (_language: string, code: string) => ({
      stdout: [],
      stderr: [],
      executionTime: 1,
      structuredResult: await runLikeWorker(code),
    }));
    const result = await runNotebookCell({
      tabId: 'tab-types',
      language: 'javascript',
      source: "[1, 2, 3];\n({ a: 1 });\nnew Map([[1, 2]]);\nnew Error('nope');\nnull",
    });
    if (!result.ok) throw new Error('rejected');
    expect(result.outcome.answers).toEqual([
      { line: 1, kind: 'value', text: '[1,2,3]', type: 'array', size: 3 },
      { line: 2, kind: 'value', text: '{"a":1}', type: 'object', size: 1 },
      { line: 3, kind: 'value', text: '[[1,2]]', type: 'map', size: 1 },
      { line: 4, kind: 'error', text: 'Error: nope', type: 'error' },
      { line: 5, kind: 'value', text: 'null', type: 'null' },
    ]);
  });

  it('maps TypeScript answers back to the typed cell through the source map', async () => {
    mockExecute.mockImplementation(async (_language: string, code: string) => ({
      stdout: [],
      stderr: [],
      executionTime: 1,
      structuredResult: await runLikeWorker(code),
    }));
    const result = await runNotebookCell({
      tabId: 'tab-ts-answers',
      language: 'typescript',
      source: [
        'interface Order {',
        '  total: number;',
        '}',
        'const order: Order = { total: 21 };',
        '',
        'console.log(order.total)',
        'order.total * 2',
      ].join('\n'),
    });
    if (!result.ok) throw new Error('rejected');
    expect(result.outcome.answers).toEqual([
      { line: 6, kind: 'output', text: '21' },
      { line: 7, kind: 'value', text: '42', type: 'number' },
    ]);
  });

  it('answers a JavaScript error on the line that threw', async () => {
    mockExecute.mockImplementation(async (_language: string, code: string) => ({
      stdout: [],
      stderr: [],
      executionTime: 1,
      error: { message: 'boom', line: code.split('\n').findIndex(line => line.includes('throw')) + 1 },
    }));
    const result = await runNotebookCell({
      tabId: 'tab-throw',
      language: 'javascript',
      source: "const a = 1\nthrow new Error('boom')",
    });
    if (!result.ok) throw new Error('rejected');
    expect(result.outcome.answers).toEqual([{ line: 2, kind: 'error', text: 'boom' }]);
  });

  it('asks Python for assignment answers and reports the names it made', async () => {
    mockExecute.mockResolvedValue({
      stdout: [{ type: 'log', args: ['ready'], line: 1 }],
      stderr: [],
      executionTime: 1,
      magicResults: [
        { line: 2, value: '[151.2, 146.9, 130.86]', kind: 'autoLog' },
        { line: 3, value: '142.98666666666668', kind: 'autoLog' },
      ],
    });
    const result = await runNotebookCell({
      tabId: 'tab-py-answers',
      language: 'python',
      source: "print('ready')\ntickets = [151.2, 146.9, 130.86]\navg: float = mean(tickets)",
    });
    if (!result.ok) throw new Error('rejected');
    expect(mockExecute.mock.calls[0]?.[2]).toMatchObject({ autoLog: 'cell' });
    expect(result.outcome.answers).toEqual([
      { line: 1, kind: 'output', text: 'ready' },
      { line: 2, kind: 'value', text: '[151.2, 146.9, 130.86]', type: 'list', size: 3 },
      { line: 3, kind: 'value', text: '142.98666666666668', type: 'float' },
    ]);
    expect(result.outcome.producedKeys).toEqual(['tickets', 'avg']);
  });

  it('answers a CREATE TABLE with the table name and its rows × columns', async () => {
    mockExecuteQuery
      .mockResolvedValueOnce(sqlOutcome({ rows: [{ Count: '6' }], columns: [{}], rowCount: 1 }))
      .mockResolvedValueOnce(sqlOutcome({ rows: [{ c: 3 }], rowCount: 1 }));
    const result = await runNotebookCell({
      tabId: 'tab-sql-made',
      language: 'sql',
      source: 'CREATE TABLE by_city AS\nSELECT * FROM orders;',
    });
    if (!result.ok) throw new Error('rejected');
    // DuckDB reported the row count, so only the columns are asked for.
    expect(mockExecuteQuery.mock.calls[1]?.[0]).toBe('SELECT (SELECT count(*) FROM (DESCRIBE by_city)) AS c');
    expect(result.outcome.answers).toEqual([
      { line: 2, kind: 'table', text: 'by_city', rows: 6, columns: 3 },
    ]);
    expect(result.outcome.producedKeys).toEqual(['by_city']);
    expect(result.outcome.sqlEngineGeneration).toBe(7);
  });

  it('counts a made table when DuckDB reports no row count, and never counts a view', async () => {
    mockExecuteQuery
      .mockResolvedValueOnce(sqlOutcome())
      .mockResolvedValueOnce(sqlOutcome({ rows: [{ n: 0, c: 1 }], rowCount: 1 }));
    const table = await runNotebookCell({ tabId: 'tab-sql-empty', language: 'sql', source: 'CREATE TABLE t (a INT)' });
    if (!table.ok) throw new Error('rejected');
    expect(mockExecuteQuery.mock.calls[1]?.[0]).toBe(
      'SELECT (SELECT count(*) FROM t) AS n, (SELECT count(*) FROM (DESCRIBE t)) AS c'
    );
    expect(mockExecuteQuery).toHaveBeenCalledTimes(2);
    expect(table.outcome.answers).toEqual([{ line: 1, kind: 'table', text: 't', rows: 0, columns: 1 }]);

    mockExecuteQuery.mockReset();
    mockExecuteQuery.mockResolvedValueOnce(sqlOutcome()).mockResolvedValueOnce(sqlOutcome({ rows: [{ c: 2 }], rowCount: 1 }));
    const view = await runNotebookCell({ tabId: 'tab-sql-view', language: 'sql', source: 'CREATE VIEW v AS SELECT 1, 2' });
    if (!view.ok) throw new Error('rejected');
    expect(mockExecuteQuery.mock.calls[1]?.[0]).toBe('SELECT (SELECT count(*) FROM (DESCRIBE v)) AS c');
    expect(view.outcome.answers).toEqual([{ line: 1, kind: 'table', text: 'v', columns: 2 }]);
  });

  it('answers a query with its rows × columns on its first line', async () => {
    mockExecuteQuery.mockResolvedValue(
      sqlOutcome({ rows: [{ city: 'Cali', revenue: 1 }], columns: [{}, {}], rowCount: 12 })
    );
    const result = await runNotebookCell({
      tabId: 'tab-sql-read',
      language: 'sql',
      source: 'SELECT city,\n  revenue\nFROM by_city',
    });
    if (!result.ok) throw new Error('rejected');
    expect(mockExecuteQuery).toHaveBeenCalledTimes(1);
    expect(result.outcome.answers).toEqual([
      { line: 1, kind: 'result', text: '', rows: 12, columns: 2 },
    ]);
  });

  it('answers a SQL error on the line DuckDB names', async () => {
    mockExecuteQuery.mockResolvedValue(
      sqlOutcome({ status: 'sql-error', errorMessage: 'Parser Error: syntax error at "FRM"\n\nLINE 2: FRM t' })
    );
    const result = await runNotebookCell({ tabId: 'tab-sql-error', language: 'sql', source: 'SELECT *\nFRM t' });
    if (!result.ok) throw new Error('rejected');
    expect(result.outcome.answers).toEqual([
      { line: 2, kind: 'error', text: 'Parser Error: syntax error at "FRM"' },
    ]);
  });
});

describe('live shared-state capture, constKeys lifecycle, and structured types', () => {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
    body: string
  ) => () => Promise<unknown>;

  function wireLiveJsWorker() {
    mockExecute.mockImplementation(async (_language: string, code: string) => ({
      kind: 'ok',
      stdout: [],
      stderr: [],
      executionTime: 1,
      structuredResult: safeJsWorkerStructuredResult(
        await new AsyncFunction(`${code}\n//# sourceURL=${JS_WORKER_USER_SOURCE}`)()
      ),
    }));
  }

  beforeEach(() => {
    resetNotebookSessionsForTests();
    mockExecute.mockReset();
    mockExecuteQuery.mockReset();
  });

  afterEach(() => {
    resetNotebookSessionsForTests();
  });

  it('captures post-loop accumulators and same-cell reassignments', async () => {
    wireLiveJsWorker();
    const cell1 = await runNotebookCell({
      tabId: 'tab-accum',
      language: 'javascript',
      source: [
        'let total = 0;',
        'for (const x of [1, 2, 3]) { total += x; }',
        'let name = "alice";',
        'name = name.toUpperCase();',
      ].join('\n'),
    });
    expect(cell1.ok && cell1.outcome.status).toBe('ok');
    expect(cell1.ok && cell1.outcome.producedKeys).toEqual(['total', 'name']);

    const cell2 = await runNotebookCell({
      tabId: 'tab-accum',
      language: 'javascript',
      source: 'console.log(total, name);',
    });
    expect(cell2.ok && cell2.outcome.status).toBe('ok');
    expect(cell2.ok && cell2.outcome.stdout).toEqual(['6 ALICE']);
    expect(cell2.ok && cell2.outcome.producedKeys).toEqual([]);
  });

  it('persists cross-cell mutation of inherited const array and reassignment of inherited let', async () => {
    wireLiveJsWorker();
    await runNotebookCell({
      tabId: 'tab-mutate',
      language: 'javascript',
      source: 'const arr = [1];\nlet n = 0;',
    });

    const cell2 = await runNotebookCell({
      tabId: 'tab-mutate',
      language: 'javascript',
      source: 'arr.push(2);\nn += 1;',
    });
    expect(cell2.ok && cell2.outcome.status).toBe('ok');
    expect(cell2.ok && cell2.outcome.producedKeys).toEqual(['arr', 'n']);

    const cell3 = await runNotebookCell({
      tabId: 'tab-mutate',
      language: 'javascript',
      source: 'console.log(JSON.stringify(arr), n);',
    });
    expect(cell3.ok && cell3.outcome.status).toBe('ok');
    expect(cell3.ok && cell3.outcome.stdout).toEqual(['[1,2] 1']);
    expect(cell3.ok && cell3.outcome.producedKeys).toEqual([]);
  });

  it('preserves const immutability, clears constKeys on let redeclaration or SQL outputVar, and never freezes on pre-declaration throw', async () => {
    wireLiveJsWorker();
    await runNotebookCell({
      tabId: 'tab-const-life',
      language: 'javascript',
      source: 'const c = 1;\nlet x = 10;',
    });

    // Reassigning an inherited `const` preserves TypeError.
    const reassignConst = await runNotebookCell({
      tabId: 'tab-const-life',
      language: 'javascript',
      source: 'c = 2;',
    });
    expect(reassignConst.ok && reassignConst.outcome.status).toBe('error');
    expect(reassignConst.ok && reassignConst.outcome.errorMessage).toMatch(/constant/i);

    // Redeclaring with `let` clears constKeys so subsequent cells can reassign `c`.
    const redeclLet = await runNotebookCell({
      tabId: 'tab-const-life',
      language: 'javascript',
      source: 'let c = 2;',
    });
    expect(redeclLet.ok && redeclLet.outcome.status).toBe('ok');
    const reassignAfterLet = await runNotebookCell({
      tabId: 'tab-const-life',
      language: 'javascript',
      source: 'c = 3;',
    });
    expect(reassignAfterLet.ok && reassignAfterLet.outcome.status).toBe('ok');
    expect(getNotebookSessionSnapshotForTests('tab-const-life')?.c).toBe(3);

    // Throwing before `const x = 9` must NOT freeze inherited `let x`.
    const throwBeforeConst = await runNotebookCell({
      tabId: 'tab-const-life',
      language: 'javascript',
      source: 'throw new Error("stop");\nconst x = 9;',
    });
    expect(throwBeforeConst.ok && throwBeforeConst.outcome.status).toBe('error');
    const stillMutable = await runNotebookCell({
      tabId: 'tab-const-life',
      language: 'javascript',
      source: 'x += 5;',
    });
    expect(stillMutable.ok && stillMutable.outcome.status).toBe('ok');
    expect(getNotebookSessionSnapshotForTests('tab-const-life')?.x).toBe(15);

    // SQL outputVar binding over a previously `const` key clears constKeys.
    await runNotebookCell({
      tabId: 'tab-const-life',
      language: 'javascript',
      source: 'const rows = [1];',
    });
    mockExecuteQuery.mockResolvedValueOnce(sqlOutcome({ rows: [{ id: 1 }], rowCount: 1 }));
    await runNotebookCell({
      tabId: 'tab-const-life',
      cellId: 'sql-1',
      language: 'sql',
      source: 'SELECT 1 AS id;',
      outputVar: 'rows',
    });
    const mutateSqlRows = await runNotebookCell({
      tabId: 'tab-const-life',
      language: 'javascript',
      source: 'rows = [{ id: 2 }];',
    });
    expect(mutateSqlRows.ok && mutateSqlRows.outcome.status).toBe('ok');
    expect(getNotebookSessionSnapshotForTests('tab-const-life')?.rows).toEqual([{ id: 2 }]);
  });

  it('persists mutations made before a throw while keeping status error and empty producedKeys', async () => {
    wireLiveJsWorker();
    const cell1 = await runNotebookCell({
      tabId: 'tab-err-mut',
      language: 'javascript',
      source: 'let x = 1;\nx = 2;\nthrow new Error("boom");',
    });
    expect(cell1.ok).toBe(true);
    if (!cell1.ok) return;
    expect(cell1.outcome.status).toBe('error');
    expect(cell1.outcome.producedKeys).toEqual([]);
    expect(cell1.outcome.sandboxKeyCount).toBe(1);
    expect(cell1.outcome.answers).toEqual([
      { line: 2, kind: 'value', text: '2', type: 'number' },
      expect.objectContaining({ line: 3, kind: 'error', text: 'Error: boom' }),
    ]);

    const cell2 = await runNotebookCell({
      tabId: 'tab-err-mut',
      language: 'javascript',
      source: 'console.log(x);',
    });
    expect(cell2.ok && cell2.outcome.status).toBe('ok');
    expect(cell2.ok && cell2.outcome.stdout).toEqual(['2']);
  });

  it('round-trips Date, Invalid Date, Map, Set, NaN, Infinity, -0, undefined, BigInt, RegExp, TypedArrays, and ArrayBuffer across cells even alongside helper functions', async () => {
    wireLiveJsWorker();
    const cell1 = await runNotebookCell({
      tabId: 'tab-rich',
      language: 'javascript',
      source: [
        'function helper(v) { return v * 2; }',
        'const d = new Date("2026-06-15T12:00:00.000Z");',
        'const badDate = new Date(NaN);',
        'const m = new Map([["a", 1], ["b", 2]]);',
        'const s = new Set([10, 20]);',
        'const nanVal = NaN;',
        'const posInf = Infinity;',
        'const negInf = -Infinity;',
        'const negZero = -0;',
        'let undefVal;',
        'const big = 9007199254740993123n;',
        'const re = /foo\\d+/gi;',
        'const u8 = new Uint8Array([1, 2, 3]);',
        'const f64 = new Float64Array([1.5, NaN, -0, Infinity]);',
        'const bi64 = new BigInt64Array([-5n, 9n]);',
        'const buf = new Uint8Array([4, 5, 6]).buffer;',
      ].join('\n'),
    });
    expect(cell1.ok && cell1.outcome.status).toBe('ok');
    expect(cell1.ok && cell1.outcome.producedKeys).not.toContain('helper');

    // Cell 2 reads all rich values without touching them — none should appear in producedKeys.
    const cell2 = await runNotebookCell({
      tabId: 'tab-rich',
      language: 'javascript',
      source: [
        'const ok = [',
        '  d instanceof Date && d.toISOString() === "2026-06-15T12:00:00.000Z",',
        '  badDate instanceof Date && Number.isNaN(badDate.getTime()),',
        '  m instanceof Map && m.get("a") === 1 && m.get("b") === 2,',
        '  s instanceof Set && s.has(10) && s.has(20),',
        '  Number.isNaN(nanVal),',
        '  posInf === Infinity && negInf === -Infinity,',
        '  Object.is(negZero, -0),',
        '  undefVal === undefined,',
        '  big === 9007199254740993123n,',
        '  re instanceof RegExp && re.source === "foo\\\\d+" && re.flags === "gi",',
        '  u8 instanceof Uint8Array && u8[2] === 3,',
        '  f64 instanceof Float64Array && f64[0] === 1.5 && Number.isNaN(f64[1]) && Object.is(f64[2], -0) && f64[3] === Infinity,',
        '  bi64 instanceof BigInt64Array && bi64[0] === -5n && bi64[1] === 9n,',
        '  buf instanceof ArrayBuffer && new Uint8Array(buf)[1] === 5,',
        '].every(Boolean);',
        'console.log(String(ok));',
      ].join('\n'),
    });
    expect(cell2.ok && cell2.outcome.status).toBe('ok');
    expect(cell2.ok && cell2.outcome.stdout).toEqual(['true']);
    expect(cell2.ok && cell2.outcome.producedKeys).toEqual(['ok']);
  });

  it('handles 128 inherited keys + 1 new declaration without evicting the new key or marking untouched keys produced', async () => {
    wireLiveJsWorker();
    const decls = Array.from({ length: MAX_NOTEBOOK_SANDBOX_KEYS }, (_, i) => `const k${i} = ${i};`).join('\n');
    const cell1 = await runNotebookCell({
      tabId: 'tab-cap',
      language: 'javascript',
      source: decls,
    });
    expect(cell1.ok && cell1.outcome.sandboxKeyCount).toBe(MAX_NOTEBOOK_SANDBOX_KEYS);

    const cell2 = await runNotebookCell({
      tabId: 'tab-cap',
      language: 'javascript',
      source: 'const fresh = 999;',
    });
    expect(cell2.ok).toBe(true);
    if (!cell2.ok) return;
    expect(cell2.outcome.status).toBe('ok');
    expect(cell2.outcome.producedKeys).toEqual(['fresh']);
    expect(cell2.outcome.sandboxKeyCount).toBe(MAX_NOTEBOOK_SANDBOX_KEYS);
    const snapshot = getNotebookSessionSnapshotForTests('tab-cap');
    expect(snapshot?.fresh).toBe(999);
    expect('k0' in (snapshot ?? {})).toBe(false);

    // k0 was evicted from constKeys as well; re-declaring/binding or verifying remaining keys works cleanly.
    const cell3 = await runNotebookCell({
      tabId: 'tab-cap',
      language: 'javascript',
      source: 'console.log(fresh, k127);',
    });
    expect(cell3.ok && cell3.outcome.stdout).toEqual(['999 127']);
  });

  it('avoids TDZ on user shadowing of Map and Number, supports semicolon-less declarations, and preserves own __proto__ properties', async () => {
    wireLiveJsWorker();
    await runNotebookCell({
      tabId: 'tab-edge',
      language: 'javascript',
      source: [
        'const inheritedMap = new Map([["x", 42]])',
        'const inheritedNan = NaN',
        'const protoObj = Object.defineProperty({}, "__proto__", { value: { safe: true }, enumerable: true, writable: true, configurable: true })',
      ].join('\n'),
    });

    const cell2 = await runNotebookCell({
      tabId: 'tab-edge',
      language: 'javascript',
      source: [
        'class Map { tag() { return "user"; } }',
        'class Number { tag() { return "user"; } }',
        'const a = 1',
        'console.log(inheritedMap.get("x"), Object.is(inheritedNan, NaN), Object.prototype.hasOwnProperty.call(protoObj, "__proto__"), protoObj["__proto__"].safe, new Map().tag(), a)',
      ].join('\n'),
    });
    expect(cell2.ok && cell2.outcome.status).toBe('ok');
    expect(cell2.ok && cell2.outcome.stdout).toEqual(['42 true true true user 1']);
  });

  it('captures TypeScript enum/namespace cross-cell, allows re-running cells without Identifier errors, and keeps exact error line numbers', async () => {
    wireLiveJsWorker();
    const tsCell = await runNotebookCell({
      tabId: 'tab-ts-live',
      language: 'typescript',
      source: 'enum Status { Ready = 1, Done = 2 }\nnamespace Config { export const retries = 3; }',
    });
    expect(tsCell.ok && tsCell.outcome.status).toBe('ok');

    // Re-run the exact same TS cell — must not throw Identifier already declared.
    const rerun = await runNotebookCell({
      tabId: 'tab-ts-live',
      language: 'typescript',
      source: 'enum Status { Ready = 1, Done = 2 }\nnamespace Config { export const retries = 3; }',
    });
    expect(rerun.ok && rerun.outcome.status).toBe('ok');

    const readCell = await runNotebookCell({
      tabId: 'tab-ts-live',
      language: 'javascript',
      source: 'const x = 1\nconsole.log(Status.Done, Config.retries)\nthrow new Error("line3")',
    });
    expect(readCell.ok).toBe(true);
    if (!readCell.ok) return;
    expect(readCell.outcome.status).toBe('error');
    expect(readCell.outcome.stdout).toEqual(['2 3']);
    expect(readCell.outcome.answers).toEqual([
      { line: 2, kind: 'output', text: '2 3' },
      expect.objectContaining({ line: 3, kind: 'error', text: 'Error: line3' }),
    ]);
  });

  it('drops cyclic and exotic values cleanly in extractSerializableDelta', () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    class Custom {
      x = 1;
    }
    const safe = extractSerializableDelta({
      keep: new Date(1000),
      cyclic,
      custom: new Custom(),
      dv: new DataView(new ArrayBuffer(4)),
      promise: Promise.resolve(1),
    });
    expect(Object.keys(safe)).toEqual(['keep']);
    expect(safe.keep).toBeInstanceOf(Date);
    expect((safe.keep as Date).getTime()).toBe(1000);
  });

  it('drops cyclic, oversized sparse arrays, fake builtins, and uncloneable-element arrays whole without losing sibling bindings or thrown errors', async () => {
    wireLiveJsWorker();
    const cell1 = await runNotebookCell({
      tabId: 'tab-hardening',
      language: 'javascript',
      source: [
        'function helper() { return 1; }',
        'const cyclic = { a: 1 };',
        'cyclic.self = cyclic;',
        'const huge = new Array(10_000_000);',
        'const fakeDate = Object.create(Date.prototype);',
        'const fakeMap = Object.create(Map.prototype);',
        'const fakeSet = Object.create(Set.prototype);',
        'const fakeRe = Object.create(RegExp.prototype);',
        'const fakeBuf = Object.create(ArrayBuffer.prototype);',
        'const fakeU8 = Object.create(Uint8Array.prototype);',
        'const badArr = [() => 1, "second", "third"];',
        'const withUndef = [1, undefined, 3];',
        'const ok = 42;',
        'throw new Error("after-capture");',
      ].join('\n'),
    });
    expect(cell1.ok).toBe(true);
    if (!cell1.ok) return;
    expect(cell1.outcome.status).toBe('error');
    expect(cell1.outcome.errorMessage).toBe('after-capture');
    expect(cell1.outcome.producedKeys).toEqual([]);

    const snapshot = getNotebookSessionSnapshotForTests('tab-hardening');
    expect(snapshot).toEqual({ withUndef: [1, undefined, 3], ok: 42 });

    const cell2 = await runNotebookCell({
      tabId: 'tab-hardening',
      language: 'javascript',
      source: 'console.log(ok, withUndef.length, withUndef[1] === undefined, withUndef[2]);',
    });
    expect(cell2.ok && cell2.outcome.status).toBe('ok');
    expect(cell2.ok && cell2.outcome.stdout).toEqual(['42 3 true 3']);
  });

  it('survives hoisted var Map, TS enum Map, const __nb_Map, and __notebook_pullins collisions on rich pull-ins', async () => {
    wireLiveJsWorker();
    await runNotebookCell({
      tabId: 'tab-shadow-hoist',
      language: 'javascript',
      source: 'const m = new Map([["k", 7]]);',
    });

    const jsShadow = await runNotebookCell({
      tabId: 'tab-shadow-hoist',
      language: 'javascript',
      source: [
        'var Map = 123;',
        'const __nb_Map = 99;',
        'const __notebook_pullins = 5;',
        'console.log(m.get("k"), Map, __nb_Map, __notebook_pullins);',
      ].join('\n'),
    });
    expect(jsShadow.ok && jsShadow.outcome.status).toBe('ok');
    expect(jsShadow.ok && jsShadow.outcome.stdout).toEqual(['7 123 99 5']);

    const tsEnumShadow = await runNotebookCell({
      tabId: 'tab-shadow-hoist',
      language: 'typescript',
      source: 'enum Map { A = 1 }\nconsole.log(m.get("k"), Map.A);',
    });
    expect(tsEnumShadow.ok && tsEnumShadow.outcome.status).toBe('ok');
    expect(tsEnumShadow.ok && tsEnumShadow.outcome.stdout).toEqual(['7 1']);
  });

  it('prevents top-level const __proto__ from mutating _sessionDelta prototype and treats using declarations as const', async () => {
    wireLiveJsWorker();
    const protoCell = await runNotebookCell({
      tabId: 'tab-proto-decl',
      language: 'javascript',
      source: 'const __proto__ = { polluted: true };\nconst safe = 7;',
    });
    expect(protoCell.ok && protoCell.outcome.status).toBe('ok');
    expect(protoCell.ok && protoCell.outcome.producedKeys).toEqual(['safe']);
    const snapshot = getNotebookSessionSnapshotForTests('tab-proto-decl');
    expect(snapshot).toEqual({ safe: 7 });
    expect((snapshot as Record<string, unknown> & { polluted?: unknown })?.polluted).toBeUndefined();

    // `using` declarations are treated as const in the rewriter.
    const rewrittenUsing = await rewriteTopLevelDeclarationsForSession('using res = makeRes();');
    expect(rewrittenUsing).toContain('__notebook_declared_const.push("res")');
  });
});
