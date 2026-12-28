import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecutionContext, ExecutionResult } from '../../src/renderer/types/execution';
import { useExecutionHistoryStore } from '../../src/renderer/stores/executionHistoryStore';
import { useResultStore } from '../../src/renderer/stores/resultStore';

const runnerMocks = vi.hoisted(() => ({
  jsExecute: vi.fn(),
  jsStop: vi.fn(),
  tsExecute: vi.fn(),
  tsStop: vi.fn(),
  pyExecute: vi.fn(),
  pyStop: vi.fn(),
  pyCtorArgs: [] as unknown[][],
}));

vi.mock('../../src/renderer/runners/javascript', () => ({
  JavaScriptRunner: class {
    init = vi.fn().mockResolvedValue(undefined);
    execute = runnerMocks.jsExecute;
    stop = runnerMocks.jsStop;
  },
}));

vi.mock('../../src/renderer/runners/typescript', () => ({
  TypeScriptRunner: class {
    init = vi.fn().mockResolvedValue(undefined);
    execute = runnerMocks.tsExecute;
    stop = runnerMocks.tsStop;
  },
}));

vi.mock('../../src/renderer/runners/python', () => ({
  PythonRunner: class {
    constructor(...args: unknown[]) {
      runnerMocks.pyCtorArgs.push(args);
    }
    init = vi.fn().mockResolvedValue(undefined);
    execute = runnerMocks.pyExecute;
    stop = runnerMocks.pyStop;
  },
}));

import {
  cancelCapsuleVerifyInSandbox,
  verifyCapsuleInSandbox,
} from '../../src/renderer/runtime/localMcpCapsuleVerify';
import {
  MAX_CAPSULE_ERROR_CHARS,
  MAX_CAPSULE_STRUCTURED_ITEMS,
  MAX_CAPSULE_STRUCTURED_JSON_BYTES,
  measureCapsuleJsonBytes,
} from '../../src/shared/localMcp';

