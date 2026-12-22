// @vitest-environment jsdom
import { buildPythonBoundedExecutionSource } from '../../src/renderer/workers/python-worker-boundary';
import { describe, expect, it, vi } from 'vitest';
import {
  applyJsWorkerExecutePayload,
  createJsWorkerDebuggerSession,
} from '../../src/renderer/workers/js-worker-debugger';
import {
  safeJsWorkerStructuredResult,
  serializeJsWorkerValues,
} from '../../src/renderer/workers/js-worker-serialization';
import { createJsWorkerStdinReader } from '../../src/renderer/workers/js-worker-stdin';
import { createPythonExecutionHandler } from '../../src/renderer/workers/python-worker-execution';
import type {
  PythonWorkerOutboundMessage,
  PythonWorkerPort,
} from '../../src/renderer/workers/python-worker-protocol';
import type {
  PyodideRuntime,
  PythonRuntimeAdapter,
} from '../../src/renderer/workers/python-worker-runtime';
import { PYTHON_STREAM_STATE_SOURCE } from '../../src/renderer/workers/python-worker-sources';
import {
  buildPythonAutoLogExecutionSource,
  PYTHON_AUTO_LOG_HELPERS_SOURCE,
} from '../../src/renderer/workers/python-worker-auto-log-source';
import { buildPythonCellExecutionSource, PYTHON_CELL_SOURCE } from '../../src/renderer/workers/python-worker-cell-source';
import { PYTHON_CELL_ANSWER_SOURCE } from '../../src/renderer/workers/python-worker-cell-answer-source';

function createPythonExecutionHarness(overrides: Partial<PythonRuntimeAdapter> = {}) {
  const messages: PythonWorkerOutboundMessage[] = [];
  const port: PythonWorkerPort = {
    postMessage: message => messages.push(message),
  };
  const runtimeValue: PyodideRuntime = {
    runPythonAsync: vi.fn(async () => null),
    globals: { set: vi.fn() },
  };
  const runtime: PythonRuntimeAdapter = {
    loadPyodide: vi.fn(async () => runtimeValue),
    ensureMicropip: vi.fn(async () => ({ install: vi.fn(async () => undefined) })),
    setActiveRunId: vi.fn(),
    resetStdin: vi.fn(),
    ...overrides,
  };
  return {
    messages,
    port,
    runtime,
    runtimeValue,
  };
}

