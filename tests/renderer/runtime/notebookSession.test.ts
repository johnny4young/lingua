/**
 * runner-owned session manager coverage.
 *
 * Tests the pure helpers (`composeNotebookCellSource`,
 * `collectTopLevelDeclarations`, `extractSerializableDelta`)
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
  collectTopLevelDeclarations,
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
  runNotebookCell,
  stopNotebookRun,
  transpileTypescriptCell,
} from '../../../src/renderer/runtime/notebookSession';
import { runnerManager } from '../../../src/renderer/runners';
import { safeJsWorkerStructuredResult } from '../../../src/renderer/workers/js-worker-shareable';
import { JS_WORKER_USER_SOURCE } from '../../../src/shared/sourcePosition';
import {
  claimNotebookRunner,
  notebookRunnerOwner,
  resetNotebookRunnerLocksForTests,
} from '../../../src/renderer/stores/notebookRunnerLockStore';
import { executeQuery } from '../../../src/renderer/runtime/duckdbClient';
import type { NotebookCellLanguage } from '../../../src/shared/notebook';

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

describe('collectTopLevelDeclarations', () => {
  it.each([
    ['const x = 1;', { x: true }],
    ['let p = 1, q;', { p: false, q: false }],
    ['  var v = 3;', { v: false }],
    ['using res = open();', { res: true }],
    ['function foo() {}\nasync function bar() {}\nclass Greeter {}', { foo: false, bar: false, Greeter: false }],
    ['const { a, b: c, d = sideEffect(), ...rest } = obj;', { a: true, c: true, d: true, rest: true }],
    ['const [x, , y] = arr;', { x: true, y: true }],
    ['if (true) {\n  const nested = 1;\n}\nfor (const i of []) {}', {}],
    ['console.log(1 + 2);', {}],
    ['const broken = {', {}],
  ])('reads the names of %j', (source, expected) => {
    expect(Object.fromEntries(collectTopLevelDeclarations(source))).toEqual(expected);
  });
});

describe('composeNotebookCellSource', () => {
  it('binds every sandbox key, constant only when it was declared so', async () => {
    const composed = await composeNotebookCellSource('console.log(x);', { x: 21, y: 2 }, new Set(['x']));
    expect(composed).toContain('const x = __lingua_inputs.x;');
    expect(composed).toContain('let y = __lingua_inputs.y;');
  });

  it('skips sandbox keys that are not valid identifiers', async () => {
    const composed = await composeNotebookCellSource('console.log(1);', {
      'not valid': 1,
      ok: 2,
    });
    expect(composed).toContain('let ok = __lingua_inputs.ok;');
    expect(composed).not.toContain('not valid');
  });

  it('wraps the user source in an async IIFE that returns sessionDelta', async () => {
    const composed = await composeNotebookCellSource('const x = 1;', {});
    expect(composed).toContain('(async () =>');
    expect(composed).toContain('return { stdout');
    expect(composed).toContain('sessionDelta: _sessionDelta');
  });

  it('truncates pull-ins after MAX_NOTEBOOK_SANDBOX_KEYS keys', async () => {
    const sandbox: Record<string, number> = {};
    for (let i = 0; i < MAX_NOTEBOOK_SANDBOX_KEYS + 10; i += 1) {
      sandbox[`k${i}`] = i;
    }
    const composed = await composeNotebookCellSource('void 0;', sandbox);
    expect(composed).not.toContain(`let k${MAX_NOTEBOOK_SANDBOX_KEYS} =`);
  });

  it('re-running a cell that re-declares a sandbox key does not throw (regression)', async () => {
    // First run put `x` in the sandbox; the second run of the SAME cell
    // must not bind `x` again next to the user's `let x = 1` —
    // that was a guaranteed `Identifier 'x' has already been declared`
    // on every second Run.
    const source = 'let x = 1;';
    const composed = await composeNotebookCellSource(source, { x: 1 });
    expect(composed).not.toContain('let x = __lingua_inputs');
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
    expect(composed).not.toContain('let y = __lingua_inputs');
    expect(composed).toContain('let z = __lingua_inputs.z;');
    const AsyncFunction = Object.getPrototypeOf(async function () {})
      .constructor as new (...args: string[]) => (inputs: unknown) => Promise<{
      sessionDelta: Record<string, unknown>;
    }>;
    const result = await new AsyncFunction('__lingua_inputs', composed)({ y: 1, z: 3 });
    expect(result.sessionDelta).toEqual({ y: 2 });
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
    expect(composed).not.toContain('let fn = __lingua_inputs');
    expect(composed).not.toContain('let Klass = __lingua_inputs');
    expect(composed).not.toContain('let a = __lingua_inputs');
    expect(composed).not.toContain('let rest = __lingua_inputs');
    expect(composed).not.toContain('let pending = __lingua_inputs');
    expect(composed).toContain('let keep = __lingua_inputs.keep;');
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
    expect(mockExecute.mock.calls[1]?.[1]).toContain('const secret = __lingua_inputs.secret;');
    expect(mockExecute.mock.calls[1]?.[2]).toMatchObject({ structuredInputs: { secret: 7 } });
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

    expect(mockExecute.mock.calls[1]?.[2]).toMatchObject({ structuredInputs: {} });
    expect(mockExecute.mock.calls[1]?.[2].structuredInputs).not.toHaveProperty('secret');
    expect(mockExecute.mock.calls[2]?.[2]).toMatchObject({ structuredInputs: { secret: 7 } });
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
    // What the cell made before the throw is still there for the cells below.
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
    const start = program.userStartLine - 1;
    expect(lines.slice(start, start + 4)).toEqual(cell.split('\n'));
    expect(lines).toContain('  let prior = __lingua_inputs.prior;');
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

describe('shared state across JS and TS cells', () => {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
    ...args: string[]
  ) => (inputs: unknown) => Promise<unknown>;
  let failWhole = false;

  beforeEach(() => {
    failWhole = false;
    resetNotebookSessionsForTests();
    mockExecute.mockReset();
    // Values cross to the worker and back by structured clone, as postMessage does.
    mockExecute.mockImplementation(
      async (_language: string, code: string, context: { structuredInputs?: unknown }) => ({
        stdout: [],
        stderr: [],
        executionTime: 1,
        structuredResult: failWhole
          ? undefined
          : safeJsWorkerStructuredResult(
              await new AsyncFunction('__lingua_inputs', `${code}\n//# sourceURL=${JS_WORKER_USER_SOURCE}`)(
                structuredClone(context.structuredInputs)
              )
            ),
      })
    );
  });
  afterEach(() => {
    resetNotebookSessionsForTests();
    mockExecute.mockReset();
  });

  async function run(source: string, language: NotebookCellLanguage = 'javascript') {
    const result = await runNotebookCell({ tabId: 'tab-live', language, source });
    if (!result.ok) throw new Error(result.reason);
    return result.outcome;
  }
  const shared = () => getNotebookSessionSnapshotForTests('tab-live');

  it.each([
    ['console.log(NaN, 1 / 0, -1 / 0);', 'NaN Infinity -Infinity'],
    ["console.log('a', undefined, null, Symbol('s'));", 'a undefined null Symbol(s)'],
    ['console.log(function total() {}, () => 1, /x+/g);', '[Function: total] [Function: anonymous] /x+/g'],
    ["console.log(new Map([['k', 1], ['s', new Set([2])]]), new Set([1, 'a', NaN]));", 'Map(2) {"k" => 1, "s" => [2]} Set(3) {1, "a", NaN}'],
    ['console.log(new Error("nope"), new Date(NaN), Promise.resolve(1));', 'Error: nope Invalid Date Promise'],
    ['console.log({ a: NaN, b: undefined, c: 10n, d: new Error("x") });', '{"a":"NaN","b":"undefined","c":"10n","d":"Error: x"}'],
    ['const o = { a: 1 };\no.self = o;\nconsole.log(o, [o]);', '{"a":1,"self":"[Circular]"} [{"a":1,"self":"[Circular]"}]'],
    ['const same = { x: 1 };\nconsole.log([same, same]);', '[{"x":1},{"x":1}]'],
    ['console.log({ get x() { throw new Error("no"); } });', '[object Object]'],
  ])('shows what console.log received: %s', async (source, expected) => {
    const outcome = await run(source);
    expect(outcome.status).toBe('ok');
    expect(outcome.stdout).toEqual([expected]);
  });

  it('keeps the line of a BigInt beside the ones after it', async () => {
    expect((await run("console.log('total', 10n);\nconsole.log('end');")).stdout).toEqual(['total 10n', 'end']);
  });

  it('keeps info, table and warn beside log and error, each on its line', async () => {
    const outcome = await run(
      [
        "console.log('one');",
        "console.info('two');",
        "console.table([{ id: 1, name: 'a' }, { id: 2, name: 'b' }]);",
        "console.table([{ id: 1, name: 'a' }], ['name', 'missing']);",
        'console.table([7]);',
        "console.warn('careful');",
        "console.error('broken');",
      ].join('\n')
    );
    expect(outcome.stdout).toEqual(['one', 'two', '[{"id":1,"name":"a"},{"id":2,"name":"b"}]', '[{"name":"a"}]', '[{"value":7}]']);
    expect(outcome.stderr).toEqual(['careful', 'broken']);
    expect(outcome.answers?.map(({ line, kind }) => [line, kind])).toEqual([
      [1, 'output'],
      [2, 'output'],
      [3, 'output'],
      [4, 'output'],
      [5, 'output'],
      [6, 'error'],
      [7, 'error'],
    ]);
  });

  it('puts every console method back after a cell, also when it throws', async () => {
    const before = { ...console };
    await run("console.info('a');\nthrow new Error('stop');");
    for (const method of ['log', 'info', 'table', 'warn', 'error'] as const) expect(console[method]).toBe(before[method]);
  });

  it('passes on the value a variable has when the cell ends', async () => {
    const outcome = await run(
      'let total = 0;\nfor (const x of [1, 2, 3]) total += x;\nconst list = [1];\nlist.push(2);'
    );
    expect(outcome.producedKeys).toEqual(['total', 'list']);
    expect(shared()).toEqual({ total: 6, list: [1, 2] });
  });

  it('keeps what a later cell reassigns or mutates', async () => {
    await run('let n = 0;\nconst list = [1];\nconst alias = list;');
    const outcome = await run('n += 1;\nalias.push(2);');
    expect(outcome.status).toBe('ok');
    expect(shared()).toEqual({ n: 1, list: [1, 2], alias: [1, 2] });
  });

  it('refuses to reassign an inherited const until a cell declares it with let', async () => {
    await run('const c = 1;');
    expect((await run('c = 2;')).errorMessage).toMatch(/constant/i);
    await run('let c = 2;');
    expect((await run('c = 3;')).status).toBe('ok');
    expect(shared()).toEqual({ c: 3 });
  });

  it('lets a cell reassign SQL rows bound over an earlier const', async () => {
    await run('const rows = [];');
    mockExecuteQuery.mockResolvedValueOnce(sqlOutcome({ rows: [{ id: 1 }], rowCount: 1 }));
    await runNotebookCell({ tabId: 'tab-live', language: 'sql', source: 'SELECT 1 AS id;', outputVar: 'rows' });
    expect((await run('rows = rows.length;')).status).toBe('ok');
    expect(shared()).toEqual({ rows: 1 });
  });

  it('keeps the state a cell reached before it threw, and nothing after', async () => {
    await run('let early = 1;\nlet late = 1;\nvar hoisted = 1;');
    const outcome = await run(
      'early = 2;\nconst made = 3;\nthrow new Error("boom");\nconst late = 9;\nvar hoisted = 9;'
    );
    expect(outcome).toMatchObject({ status: 'error', errorMessage: 'boom', producedKeys: [] });
    expect(shared()).toEqual({ early: 2, made: 3, late: 1, hoisted: 1 });
    // The `const late` that never ran does not freeze the earlier `let`.
    expect((await run('late += 1;')).status).toBe('ok');
  });

  it('keeps a declaration the cell never reached in step with what it changed', async () => {
    await run('let list = [1];\nconst alias = list;');
    await run('alias.push(2);\nnull.x;\nconst list = [];');
    expect(shared()).toEqual({ list: [1, 2], alias: [1, 2] });
    await run('alias.push(3);\nlist = [...list, 4];');
    expect(shared()).toEqual({ list: [1, 2, 3, 4], alias: [1, 2, 3] });
  });

  it('drops a variable that now holds something it cannot share', async () => {
    await run('let handler = 1;\nconst rows = [1];\nconst again = 1;');
    await run('handler = () => 2;\nconst rows = Promise.resolve([2]);');
    expect(shared()).toEqual({ again: 1 });
    // Even when the cell throws after making it.
    await run('const again = () => 2;\nthrow new Error("late");');
    expect(shared()).toEqual({});
  });

  it('keeps an array an earlier cell shared after a push it cannot copy', async () => {
    await run('const links = [{ id: 1 }];');
    await run('links.push(new URL("https://a.dev/"));');
    expect(shared()).toEqual({ links: [{ id: 1 }, null] });
  });

  it('keeps what a cell changed before a top-level return', async () => {
    await run('let n = 0;');
    const outcome = await run('n += 1;\nconst done = true;\nif (done) return;\nn = 9;');
    expect(outcome.producedKeys).toEqual(['done']);
    expect(shared()).toEqual({ n: 1, done: true });
  });

  it('keeps the earlier values when a run returns no structured result', async () => {
    await run('let n = 1;');
    failWhole = true;
    await run('n += 1;');
    expect(shared()).toEqual({ n: 1 });
  });

  it('keeps Date, Map, Set, NaN and BigInt beside a class and its instance', async () => {
    await run(
      [
        'class Point { constructor(x) { this.x = x; } }',
        'const point = new Point(1);',
        'const when = new Date(0);',
        'const map = new Map([["k", new Set([1])]]);',
        'const missing = NaN;',
        'const big = 10n;',
      ].join('\n')
    );
    const outcome = await run(
      'console.log(point.x, when.getTime(), map.get("k").has(1), Number.isNaN(missing), String(big * 2n));'
    );
    expect(outcome.stdout).toEqual(['1 0 true true 20']);
  });

  it('shares TypeScript enums and namespaces, and re-runs the cell that made them', async () => {
    const source = 'enum Status { Ready = 1 }\nnamespace Config { export const retries = 3; }';
    await run(source, 'typescript');
    expect((await run(source, 'typescript')).status).toBe('ok');
    expect((await run('console.log(Status.Ready, Config.retries);')).stdout).toEqual(['1 3']);
  });

  it('drops the oldest name, not one the cell just set, when the sandbox is full', async () => {
    const names = Array.from({ length: MAX_NOTEBOOK_SANDBOX_KEYS }, (_, index) => `k${index}`);
    await run(`let ${names.map(name => `${name} = 0`).join(', ')};`);
    await run('let k0 = 5;\nconst fresh = 1;');
    expect(getNotebookSessionKeys('tab-live')).toEqual([...names.slice(2), 'k0', 'fresh']);
    expect(shared()).toMatchObject({ k0: 5 });
  });
});