describe('localMcpCapsuleVerify sandbox runner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runnerMocks.pyCtorArgs.length = 0;
    useResultStore.setState({ tabRuns: {}, results: {} } as never);
    useExecutionHistoryStore.setState({ entries: [] } as never);
  });

  it('runs JS in an isolated worker with blockNetwork=true, no tabId, and zero store mutations', async () => {
    runnerMocks.jsExecute.mockResolvedValue({
      kind: 'success',
      stdout: [
        {
          type: 'log',
          args: ['hello'],
          line: 1,
          captureOrder: 1,
          payload: [{ kind: 'primitive', type: 'string', repr: '"hello"' }],
        },
      ],
      stderr: [],
      executionTime: 7,
      runtime: 'web-worker',
    } satisfies ExecutionResult);

    const response = await verifyCapsuleInSandbox({
      runId: 'run-1',
      language: 'javascript',
      source: 'console.log("hello");',
      stdin: 'input-line',
      timeoutMs: 5_000,
    });

    expect(runnerMocks.jsExecute).toHaveBeenCalledTimes(1);
    const [, context] = runnerMocks.jsExecute.mock.calls[0] as [string, ExecutionContext];
    expect(context.blockNetwork).toBe(true);
    expect(context.tabId).toBeUndefined();
    expect(context.stdin).toBe('input-line');
    expect(context.timeout).toBe(5_000);
    expect(runnerMocks.jsStop).toHaveBeenCalledTimes(1);

    expect(response).toMatchObject({
      runId: 'run-1',
      status: 'success',
      stdout: 'hello\n',
      stderr: '',
      runtime: 'web-worker',
      lineResults: [{ line: 1, value: 'hello', type: 'log' }],
      richOutputs: [{ kind: 'primitive', type: 'string', repr: '"hello"' }],
    });
    expect(useResultStore.getState().tabRuns).toEqual({});
    expect(useExecutionHistoryStore.getState().entries).toEqual([]);
  });

  it('produces empty strings for empty JS/TS stdout and stderr instead of trailing newlines', async () => {
    runnerMocks.tsExecute.mockResolvedValue({
      kind: 'success',
      stdout: [],
      stderr: [],
      executionTime: 3,
      runtime: 'web-worker',
    } satisfies ExecutionResult);

    const response = await verifyCapsuleInSandbox({
      runId: 'run-empty',
      language: 'typescript',
      source: 'const x: number = 1;',
      timeoutMs: 4_000,
    });

    expect(response.stdout).toBe('');
    expect(response.stderr).toBe('');
    expect(response.status).toBe('success');
    expect(runnerMocks.tsStop).toHaveBeenCalledTimes(1);
  });

  it('uses isolated PythonRunner(true) without appending synthetic newlines to Python stdout', async () => {
    runnerMocks.pyExecute.mockResolvedValue({
      kind: 'success',
      stdout: [{ type: 'log', args: ['42\n'], line: 1, captureOrder: 1 }],
      stderr: [],
      executionTime: 18,
      runtime: 'pyodide',
    } satisfies ExecutionResult);

    const response = await verifyCapsuleInSandbox({
      runId: 'run-py',
      language: 'python',
      source: 'print(42)',
      timeoutMs: 8_000,
    });

    expect(runnerMocks.pyCtorArgs).toEqual([[true]]);
    expect(response.runtime).toBe('pyodide');
    expect(response.stdout).toBe('42\n');
    expect(runnerMocks.pyStop).toHaveBeenCalledTimes(1);
  });

  it('calls runner.stop() immediately when cancelled mid-run', async () => {
    let resolveRun!: (value: ExecutionResult) => void;
    runnerMocks.jsExecute.mockImplementation(
      () =>
        new Promise<ExecutionResult>((resolve) => {
          resolveRun = resolve;
        })
    );

    const pending = verifyCapsuleInSandbox({
      runId: 'run-cancel',
      language: 'javascript',
      source: 'while (true) {}',
      timeoutMs: 15_000,
    });

    await Promise.resolve();
    cancelCapsuleVerifyInSandbox('run-cancel');
    expect(runnerMocks.jsStop).toHaveBeenCalled();

    resolveRun({
      kind: 'stopped',
      stdout: [],
      stderr: [],
      executionTime: 2,
      runtime: 'web-worker',
    });
    const result = await pending;
    expect(result.status).toBe('stopped');
  });

  it('caps errorMessage to <= 8_192 chars for both error results and thrown exceptions', async () => {
    runnerMocks.jsExecute.mockResolvedValue({
      kind: 'error',
      stdout: [],
      stderr: [],
      error: { message: 'x'.repeat(9_000) },
      executionTime: 4,
      runtime: 'web-worker',
    } satisfies ExecutionResult);

    const errorResult = await verifyCapsuleInSandbox({
      runId: 'run-big-err',
      language: 'javascript',
      source: 'throw new Error("x".repeat(9000))',
      timeoutMs: 5_000,
    });
    expect(errorResult.status).toBe('error');
    expect(errorResult.errorMessage?.length).toBeLessThanOrEqual(MAX_CAPSULE_ERROR_CHARS);

    runnerMocks.jsExecute.mockRejectedValue(new Error('y'.repeat(9_500)));
    const thrownResult = await verifyCapsuleInSandbox({
      runId: 'run-big-throw',
      language: 'javascript',
      source: 'throw new Error("y".repeat(9500))',
      timeoutMs: 5_000,
    });
    expect(thrownResult.status).toBe('error');
    expect(thrownResult.errorMessage?.length).toBeLessThanOrEqual(MAX_CAPSULE_ERROR_CHARS);
  });

  it('caps lineResults and richOutputs by item count, JSON size, and nesting depth with truncated=true', async () => {
    // 1) > 5,000 lineResults
    const manyEntries = Array.from({ length: 5_050 }, (_, idx) => ({
      type: 'log' as const,
      args: [String(idx)],
      line: idx + 1,
      captureOrder: idx + 1,
    }));
    runnerMocks.jsExecute.mockResolvedValue({
      kind: 'success',
      stdout: manyEntries,
      stderr: [],
      executionTime: 15,
      runtime: 'web-worker',
    } satisfies ExecutionResult);

    const manyLinesRes = await verifyCapsuleInSandbox({
      runId: 'run-many-lines',
      language: 'javascript',
      source: 'for (let i = 0; i < 5050; i++) console.log(i);',
      timeoutMs: 5_000,
    });
    expect(manyLinesRes.lineResults.length).toBeLessThanOrEqual(MAX_CAPSULE_STRUCTURED_ITEMS);
    expect(
      measureCapsuleJsonBytes(manyLinesRes.lineResults, MAX_CAPSULE_STRUCTURED_JSON_BYTES)
    ).not.toBeNull();
    expect(manyLinesRes.truncated).toBe(true);

    // 2) Oversized richOutputs (> 1 MiB JSON)
    runnerMocks.jsExecute.mockResolvedValue({
      kind: 'success',
      stdout: [
        {
          type: 'log',
          args: ['big'],
          line: 1,
          captureOrder: 1,
          payload: [{ kind: 'rawText', text: 'z'.repeat(1_100_000) }],
        },
      ],
      stderr: [],
      executionTime: 10,
      runtime: 'web-worker',
    } satisfies ExecutionResult);

    const bigRichRes = await verifyCapsuleInSandbox({
      runId: 'run-big-rich',
      language: 'javascript',
      source: 'console.log("z".repeat(1_100_000));',
      timeoutMs: 5_000,
    });
    expect(bigRichRes.richOutputs.length).toBe(0);
    expect(bigRichRes.truncated).toBe(true);

    // 3) Deeply nested richOutputs (depth > 32)
    let deep: Record<string, unknown> = { leaf: 'ok' };
    for (let i = 0; i < 40; i += 1) deep = { nested: deep };
    runnerMocks.jsExecute.mockResolvedValue({
      kind: 'success',
      stdout: [
        {
          type: 'log',
          args: ['deep'],
          line: 1,
          captureOrder: 1,
          payload: [{ kind: 'json', value: deep } as never],
        },
      ],
      stderr: [],
      executionTime: 10,
      runtime: 'web-worker',
    } satisfies ExecutionResult);

    const deepRichRes = await verifyCapsuleInSandbox({
      runId: 'run-deep-rich',
      language: 'javascript',
      source: 'console.log(deep);',
      timeoutMs: 5_000,
    });
    expect(deepRichRes.richOutputs.length).toBe(0);
    expect(deepRichRes.truncated).toBe(true);
  });
});
