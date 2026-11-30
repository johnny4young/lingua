// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  (globalThis as { self?: unknown }).self = globalThis;
});

import { LIVE_RUN_THROTTLE_MS, sanitizeLiveRun, type LiveRunSnapshot } from '@/../shared/liveRun';
import { instrumentForLive } from '@/runtime/liveInstrument';
import { createJsWorkerLive } from '@/workers/js-worker-live';

type Message = { type: string; [key: string]: unknown };

async function run(source: string) {
  vi.resetModules();
  const messages: Array<Message & { at: number }> = [];
  vi.stubGlobal('postMessage', (message: Message) => messages.push({ ...message, at: performance.now() }));
  vi.stubGlobal('self', globalThis);
  const { createJsWorkerMessageHandler } = await import('@/workers/js-worker-execution');
  const handler = createJsWorkerMessageHandler(globalThis as unknown as Worker);
  const { code, loops } = instrumentForLive(source, { maxLine: source.split('\n').length });
  const startedAt = performance.now();
  await handler({ data: { type: 'execute', runId: 'live', code, live: { loops } } } as MessageEvent);
  const lives = messages.filter(message => message.type === 'live-line') as Array<Message & { at: number; live: LiveRunSnapshot; v: number }>;
  return { messages, lives, startedAt };
}

afterEach(() => vi.unstubAllGlobals());

describe('JS worker live line', () => {
  it('reports the line and the pass of each loop through a long loop, throttled', async () => {
    const source = [
      'const names = ["api", "worker", "db"];',
      'let spins = 0;',
      'for (const name of names) {',
      '  const until = Date.now() + 120;',
      '  while (Date.now() < until) {',
      '    spins += 1;',
      '  }',
      '}',
    ].join('\n');
    const { lives, messages, startedAt } = await run(source);
    const done = messages.find(message => message.type === 'done')!;
    expect(lives.length).toBeGreaterThanOrEqual(4);
    // Never more than one snapshot per throttle window, even with millions of probes.
    expect(lives.length).toBeLessThanOrEqual(Math.ceil((done.at - startedAt) / LIVE_RUN_THROTTLE_MS) + 1);
    for (const [index, entry] of lives.entries()) {
      expect(entry.v).toBe(1);
      expect(sanitizeLiveRun(entry.live)).toEqual(entry.live);
      expect(entry.live.loops[0]).toMatchObject({ line: 3, total: 3 });
      expect([5, 6]).toContain(entry.live.line);
      // A call of the for loop between its passes posts while the while loop is closed.
      if (entry.live.loops.length > 1) expect(entry.live.loops[1]?.line).toBe(5);
      if (index > 0) expect(entry.at - lives[index - 1]!.at).toBeGreaterThanOrEqual(LIVE_RUN_THROTTLE_MS - 5);
    }
    expect(lives.map(entry => entry.live.loops[0]!.pass)).toEqual([...lives.map(entry => entry.live.loops[0]!.pass)].sort());
    expect(lives.at(-1)!.live.loops[0]!.pass).toBe(3);
    expect(Math.max(...lives.map(entry => entry.live.loops[1]?.pass ?? 0))).toBeGreaterThan(1000);
  });

  // 250M passes span several 50 ms windows on fast runners (~260 ms) and finish in ~5 s with coverage.
  it('reports a hot loop with no call at its own calls, with the exact pass and loop variable', { timeout: 30_000 }, async () => {
    const { lives } = await run('let total = 0;\nfor (let i = 0; i < 250_000_000; i++) total += i % 3;\ntotal;');
    expect(lives.length).toBeGreaterThanOrEqual(2);
    for (const { live } of lives) {
      expect(live.line).toBe(2);
      const [loop] = live.loops;
      expect(loop).toMatchObject({ line: 2, end: 2, binding: { name: 'i', value: String(loop!.pass - 1) } });
    }
    const passes = lives.map(entry => entry.live.loops[0]!.pass);
    expect(passes).toEqual([...passes].sort((a, b) => a - b));
  });

  it('keeps measuring a blocking sleep on its own line while the run waits', async () => {
    const source = ['let a = 1;', 'await new Promise(resolve => setTimeout(resolve, 300));', 'a += 1;'].join('\n');
    const { lives } = await run(source);
    const waiting = lives.filter(entry => entry.live.line === 2);
    expect(waiting.length).toBeGreaterThanOrEqual(3);
    expect(waiting.at(-1)!.live.lineMs).toBeGreaterThanOrEqual(200);
    expect(waiting.at(-1)!.live.lineMs).toBeLessThanOrEqual(waiting.at(-1)!.live.elapsedMs);
    expect(waiting.map(entry => entry.live.lineMs)).toEqual([...waiting.map(entry => entry.live.lineMs)].sort((a, b) => a - b));
  });

  it('posts nothing for a run shorter than one throttle window', async () => {
    const { lives, messages } = await run('let total = 0;\nfor (let i = 0; i < 1000; i++) total += i;');
    expect(lives).toEqual([]);
    expect(messages.some(message => message.type === 'done')).toBe(true);
  });

  it('tags each output with the pass it came from, so two calls on one line share a pass', async () => {
    const source = [
      'function show(x) { console.log(x); }',
      'show(1); show(2);',
      'for (const v of [3, 4]) {',
      '  show(v); show(v * 10);',
      '}',
      'for (let i = 0; i < 2; i++) {',
      '  for (let j = 0; j < 2; j++) console.log(i, j);',
      '}',
    ].join('\n');
    const { messages } = await run(source);
    const passes = messages.filter(message => message.type === 'console').map(message => message.pass);
    const [first, second, a, b, c, d, ...nested] = passes as number[];
    expect([first, second]).toEqual([0, 0]);
    expect(a).toBe(b);
    expect(c).toBe(d);
    expect(c).not.toBe(a);
    expect(a).toBeGreaterThan(0);
    // Every pass of the inner loop is its own pass, across passes of the outer one.
    expect(new Set(nested).size).toBe(4);
  });

  it('answers magic comments with their pass', async () => {
    const { messages } = await run('let n = 0;\nwhile (n < 2) {\n  n += 1;\n  __mc(4, n);\n}');
    const magic = messages.filter(message => message.type === 'magic-comment');
    expect(magic.map(message => message.value)).toEqual(['1', '2']);
    expect(magic[0]!.pass).not.toBe(magic[1]!.pass);
  });
});

