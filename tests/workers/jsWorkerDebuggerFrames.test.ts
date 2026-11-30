// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

// The worker modules read `self` on import; here it is the test's globalThis.
vi.hoisted(() => {
  (globalThis as { self?: unknown }).self = globalThis;
});

import { instrumentForDebugger } from '@/runtime/debuggerInstrument';
import type { WorkerResponse } from '@/types/execution';

type Paused = Extract<WorkerResponse, { type: 'paused' }>;

const SORT = [
  'function quickSort(arr) {',
  '  if (arr.length <= 1) return arr;',
  '  const pivot = arr[Math.floor(arr.length / 2)];',
  '  const left = arr.filter((x) => x < pivot);',
  '  const mid = arr.filter((x) => x === pivot);',
  '  const right = arr.filter((x) => x > pivot);',
  '  return [...quickSort(left), ...mid, ...quickSort(right)];',
  '}',
  '',
  'function mergeSort(arr) {',
  '  return arr;',
  '}',
  '',
  'const nums = [3, 6, 8, 10, 1, 2, 1];',
  'const total = nums.reduce(',
  '  (sum, n) => sum + n,',
  '  0',
  ');',
  'console.log(quickSort(nums), total);',
].join('\n');

/** Debugs through the real JS worker handler, resuming each pause after `stopAfter` pauses are collected. */
async function debugRun(source: string, breakpoints: number[], stopAfter: number) {
  vi.resetModules();
  const pauses: Paused[] = [];
  const { createJsWorkerMessageHandler } = await import('@/workers/js-worker-execution');
  let handler: (event: MessageEvent) => Promise<void> = async () => {};
  vi.stubGlobal('postMessage', (message: { type: string }) => {
    if (message.type !== 'paused') return;
    pauses.push(message as Paused);
    setTimeout(() => void handler({ data: { type: 'resume', runId: 'dbg' } } as MessageEvent));
  });
  handler = createJsWorkerMessageHandler(globalThis as unknown as Worker);
  const { code } = instrumentForDebugger(source);
  await handler({
    data: { type: 'execute', runId: 'dbg', code, debug: true, breakpoints: breakpoints.map(line => ({ line })) },
  } as MessageEvent);
  return pauses.slice(0, stopAfter);
}

afterEach(() => vi.unstubAllGlobals());

