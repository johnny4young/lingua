// @vitest-environment node
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PythonWorkerOutboundMessage } from '@/workers/python-worker-protocol';
import type { PyodideRuntime } from '@/workers/python-worker-runtime';

const require = createRequire(import.meta.url);
const { loadPyodide } = require('pyodide') as typeof import('pyodide');
const posted: Array<{ message: PythonWorkerOutboundMessage; at: number }> = [];
let py: Awaited<ReturnType<typeof loadPyodide>>;
let handle: ReturnType<typeof import('@/workers/python-worker-execution').createPythonExecutionHandler>;

beforeAll(async () => {
  const port = { postMessage: (message: PythonWorkerOutboundMessage) => posted.push({ message, at: performance.now() }) };
  vi.stubGlobal('self', port);
  py = await loadPyodide({ indexURL: path.dirname(require.resolve('pyodide')) });
  const { createPythonExecutionHandler } = await import('@/workers/python-worker-execution');
  handle = createPythonExecutionHandler(port, {
    loadPyodide: async () => py as unknown as PyodideRuntime,
    ensureMicropip: async () => ({}),
    setActiveRunId: vi.fn(),
    resetStdin: () => py.setStdin(),
  });
}, 30_000);
afterAll(() => vi.unstubAllGlobals());

async function execute(code: string, extra: { richConsoleEnabled?: boolean } = {}) {
  posted.length = 0;
  const startedAt = performance.now();
  await handle({ type: 'execute', runId: 'py-stream', code, ...extra });
  const done = posted.find(entry => entry.message.type === 'done')!;
  const console = posted.filter(entry => entry.message.type === 'console') as Array<{
    message: Extract<PythonWorkerOutboundMessage, { type: 'console' }>;
    at: number;
  }>;
  return { startedAt, done, console };
}

describe('Python print batches', () => {
  it('posts prints separated by sleep() while the run goes, in order', async () => {
    const run = await execute('from time import sleep\nprint("api")\nsleep(0.3)\nprint("worker")\nsleep(0.3)\nprint("db")');
    expect(run.console.map(entry => entry.message.args[0])).toEqual(['api', 'worker', 'db']);
    expect(run.console.map(entry => entry.message.captureOrder)).toEqual([0, 1, 2]);
    expect(run.console.map(entry => entry.message.line)).toEqual([2, 4, 6]);
    // Two batches reached the console before the run ended, each about when it printed.
    const [api, worker] = run.console;
    expect(api!.at - run.startedAt).toBeLessThan(250);
    expect(worker!.at - api!.at).toBeGreaterThanOrEqual(250);
    expect(run.done.at - worker!.at).toBeGreaterThanOrEqual(250);
  });

  it('sends a quick burst in one batch at the end and keeps the cap across batches', async () => {
    const burst = await execute('for i in range(3):\n    print(i)');
    expect(burst.console.map(entry => entry.message.args[0])).toEqual(['0', '1', '2']);

    const capped = await execute('import time\nfor i in range(1005):\n    print(i)\n    if i % 250 == 0:\n        time.sleep(0.06)');
    expect(capped.console).toHaveLength(1001);
    expect(new Set(capped.console.map(entry => entry.message.captureOrder)).size).toBe(1001);
  });

  it('keeps plain buffered output at the end when the rich console is off', async () => {
    const run = await execute('import time\nprint("one")\ntime.sleep(0.1)\nprint("two")', { richConsoleEnabled: false });
    expect(run.console.map(entry => entry.message.args[0])).toEqual(['one', 'two']);
  });

  it('posts the prints waiting before a chart ahead of it', async () => {
    const run = await execute(
      'print("a")\nprint("b")\n__lingua.chart({"mark": "bar", "data": {"values": [{"x": 1}]}, "encoding": {}})'
    );
    expect(run.console.map(entry => entry.message.args[0]?.startsWith('[chart') ? 'chart' : entry.message.args[0])).toEqual(['a', 'b', 'chart']);
  });

  it('gives time.sleep back after the run', async () => {
    await execute('import time\ntime.sleep(0)');
    expect(py.runPython('import time\ntime.sleep is time._lingua_sleep')).toBe(true);
  });

  it('caps __lingua_magic_results while preserving passthrough return values and latest value per line', async () => {
    const run = await execute(
      'last = -1\nfor i in range(2500):\n    last = __mc(2, lambda i=i: i)\nprint(last)'
    );
    expect(run.console.map(entry => entry.message.args[0])).toEqual(['2499']);
    const magic = posted.filter(entry => entry.message.type === 'magic-comment') as Array<{
      message: Extract<PythonWorkerOutboundMessage, { type: 'magic-comment' }>;
    }>;
    expect(magic).toHaveLength(2000);
    expect(magic.at(-1)?.message).toMatchObject({ line: 2, value: '2499' });
  });

  it('keeps CPython TypeError on non-str stdout writes and caps 512 KB writes in both plain and rich modes', async () => {
    await execute('import sys\nsys.stdout.write(b"raw")', { richConsoleEnabled: false });
    const errMsg = posted.find(entry => entry.message.type === 'error');
    expect(errMsg).toBeDefined();

    const truncatedPlain = await execute('import sys\nsys.stdout.write("a" * (600 * 1024))', {
      richConsoleEnabled: false,
    });
    const combinedPlain = truncatedPlain.console.map(entry => entry.message.args.join('')).join('\n');
    expect(combinedPlain).toContain('[output truncated at 512 KB]');
    expect(combinedPlain.length).toBeLessThan(550 * 1024);

    const truncatedRich = await execute('import sys\nsys.stdout.write("a" * (600 * 1024))', {
      richConsoleEnabled: true,
    });
    const combinedRich = truncatedRich.console.map(entry => entry.message.args.join('')).join('\n');
    expect(combinedRich).toContain('[output truncated at 512 KB]');
    expect(combinedRich.length).toBeLessThan(550 * 1024);

    // Cumulative rich-mode print() loop and mixed sys.stdout.write + print() share the 512 KB stream budget.
    const cumulativePrints = await execute('for _ in range(5):\n    print("b" * (200 * 1024))', {
      richConsoleEnabled: true,
    });
    const combinedPrints = cumulativePrints.console.map(entry => entry.message.args.join('')).join('\n');
    expect(combinedPrints).toContain('[output truncated at 512 KB]');
    expect(combinedPrints.length).toBeLessThan(550 * 1024);

    const mixedStream = await execute(
      'import sys\nsys.stdout.write("x" * (300 * 1024))\nprint("y" * (300 * 1024))',
      { richConsoleEnabled: true }
    );
    const combinedMixed = mixedStream.console.map(entry => entry.message.args.join('')).join('\n');
    expect(combinedMixed).toContain('[output truncated at 512 KB]');
    expect(combinedMixed.length).toBeLessThan(550 * 1024);
  });

  it('tracks stdout and stderr caps independently so stdout floods never hide stderr', async () => {
    const run = await execute(
      'import sys\nfor i in range(1005):\n    print(i)\nprint("boom", file=sys.stderr)'
    );
    const stdout = run.console.filter(entry => entry.message.method === 'log');
    const stderr = run.console.filter(entry => entry.message.method === 'error');
    expect(stdout).toHaveLength(1001);
    expect(stderr).toHaveLength(1);
    expect(stderr[0]?.message.args[0]).toBe('boom');
  });
});