describe('JavaScript worker responsibility modules', () => {
  it('keeps stdin consumption local to one execution', () => {
    const reader = createJsWorkerStdinReader('alpha\n\nbeta\n');

    expect(reader.getTotal()).toBe(3);
    expect(reader.consume()).toBe('alpha');
    expect(reader.consume()).toBe('');
    expect(reader.consume()).toBe('beta');
    expect(reader.consume()).toBeNull();
    expect(reader.getCount()).toBe(3);
  });

  it('normalizes debugger payloads into fresh session state', () => {
    const session = createJsWorkerDebuggerSession('run-1');
    session.stepMode = 'into';
    session.active = { functionName: 'stale', declarationLine: 9, line: 9, parent: session.root };
    session.reached.set(4, 4);

    applyJsWorkerExecutePayload(session, {
      type: 'execute',
      runId: 'run-1',
      code: '',
      debug: true,
      breakpoints: [
        { line: 3, mode: 'conditional', condition: 'ready' },
        { line: 0, mode: 'pause' },
      ],
      watches: ['value'],
    });

    expect(session).toMatchObject({
      enabled: true,
      watches: ['value'],
      stepMode: 'none',
      stepFrame: null,
      root: { functionName: '<module>', line: 0 },
    });
    expect(session.active).toBe(session.root);
    expect(session.reached.size).toBe(0);
    expect([...session.breakpoints]).toEqual([
      [3, { mode: 'conditional', condition: 'ready', logMessage: '' }],
    ]);
  });

  it('keeps text and structured serialization behavior intact', () => {
    const circular: Record<string, unknown> = { keep: 1 };
    circular.self = circular;

    expect(serializeJsWorkerValues([undefined, null, { answer: 42 }], '[cut]')).toEqual([
      'undefined',
      'null',
      '{\n  "answer": 42\n}',
    ]);
    // Values JSON cannot represent still print as text, never as undefined.
    expect(serializeJsWorkerValues([Symbol('id'), { toJSON: () => undefined }], '[cut]')).toEqual([
      'Symbol(id)',
      '[object Object]',
    ]);
    const structured = safeJsWorkerStructuredResult({ keep: [1, 2], circular }) as {
      keep: number[];
      circular: Record<string, unknown>;
    };
    expect(structured.keep).toEqual([1, 2]);
    expect(structured.circular).not.toBe(circular);
    expect(structured.circular.self).toBe(structured.circular);
  });

  it('preserves structured rich types per leaf when a sibling function forces fallback', () => {
    const date = new Date('2026-06-15T12:00:00.000Z');
    const invalidDate = new Date(Number.NaN);
    const map = new Map<string, unknown>([
      ['k', 1n],
      ['drop', () => 0],
    ]);
    const set = new Set<unknown>([1, 'two', () => 0]);
    const regex = /abc\d+/gi;
    const f64 = new Float64Array([1.5, Number.NaN, Number.POSITIVE_INFINITY, -0]);
    const u8 = new Uint8Array([10, 20, 30]);
    const buf = new Uint8Array([7, 8]).buffer;

    const result = safeJsWorkerStructuredResult({
      helper: function helper() {
        return 1;
      },
      sym: Symbol('skip'),
      date,
      invalidDate,
      map,
      set,
      regex,
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      negInf: Number.NEGATIVE_INFINITY,
      negZero: -0,
      undef: undefined,
      big: 9007199254740993123n,
      f64,
      u8,
      buf,
    }) as Record<string, unknown>;

    expect('helper' in result).toBe(false);
    expect('sym' in result).toBe(false);
    expect(result.date).toBeInstanceOf(Date);
    expect((result.date as Date).getTime()).toBe(date.getTime());
    expect(result.invalidDate).toBeInstanceOf(Date);
    expect(Number.isNaN((result.invalidDate as Date).getTime())).toBe(true);
    expect(result.map).toBeInstanceOf(Map);
    expect([...(result.map as Map<string, unknown>).entries()]).toEqual([['k', 1n]]);
    expect(result.set).toBeInstanceOf(Set);
    expect([...(result.set as Set<unknown>).values()]).toEqual([1, 'two']);
    expect(result.regex).toBeInstanceOf(RegExp);
    expect((result.regex as RegExp).source).toBe(regex.source);
    expect((result.regex as RegExp).flags).toBe(regex.flags);
    expect(Number.isNaN(result.nan as number)).toBe(true);
    expect(result.inf).toBe(Number.POSITIVE_INFINITY);
    expect(result.negInf).toBe(Number.NEGATIVE_INFINITY);
    expect(Object.is(result.negZero, -0)).toBe(true);
    expect('undef' in result).toBe(true);
    expect(result.undef).toBeUndefined();
    expect(result.big).toBe(9007199254740993123n);
    expect(result.f64).toBeInstanceOf(Float64Array);
    expect((result.f64 as Float64Array)[0]).toBe(1.5);
    expect(Number.isNaN((result.f64 as Float64Array)[1]!)).toBe(true);
    expect((result.f64 as Float64Array)[2]).toBe(Number.POSITIVE_INFINITY);
    expect(Object.is((result.f64 as Float64Array)[3], -0)).toBe(true);
    expect(result.u8).toBeInstanceOf(Uint8Array);
    expect([...(result.u8 as Uint8Array)]).toEqual([10, 20, 30]);
    expect(result.buf).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(result.buf as ArrayBuffer)]).toEqual([7, 8]);
  });

  it('drops cyclic, oversized, fake-builtin, and uncloneable-array values whole without starving envelope metadata or siblings', () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    const huge = new Array(10_000_000);
    const fakeDate = Object.create(Date.prototype) as Date;
    const fakeMap = Object.create(Map.prototype) as Map<unknown, unknown>;
    const fakeU8 = Object.create(Uint8Array.prototype) as Uint8Array;
    const badArr = [() => 1, 'second', 'third'];
    const withUndef = [1, undefined, 3];

    const envelope = {
      thrown: { message: 'boom', text: 'Error: boom', line: 4 },
      declaredConst: ['ok', 'cyclic', 'huge', 'badArr', 'withUndef'],
      declaredMutable: ['helper'],
      stdout: ['hi'],
      stderr: [],
      stdoutLines: [1],
      stderrLines: [],
      answers: [],
      sessionDelta: {
        helper: () => 1,
        cyclic,
        huge,
        fakeDate,
        fakeMap,
        fakeU8,
        badArr,
        withUndef,
        ok: 42,
      },
    };

    const result = safeJsWorkerStructuredResult(envelope) as {
      thrown: { message: string };
      declaredConst: string[];
      sessionDelta: Record<string, unknown>;
    };

    expect(result.thrown).toEqual({ message: 'boom', text: 'Error: boom', line: 4 });
    expect(result.declaredConst).toEqual(['ok', 'cyclic', 'huge', 'badArr', 'withUndef']);
    expect(result.sessionDelta.ok).toBe(42);
    expect(result.sessionDelta.withUndef).toEqual([1, undefined, 3]);
    expect('helper' in result.sessionDelta).toBe(false);
    expect('cyclic' in result.sessionDelta).toBe(false);
    expect('huge' in result.sessionDelta).toBe(false);
    expect('fakeDate' in result.sessionDelta).toBe(false);
    expect('fakeMap' in result.sessionDelta).toBe(false);
    expect('fakeU8' in result.sessionDelta).toBe(false);
    expect('badArr' in result.sessionDelta).toBe(false);
  });
});