describe('JS worker pause frames', () => {
  it('reports the line each recursive frame is running, down to the top level', async () => {
    const [first, second] = await debugRun(SORT, [4], 2);
    expect(first!.line).toBe(4);
    expect(first!.callStack).toEqual([
      { functionName: 'quickSort', line: 4, declarationLine: 1, callIndex: 1 },
      { functionName: '<module>', line: 19 },
    ]);
    // The second visit is one call deeper, entered from the caller's return on line 7.
    expect(second!.callStack).toEqual([
      { functionName: 'quickSort', line: 4, declarationLine: 1, callIndex: 1 },
      { functionName: 'quickSort', line: 7, declarationLine: 1, callIndex: 1 },
      { functionName: '<module>', line: 19 },
    ]);
  });

  it('sends every line the session ran, whole multi-line statements included, and never an uncalled function', async () => {
    const [first, second] = await debugRun(SORT, [4], 2);
    // The paused statement has not run on its first visit.
    expect(first!.reachedLines).toEqual([2, 3, 14, 15, 16, 17, 18, 19]);
    expect(second!.reachedLines).toEqual([2, 3, 4, 5, 6, 7, 14, 15, 16, 17, 18, 19]);
    expect(second!.reachedLines).not.toContain(11);
  });

  it('reads nested blocks: the call line inside a loop, the branch taken, a class method that ran', async () => {
    const source = [
      'class Box {',
      '  size(items) {',
      '    return items.length;',
      '  }',
      '}',
      'function visit(n) {',
      '  return n;',
      '}',
      'for (const n of [1]) {',
      '  if (n > 5) {',
      '    console.log(n);',
      '  } else {',
      '    new Box().size([n]);',
      '    visit(n);',
      '  }',
      '}',
    ].join('\n');
    const [pause] = await debugRun(source, [7], 1);
    expect(pause!.callStack).toEqual([
      { functionName: 'visit', line: 7, declarationLine: 6, callIndex: 1 },
      { functionName: '<module>', line: 14 },
    ]);
    expect(pause!.reachedLines).toEqual([3, 9, 10, 13, 14]);
  });

  it('numbers the calls a statement starts per function, so a caller knows which one it waits on', async () => {
    const source = ['function f(n) {', '  return n;', '}', 'const pair = [f(1), f(2)];', 'const next = f(3);'].join('\n');
    const pauses = await debugRun(source, [2], 3);
    expect(pauses.map(pause => pause.callStack[0]!.callIndex)).toEqual([1, 2, 1]);
    expect(pauses.map(pause => pause.callStack[1]!.line)).toEqual([4, 4, 5]);
  });

  it('lists the bindings the paused frame has not assigned yet, with their declaration line', async () => {
    const [first] = await debugRun(SORT, [4], 1);
    expect(first!.unassigned).toEqual([
      { name: 'left', kind: 'const', line: 4 },
      { name: 'mid', kind: 'const', line: 5 },
      { name: 'right', kind: 'const', line: 6 },
    ]);
    expect(Object.keys(first!.locals)).toEqual(['arr', 'pivot']);
  });

  it('sends the lines the paused invocation itself started, not those of another call', async () => {
    const [first, second] = await debugRun(SORT, [4], 2);
    expect(first!.frameLines).toEqual([2, 3]);
    expect(second!.frameLines).toEqual([2, 3]);
    const [atTop] = await debugRun(SORT, [19], 1);
    expect(atTop!.frameLines).toEqual([14, 15]);
  });

  it('keeps interleaved async calls in their own frames, each under the statement that called it', async () => {
    const source = [
      'const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));',
      'async function job(name, ms) {',
      '  await wait(ms);',
      '  const done = name;',
      '  return done;',
      '}',
      // A plain callback calls without the await the debugger adds to direct calls, so the two calls interleave.
      "const results = await Promise.all([['slow', 40], ['fast', 5]].map(([name, ms]) => job(name, ms)));",
      'console.log(results);',
    ].join('\n');
    const [fast, slow] = await debugRun(source, [5], 2);
    for (const [pause, name] of [[fast, 'fast'], [slow, 'slow']] as const) {
      expect(pause!.locals.name).toBe(name);
      // One frame per call, never the other job stacked on top of or under it.
      expect(pause!.callStack.map(frame => [frame.functionName, frame.line, frame.callIndex])).toEqual([
        ['job', 5, name === 'slow' ? 1 : 2],
        ['<module>', 7, undefined],
      ]);
    }
  });

  it('holds a second call that reaches a breakpoint until the first pause resumes', async () => {
    const source = [
      'async function job(name) {',
      '  const label = name;',
      '  return label;',
      '}',
      "await Promise.all(['a', 'b'].map((name) => job(name)));",
    ].join('\n');
    const pauses = await debugRun(source, [2], 2);
    expect(pauses.map(pause => pause.locals.name)).toEqual(['a', 'b']);
  });

  it('lands a step over in the paused call, not in another call at the same depth', async () => {
    vi.resetModules();
    const pauses: Paused[] = [];
    const { createJsWorkerMessageHandler } = await import('@/workers/js-worker-execution');
    let handler: (event: MessageEvent) => Promise<void> = async () => {};
    vi.stubGlobal('postMessage', (message: { type: string }) => {
      if (message.type !== 'paused') return;
      pauses.push(message as Paused);
      const data = pauses.length === 1 ? { type: 'step', runId: 'dbg', mode: 'over' } : { type: 'resume', runId: 'dbg' };
      setTimeout(() => void handler({ data } as MessageEvent));
    });
    handler = createJsWorkerMessageHandler(globalThis as unknown as Worker);
    const source = [
      'const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));',
      'async function job(name, ms) {',
      '  const label = name;',
      '  await wait(ms);',
      '  return label;',
      '}',
      "await Promise.all([['slow', 40], ['fast', 5]].map(([name, ms]) => job(name, ms)));",
    ].join('\n');
    const { code } = instrumentForDebugger(source);
    const breakpoints = [{ line: 3, mode: 'conditional', condition: "name === 'slow'" }];
    await handler({ data: { type: 'execute', runId: 'dbg', code, debug: true, breakpoints } } as MessageEvent);
    // The step from the slow call's first line lands on its next line, never on the fast call's.
    expect(pauses[0]).toMatchObject({ line: 3, locals: { name: 'slow' } });
    expect(pauses[1]).toMatchObject({ line: 4, locals: { name: 'slow' } });
  });

  it('lands a step over from the end of a call on the next loop pass', async () => {
    vi.resetModules();
    const pauses: Paused[] = [];
    const { createJsWorkerMessageHandler } = await import('@/workers/js-worker-execution');
    let handler: (event: MessageEvent) => Promise<void> = async () => {};
    vi.stubGlobal('postMessage', (message: { type: string }) => {
      if (message.type !== 'paused') return;
      pauses.push(message as Paused);
      const data = pauses.length === 1 ? { type: 'step', runId: 'dbg', mode: 'over' } : { type: 'resume', runId: 'dbg' };
      setTimeout(() => void handler({ data } as MessageEvent));
    });
    handler = createJsWorkerMessageHandler(globalThis as unknown as Worker);
    const source = ['function job(n) {', '  return n * 2;', '}', 'for (const x of [1, 2, 3]) {', '  job(x);', '}', "console.log('end');"].join('\n');
    const { code } = instrumentForDebugger(source);
    const breakpoints = [{ line: 2, mode: 'conditional', condition: 'n === 1' }];
    await handler({ data: { type: 'execute', runId: 'dbg', code, debug: true, breakpoints } } as MessageEvent);
    // Nested loop bodies now yield, so stepping out of job(1) lands on line 5 with x = 2.
    expect(pauses[1]).toMatchObject({ line: 5, reason: 'step', locals: expect.objectContaining({ x: '2' }) });
  });

  it('resumes a call after its own await under the caller that made it, not the call that ran meanwhile', async () => {
    const source = [
      'const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));',
      'async function helper(x) {',
      '  const y = x;',
      '  return y;',
      '}',
      'async function job(ms) {',
      '  const v = await helper(await wait(ms));',
      '  return v;',
      '}',
      'async function other() {',
      '  await wait(1);',
      '  await wait(100);',
      '}',
      'await Promise.all([() => job(20), () => other()].map((f) => f()));',
    ].join('\n');
    const [pause] = await debugRun(source, [3], 1);
    expect(pause!.callStack.map(frame => [frame.functionName, frame.line])).toEqual([
      ['helper', 3],
      ['job', 7],
      ['<module>', 14],
    ]);
  });

  it('keeps the frames out of reach of user code', async () => {
    const source = ['async function f() {', '  __lingua_dbg_f.parent = __lingua_dbg_f;', '  const a = 1;', '}', 'await f();'].join('\n');
    const [pause] = await debugRun(source, [3], 1);
    expect(pause!.callStack.map(frame => frame.functionName)).toEqual(['f', '<module>']);
  });

  it('reads the locals as the paused statement found them when no other pause is waiting', async () => {
    const source = ['let count = 0;', 'Promise.resolve().then(() => count++);', 'const seen = count;'].join('\n');
    const [pause] = await debugRun(source, [3], 1);
    expect(pause!.locals.count).toBe('0');
  });
});
