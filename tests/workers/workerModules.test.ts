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

  it('drops only the leaves structured clone rejects', () => {
    class Point {
      x = 1;
    }
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    const result = safeJsWorkerStructuredResult({
      helper: () => 1,
      pending: Promise.resolve(1),
      unset: undefined,
      list: [() => 1, 'second', undefined],
      map: new Map<unknown, unknown>([['k', 1n], ['fn', () => 1]]),
      set: new Set<unknown>([Number.NaN, () => 1]),
      when: new Date(0),
      bytes: new Uint8Array([1, 2]),
      point: new Point(),
      cyclic,
    }) as Record<string, unknown> & { when: Date; bytes: Uint8Array; cyclic: { self: unknown } };

    const { cyclic: copy, when, bytes, ...rest } = result;
    expect(Object.keys(rest)).toEqual(['unset', 'list', 'map', 'set', 'point']);
    expect(rest).toEqual({
      unset: undefined,
      list: [null, 'second', undefined],
      map: new Map([['k', 1n]]),
      set: new Set([Number.NaN]),
      point: { x: 1 },
    });
    expect(when.getTime()).toBe(0);
    expect([...bytes]).toEqual([1, 2]);
    expect(copy).not.toBe(cyclic);
    expect(copy.self).toBe(copy);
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