describe('Python execution worker adapter', () => {
  it('preserves lifecycle and result ordering through the extracted handler', async () => {
    const harness = createPythonExecutionHarness();
    const runPythonAsync = vi.fn(async (source: string) => {
      if (source === buildPythonBoundedExecutionSource('40 + 2')) return 42;
      if (source === PYTHON_STREAM_STATE_SOURCE) {
        return JSON.stringify({ stdout: '', stderr: '', magic: [], print_entries: [] });
      }
      return null;
    });
    harness.runtimeValue.runPythonAsync = runPythonAsync;
    const handle = createPythonExecutionHandler(harness.port, harness.runtime);

    await handle({ type: 'init' });
    expect(harness.messages).toEqual([
      { type: 'loading', stage: 'Loading Python runtime...' },
      { type: 'ready' },
    ]);

    harness.messages.length = 0;
    await handle({
      type: 'execute',
      runId: 'python-run-1',
      code: '40 + 2',
    });

    expect(harness.messages[0]).toEqual({
      type: 'result',
      runId: 'python-run-1',
      value: '42',
    });
    expect(harness.messages[1]).toMatchObject({
      type: 'done',
      runId: 'python-run-1',
      executionTime: expect.any(Number),
    });
    expect(harness.runtime.setActiveRunId).toHaveBeenNthCalledWith(1, 'python-run-1');
    expect(harness.runtime.setActiveRunId).toHaveBeenLastCalledWith(null);
    expect(harness.runtime.resetStdin).toHaveBeenCalledOnce();
  });

  it('routes Python Scratchpad expressions through CPython AST instrumentation', async () => {
    const harness = createPythonExecutionHarness();
    const source = 'value = 21\nvalue * 2';
    const executionSource = buildPythonBoundedExecutionSource(buildPythonAutoLogExecutionSource(source), false, true);
    const runPythonAsync = vi.fn(async (incoming: string) => {
      if (incoming.includes(PYTHON_AUTO_LOG_HELPERS_SOURCE)) return null;
      if (incoming === executionSource) return null;
      if (incoming === PYTHON_STREAM_STATE_SOURCE) {
        return JSON.stringify({
          stdout: '',
          stderr: '',
          magic: [{ line: 2, value: '42', kind: 'autoLog' }],
          print_entries: [],
        });
      }
      return null;
    });
    harness.runtimeValue.runPythonAsync = runPythonAsync;
    const handle = createPythonExecutionHandler(harness.port, harness.runtime);

    await handle({
      type: 'execute',
      runId: 'python-auto-log-1',
      code: source,
      autoLog: true,
    });

    expect(runPythonAsync).toHaveBeenCalledWith(executionSource, { filename: '<lingua-execution>' });
    expect(harness.messages).toContainEqual({
      type: 'magic-comment',
      runId: 'python-auto-log-1',
      line: 2,
      value: '42',
      kind: 'autoLog',
    });
  });

  it('asks the auto-log pass for assignments when a notebook cell runs', async () => {
    const harness = createPythonExecutionHarness();
    const source = 'tickets = [1, 2]\nawait asyncio.sleep(0)';
    const executionSource = buildPythonBoundedExecutionSource(buildPythonCellExecutionSource(source), false, true);
    expect(buildPythonCellExecutionSource(source)).toBe(`await __lingua_execute_cell(${JSON.stringify(source)}, globals())`);
    // A cell compiles through the auto-log pass and keeps its own code objects to tell its frames apart.
    expect(PYTHON_CELL_SOURCE).toContain('__lingua_auto_log_compile(source, "cell")');
    expect(PYTHON_CELL_SOURCE).toContain('__lingua_error_line = tb.tb_lineno');
    expect(buildPythonAutoLogExecutionSource(source, 'assignments')).toBe(
      `await __lingua_execute_auto_log(${JSON.stringify(source)}, globals(), "assignments")`
    );
    expect(buildPythonAutoLogExecutionSource(source)).toBe(
      `await __lingua_execute_auto_log(${JSON.stringify(source)}, globals())`
    );
    // Assignments and top-level await are part of the helper contract.
    expect(PYTHON_AUTO_LOG_HELPERS_SOURCE).toContain('def __lingua_assigned_value(node):');
    expect(PYTHON_AUTO_LOG_HELPERS_SOURCE).toContain('PyCF_ALLOW_TOP_LEVEL_AWAIT');
    // Notebook expressions run as written: no lambda, so errors still stop the cell.
    expect(PYTHON_CELL_ANSWER_SOURCE).toContain('def __lingua_answer_value(line, value):');
    const runPythonAsync = vi.fn(async (incoming: string) =>
      incoming === PYTHON_STREAM_STATE_SOURCE
        ? JSON.stringify({ stdout: '', stderr: '', magic: [], print_entries: [] })
        : null
    );
    harness.runtimeValue.runPythonAsync = runPythonAsync;
    const handle = createPythonExecutionHandler(harness.port, harness.runtime);
    await handle({ type: 'execute', runId: 'python-assign-1', code: source, autoLog: true, autoLogMode: 'cell' });
    expect(runPythonAsync).toHaveBeenCalledWith(executionSource, { filename: '<lingua-execution>' });
  });

  it('preserves Python auto-log error classification from the worker', async () => {
    const harness = createPythonExecutionHarness();
    harness.runtimeValue.runPythonAsync = vi.fn(async (incoming: string) => {
      if (incoming === PYTHON_STREAM_STATE_SOURCE) {
        return JSON.stringify({
          stdout: '',
          stderr: '',
          magic: [
            {
              line: 1,
              value: 'bad input',
              kind: 'autoLog',
              is_error: true,
            },
          ],
          print_entries: [],
        });
      }
      return null;
    });
    const handle = createPythonExecutionHandler(harness.port, harness.runtime);

    await handle({
      type: 'execute',
      runId: 'python-auto-log-error',
      code: 'int("bad")',
      autoLog: true,
    });

    expect(harness.messages).toContainEqual({
      type: 'magic-comment',
      runId: 'python-auto-log-error',
      line: 1,
      value: 'bad input',
      kind: 'autoLog',
      isError: true,
    });
  });
});