describe('live tracker', () => {
  it('adapts how often it reads the clock to how fast probes come', () => {
    let clock = 0;
    const reads = vi.fn(() => clock);
    const posted: LiveRunSnapshot[] = [];
    const tracker = createJsWorkerLive(live => posted.push(live), [{ line: 1, end: 1 }], reads);
    // Slow lines read the clock at every probe and time each line exactly.
    clock = 10;
    tracker.line(2);
    clock = 30;
    tracker.line(3);
    clock = 80;
    tracker.line(3);
    expect(posted.at(-1)).toMatchObject({ line: 3, lineMs: 50, elapsedMs: 80 });
    // A hot stretch reads it once per growing countdown.
    reads.mockClear();
    for (let i = 0; i < 10_000; i += 1) tracker.line(4 + (i % 2));
    expect(reads.mock.calls.length).toBeLessThan(100);
    tracker.stop();
  });

  it('reports loop passes and totals, outermost first, and drops loops whose finally ran', () => {
    let clock = 0;
    const posted: LiveRunSnapshot[] = [];
    const tracker = createJsWorkerLive(live => posted.push(live), [{ line: 2, end: 6 }, { line: 4, end: 5 }], () => clock);
    const { state } = tracker;
    clock = 10;
    tracker.loop(0, 'name');
    tracker.of(0, new Set(['a', 'b']));
    state.pass = 1;
    state.value = 'a';
    // What the inner loop's block saves before it opens and restores in finally.
    const saved = { pass: state.pass, value: state.value, depth: state.depth };
    tracker.loop(1);
    tracker.of(1, (function* () {})());
    state.pass = 2;
    const first = tracker.passOrdinal();
    clock = 60;
    tracker.line(5);
    expect(posted.at(-1)!.loops).toEqual([
      { line: 2, end: 6, pass: 1, total: 2, binding: { name: 'name', value: '"a"' } },
      { line: 4, end: 5, pass: 2 },
    ]);
    expect(tracker.passOrdinal()).toBe(first);
    state.pass = 3;
    expect(tracker.passOrdinal()).not.toBe(first);
    Object.assign(state, saved);
    expect(tracker.passOrdinal()).toBeGreaterThan(0);
    clock = 120;
    tracker.line(6);
    expect(posted.at(-1)!.loops).toEqual([{ line: 2, end: 6, pass: 1, total: 2, binding: { name: 'name', value: '"a"' } }]);
    Object.assign(state, { pass: 0, value: undefined, depth: 0 });
    expect(tracker.passOrdinal()).toBe(0);
    tracker.stop();
  });

  it('reports a loop that is never opened at its calls, inside the open ones', () => {
    let clock = 0;
    const posted: LiveRunSnapshot[] = [];
    const tracker = createJsWorkerLive(live => posted.push(live), [{ line: 1, end: 6 }, { line: 3, end: 4 }], () => clock);
    tracker.loop(0, 'row');
    Object.assign(tracker.state, { pass: 2, value: 'b', line: 3 });
    clock = 60;
    tracker.pass(1, 7, 6, 'i');
    expect(posted.at(-1)).toEqual({
      line: 3,
      lineMs: 60,
      elapsedMs: 60,
      loops: [
        { line: 1, end: 6, pass: 2, binding: { name: 'row', value: '"b"' } },
        { line: 3, end: 4, pass: 7, binding: { name: 'i', value: '6' } },
      ],
    });
    tracker.stop();
  });

  it('sizes a loop\'s stride from the time its last one took, and starts the next run of the loop from it', () => {
    let clock = 0;
    const tracker = createJsWorkerLive(() => {}, [{ line: 1, end: 2 }], () => clock);
    expect(tracker.state.strides).toEqual([1]);
    // The first call of a run has nothing to time.
    expect(tracker.pass(0, 1)).toBe(2);
    clock += 0.0001;
    // Fast passes grow it, at most 16x per call.
    expect(tracker.pass(0, 2)).toBe(18);
    clock += 0.0016;
    expect(tracker.pass(0, 18)).toBe(18 + 256);
    // A stride that took 10 ms shrinks at once to about 2 ms of passes.
    clock += 10;
    expect(tracker.pass(0, 274)).toBe(274 + 51);
    expect(tracker.state.strides).toEqual([51]);
    // A call off schedule is a new run of the loop: its gap is not timed.
    clock += 1000;
    expect(tracker.pass(0, 51)).toBe(102);
    tracker.stop();
  });

  it('keeps a loop that calls out within 1024 passes a call, and has its probes call in while its passes are slow', () => {
    let clock = 0;
    const tracker = createJsWorkerLive(() => {}, [{ line: 1, end: 3 }], () => clock);
    tracker.state.strides[0] = 1 << 16;
    expect(tracker.loop(0)).toBe(1024);
    expect(tracker.pass(0, 1)).toBe(1025);
    clock += 0.0001;
    expect(tracker.pass(0, 1025)).toBe(2049);
    expect(tracker.state.slow).toBe(false);
    // 1024 passes in 3 s: each pass now takes longer than a call's worth of time.
    clock += 3000;
    expect(tracker.pass(0, 2049)).toBe(2050);
    expect(tracker.state.slow).toBe(true);
    tracker.stop();
  });

  it('caps re-entry probe stride after a fast run so a slowed re-entry shrinks immediately', () => {
    let clock = 0;
    const tracker = createJsWorkerLive(() => {}, [{ line: 1, end: 2 }], () => clock);
    // Ramp a closed loop up past MAX_OPEN_STRIDE.
    let due = 1;
    for (let step = 0; step < 6; step += 1) {
      clock += 0.001;
      due = tracker.pass(0, due);
    }
    expect(due).toBeGreaterThan(100_000);
    // Closed-loop entry stride stays bounded at 1024 for the next invocation.
    expect(tracker.state.strides[0]).toBe(1024);
    // Re-entering at pass 1024 (off previous due) probes at 1024 instead of 16M, then shrinks to 1 when slow.
    const nextDue = tracker.pass(0, 1024);
    expect(nextDue).toBe(2048);
    clock += 5000;
    expect(tracker.pass(0, 2048)).toBe(2049);
    tracker.stop();
  });

  it('resets state.slow when opening an inner loop so outer slow state does not leak in', () => {
    const tracker = createJsWorkerLive(() => {}, [{ line: 1, end: 4 }, { line: 2, end: 3 }], () => 0);
    tracker.loop(0);
    tracker.state.slow = true;
    tracker.loop(1);
    expect(tracker.state.slow).toBe(false);
    tracker.stop();
  });

  it('sends the loop variable as JSON only for primitives and small plain values', () => {
    let clock = 0;
    const posted: LiveRunSnapshot[] = [];
    const tracker = createJsWorkerLive(live => posted.push(live), [{ line: 2, end: 3 }], () => clock);
    tracker.loop(0, 'name');
    const { state } = tracker;
    const bindingAfter = (next: unknown) => {
      state.value = next;
      clock += 60;
      tracker.line(3);
      return posted.at(-1)!.loops[0]!.binding;
    };
    clock = 60;
    tracker.line(3);
    // Before its first pass the state holds nothing yet.
    expect(posted.at(-1)!.loops[0]).not.toHaveProperty('binding');
    state.pass = 1;
    expect(bindingAfter('db')).toEqual({ name: 'name', value: '"db"' });
    expect(bindingAfter(42)).toEqual({ name: 'name', value: '42' });
    expect(bindingAfter([1, 'a', null])).toEqual({ name: 'name', value: '[1,"a",null]' });
    expect(bindingAfter({ id: 1 })).toEqual({ name: 'name', value: '{"id":1}' });
    expect(bindingAfter([{ id: 1 }])).toBeUndefined();
    expect(bindingAfter(new Map())).toBeUndefined();
    let read = false;
    const getter = Object.defineProperty({}, 'x', { enumerable: true, get: () => ((read = true), 1) });
    expect(bindingAfter(getter)).toBeUndefined();
    expect(read).toBe(false);
    expect(bindingAfter('x'.repeat(500))).toBeUndefined();
    // JSON would read these as null or drop them.
    expect(bindingAfter([1, undefined])).toBeUndefined();
    expect(bindingAfter([Number.NaN])).toBeUndefined();
    expect(bindingAfter({ a: undefined })).toBeUndefined();
    const holed = [1, 2, 3];
    delete holed[1];
    expect(bindingAfter(holed)).toBeUndefined();
    tracker.stop();
  });
});

