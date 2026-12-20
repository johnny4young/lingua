// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

// The worker modules read `self` on import; here it is the test's globalThis.
vi.hoisted(() => {
  (globalThis as { self?: unknown }).self = globalThis;
});

import type { ExecutionTimeline, TimelineProgress } from '@/../shared/timeline';
import { TIMELINE_MAX_FRAMES, TIMELINE_MAX_STEPS, TIMELINE_MAX_VARS } from '@/../shared/timeline';
import { instrumentForTimeline } from '@/runtime/timelineInstrument';
import { createJsWorkerTimeline, previewTimelineValue } from '@/workers/js-worker-timeline';
import { sanitizeTimeline, sanitizeTimelineSteps } from '@/../shared/timeline';

type Message = { type: string; [key: string]: unknown };

/** Runs recorded code through the real JS worker handler. */
async function record(source: string, recordRun = true) {
  vi.resetModules();
  const messages: Message[] = [];
  vi.stubGlobal('postMessage', (message: Message) => messages.push(message));
  vi.stubGlobal('self', globalThis);
  const { createJsWorkerMessageHandler } = await import('@/workers/js-worker-execution');
  const handler = createJsWorkerMessageHandler(globalThis as unknown as Worker);
  const code = recordRun ? instrumentForTimeline(source).code : source;
  await handler({ data: { type: 'execute', runId: 'rec', code, record: recordRun } } as MessageEvent);
  const timeline = (messages.find(message => message.type === 'timeline') as { timeline?: ExecutionTimeline } | undefined)?.timeline;
  return { messages, timeline };
}

afterEach(() => vi.unstubAllGlobals());

describe('JS worker timeline', () => {
  it('records every step with values, frames and the console line, before done', async () => {
    const { messages, timeline } = await record(
      ['function double(n) {', '  const twice = n * 2;', '  return twice;', '}', 'const values = [1, 2];', 'for (const v of values) {', '  console.log(double(v));', '}'].join('\n')
    );
    expect(timeline?.truncated).toBe(false);
    expect(timeline?.steps.map(step => step.line)).toEqual([5, 6, 7, 2, 3, 7, 2, 3]);
    expect(timeline?.steps[3]).toMatchObject({
      line: 2,
      frames: [{ name: '<module>', line: 7 }, { name: 'double', line: 2 }],
      vars: [['n', '1']],
    });
    expect(timeline?.steps[4]?.vars).toEqual([['n', '1'], ['twice', '2']]);
    expect(timeline?.steps[4]?.log).toBe('log');
    expect(messages.findIndex(message => message.type === 'timeline')).toBeLessThan(messages.findIndex(message => message.type === 'done'));
  });

  it('marks console.table output on the step that wrote it', async () => {
    const { timeline } = await record('const rows = [{ a: 1 }];\nconsole.table(rows);');
    expect(timeline?.steps.at(-1)).toMatchObject({ line: 2, log: 'log' });
  });

  it('marks the step where the run threw', async () => {
    const { timeline } = await record('const a = 1;\nnull.boom;');
    expect(timeline?.steps.at(-1)).toMatchObject({ line: 2, error: true });
  });

  it('posts the steps while the run goes, before an await ends', async () => {
    const started = performance.now();
    const { messages, timeline } = await record(
      ['const names = ["api", "db"];', 'for (const name of names) {', '  await new Promise(resolve => setTimeout(resolve, 250));', '  console.log(name);', '}'].join('\n')
    );
    const progress = messages.filter(message => message.type === 'timeline-steps') as unknown as Array<{ steps: ExecutionTimeline['steps']; ms: number }>;
    expect(progress.length).toBeGreaterThanOrEqual(2);
    expect(progress.flatMap(entry => entry.steps.map(step => step.line))).toEqual(timeline!.steps.map(step => step.line).slice(0, progress.flatMap(entry => entry.steps).length));
    expect(progress[0]!.steps.map(step => step.line)).toContain(3);
    for (const entry of progress) expect(entry.ms).toBeGreaterThanOrEqual(entry.steps.at(-1)!.ms!);
    // Nothing after the whole timeline.
    const last = messages.findIndex(message => message.type === 'timeline');
    expect(messages.slice(last).some(message => message.type === 'timeline-steps')).toBe(false);
    expect(performance.now() - started).toBeGreaterThanOrEqual(450);
  });

  it('posts steps at most once per progress window and none after the snapshot', () => {
    let clock = 0;
    const posts: number[][] = [];
    const timeline = createJsWorkerTimeline(() => clock, ({ steps }) => posts.push(steps.map(step => step.line)));
    timeline.rec(1, () => ({}));
    clock = 50;
    timeline.rec(2, () => ({}));
    expect(posts).toEqual([]);
    clock = 120;
    timeline.rec(3, () => ({}));
    expect(posts).toEqual([[1, 2, 3]]);
    clock = 130;
    timeline.rec(4, () => ({}));
    timeline.flushSteps();
    expect(posts).toEqual([[1, 2, 3], [4]]);
    timeline.flushSteps();
    timeline.rec(5, () => ({}));
    timeline.snapshot();
    timeline.flushSteps();
    expect(posts).toHaveLength(2);
  });

  it('sends the marks a posted step gets later with the next post, so a run cut short keeps them', () => {
    let clock = 0;
    const posts: TimelineProgress[] = [];
    // Cloned as postMessage does, so later marks do not reach what was already posted.
    const timeline = createJsWorkerTimeline(() => clock, progress => posts.push(structuredClone(progress)));
    clock = 120;
    // The step posts as it is recorded, before its statement logs.
    timeline.rec(1, () => ({}));
    timeline.noteConsole('warn');
    expect(posts).toHaveLength(1);
    expect(posts[0]!.steps[0]!.log).toBeUndefined();
    timeline.flushSteps();
    expect(posts[1]).toMatchObject({ steps: [], marks: { log: 'warn' } });
    timeline.flushSteps();
    expect(posts).toHaveLength(2);
    timeline.rec(2, () => ({}));
    timeline.noteConsole('log');
    timeline.flushSteps();
    expect(posts[2]).toMatchObject({ steps: [{ line: 2, log: 'log' }] });
    expect(posts[2]!.marks).toBeUndefined();
  });

  it('records the last own line of a statement that spans several', async () => {
    const { timeline } = await record(['const total = [1, 2]', '  .map(n => n * 2)', '  .reduce((a, b) => a + b, 0);', 'if (total > 0) {', '  console.log(total);', '}'].join('\n'));
    expect(timeline?.steps.map(step => [step.line, step.end])).toEqual([
      [1, 3],
      [4, undefined],
      [5, undefined],
    ]);
  });

  it('posts no timeline for a normal run', async () => {
    const { timeline, messages } = await record('const a = 1;', false);
    expect(timeline).toBeUndefined();
    expect(messages.some(message => message.type === 'done')).toBe(true);
  });
});

describe('timeline step buffer', () => {
  it('stops at the step cap and keeps only the current line afterwards', () => {
    const timeline = createJsWorkerTimeline();
    const getLocals = vi.fn(() => ({ i: 1 }));
    for (let i = 0; i < TIMELINE_MAX_STEPS + 10; i += 1) timeline.rec(1, getLocals);
    expect(timeline.snapshot().steps).toHaveLength(TIMELINE_MAX_STEPS);
    expect(timeline.snapshot().truncated).toBe(true);
    expect(getLocals).toHaveBeenCalledTimes(TIMELINE_MAX_STEPS);
  });

  it('caps variables per step, skips functions, keeps the strongest console method and survives a throwing getter', () => {
    const timeline = createJsWorkerTimeline();
    const many = Object.fromEntries(Array.from({ length: TIMELINE_MAX_VARS + 5 }, (_, i) => [`v${i}`, i]));
    timeline.rec(1, () => ({ fn: () => 1, ...many }));
    expect(timeline.snapshot().steps[0]!.vars).toHaveLength(TIMELINE_MAX_VARS);
    expect(timeline.snapshot().steps[0]!.vars[0]).toEqual(['v0', '0']);
    timeline.noteConsole('warn');
    timeline.noteConsole('log');
    expect(timeline.snapshot().steps[0]!.log).toBe('warn');
    timeline.rec(2, () => {
      throw new Error('getter');
    });
    expect(timeline.snapshot().steps[1]).toMatchObject({ line: 2, vars: [] });
    timeline.exit();
    expect(timeline.snapshot().steps[1]!.frames).toEqual([{ name: '<module>', line: 2 }]);
  });

  it('records the true depth and a distinct id for each call', () => {
    const timeline = createJsWorkerTimeline();
    for (let depth = 0; depth < TIMELINE_MAX_FRAMES + 2; depth += 1) timeline.enter('f', 1);
    timeline.rec(2, () => ({}));
    timeline.exit();
    timeline.enter('g', 3);
    timeline.rec(4, () => ({}));
    const [deepStep, sibling] = timeline.snapshot().steps;
    expect(deepStep).toMatchObject({ depth: TIMELINE_MAX_FRAMES + 2, call: TIMELINE_MAX_FRAMES + 2 });
    expect(deepStep!.frames).toHaveLength(TIMELINE_MAX_FRAMES);
    expect(sibling).toMatchObject({ depth: TIMELINE_MAX_FRAMES + 2, call: TIMELINE_MAX_FRAMES + 3 });
    expect(sanitizeTimeline({ steps: [{ line: 1, frames: [], vars: [], depth: -1, call: 2.5 }] })!.steps[0]).toEqual({ line: 1, frames: [], vars: [] });
  });

  it('times each step on the run clock without the time spent reading locals', () => {
    let clock = 100;
    const timeline = createJsWorkerTimeline(() => clock);
    clock = 110;
    timeline.rec(1, () => {
      clock += 50;
      return {};
    });
    clock += 30;
    timeline.rec(2, () => ({}));
    clock += 5;
    const snapshot = timeline.snapshot();
    expect(snapshot.steps.map(step => step.ms)).toEqual([10, 40]);
    expect(snapshot.ms).toBe(45);
  });

  it('cuts long values to their preview length', () => {
    const timeline = createJsWorkerTimeline();
    timeline.rec(1, () => ({ text: 'x'.repeat(500) }));
    expect(timeline.snapshot().steps[0]!.vars[0]![1]).toHaveLength(120);
  });
});

describe('timeline value preview', () => {
  it('never runs getters, toJSON or user code while previewing', () => {
    const getter = vi.fn(() => 1);
    const toJSON = vi.fn(() => 'x');
    const value = { a: 1, toJSON, get b() { return getter(); } };
    expect(previewTimelineValue(value)).toBe('{ a: 1, toJSON: [Function], b: [Getter] }');
    expect(getter).not.toHaveBeenCalled();
    expect(toJSON).not.toHaveBeenCalled();
  });

  it('stays short for huge or deep values and survives values that refuse to convert', () => {
    const big = Array.from({ length: 200_000 }, (_, i) => i);
    const started = performance.now();
    const shown = previewTimelineValue(big);
    expect(performance.now() - started).toBeLessThan(50);
    expect(shown.length).toBeLessThanOrEqual(120);
    const sparse: unknown[] = [];
    sparse.length = 20_000_000;
    const sparseStarted = performance.now();
    expect(previewTimelineValue(sparse).startsWith('[ undefined, undefined')).toBe(true);
    expect(performance.now() - sparseStarted).toBeLessThan(50);
    expect(previewTimelineValue({ a: { b: { c: 1 } } })).toBe('{ a: { b: {…} } }');
    const looped = Object.create(null) as Record<string, unknown>;
    looped.self = looped;
    expect(previewTimelineValue(looped)).toBe('{ self: { self: {…} } }');
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(previewTimelineValue(proxy)).toBe('[unreadable]');
    expect(previewTimelineValue([3, 1])).toBe('[ 3, 1 ]');
    expect(previewTimelineValue('hi')).toBe('"hi"');
  });

  it('slices huge strings, error messages, and object keys before serialization without splitting surrogates', () => {
    const isWellFormed = (text: string) =>
      !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text);

    const huge = 'x'.repeat(2_000_000);
    const previews: string[] = [];
    const started = performance.now();
    for (let i = 0; i < 200; i += 1) previews.push(previewTimelineValue(huge));
    expect(performance.now() - started).toBeLessThan(500);
    expect(previews.every(p => p.length === 120 && p.startsWith('"') && p.endsWith('…'))).toBe(true);

    expect(previewTimelineValue('a'.repeat(118))).toBe(`"${'a'.repeat(118)}"`);
    expect(previewTimelineValue('a'.repeat(118))).toHaveLength(120);
    const over = previewTimelineValue('a'.repeat(119));
    expect(over).toHaveLength(120);
    expect(over.endsWith('…')).toBe(true);

    // Odd prefix before emoji forces clip() to step back rather than leaving a lone high surrogate.
    const oddEmoji = previewTimelineValue(`a${'😀'.repeat(100)}`);
    expect(oddEmoji).toHaveLength(119);
    expect(oddEmoji.endsWith('…')).toBe(true);
    expect(isWellFormed(oddEmoji)).toBe(true);

    const boundary120 = previewTimelineValue(`${'a'.repeat(117)}😀x`);
    expect(boundary120).toHaveLength(119);
    expect(isWellFormed(boundary120)).toBe(true);

    const loneBeforePair = previewTimelineValue(`${'a'.repeat(119)}\uD83D😀`);
    expect(loneBeforePair.length).toBeLessThanOrEqual(120);
    expect(loneBeforePair.endsWith('…')).toBe(true);

    const escaped = previewTimelineValue('\u0000'.repeat(2_000_000));
    expect(escaped.length).toBeLessThanOrEqual(120);
    expect(escaped.startsWith('"\\u0000')).toBe(true);
    expect(escaped.endsWith('\\u0000…')).toBe(true);

    const errPreview = previewTimelineValue(new Error('e'.repeat(2_000_000)));
    expect(errPreview).toHaveLength(120);
    expect(errPreview.startsWith('Error: e')).toBe(true);

    const errEmoji = previewTimelineValue(new Error(`${'e'.repeat(101)}${'😀'.repeat(20)}`));
    expect(errEmoji.length).toBeLessThanOrEqual(120);
    expect(isWellFormed(errEmoji)).toBe(true);

    const errGetter = vi.fn(() => 'secret');
    const customToString = vi.fn(() => 'boom');
    const getterErr = new Error('ok');
    Object.defineProperty(getterErr, 'message', { get: errGetter });
    expect(previewTimelineValue(getterErr)).toBe('Error: [Getter]');
    expect(errGetter).not.toHaveBeenCalled();

    const objMsgErr = new Error('ok');
    Object.defineProperty(objMsgErr, 'message', { value: { toString: customToString } });
    expect(previewTimelineValue(objMsgErr)).toBe('Error: [Object]');
    expect(customToString).not.toHaveBeenCalled();

    const hugeNameErr = new Error('ignored');
    hugeNameErr.name = 'N'.repeat(2_000_000);
    const hugeNamePreview = previewTimelineValue(hugeNameErr);
    expect(hugeNamePreview).toHaveLength(120);
    expect(hugeNamePreview.startsWith('NNN')).toBe(true);

    const keyPreview = previewTimelineValue({ ['k'.repeat(2_000_000)]: 1 });
    expect(keyPreview).toHaveLength(120);
    expect(keyPreview.startsWith('{ "kkk')).toBe(true);

    const keyEmoji = previewTimelineValue({ [`${'a'.repeat(116)}😀`]: 1 });
    expect(keyEmoji.length).toBeLessThanOrEqual(120);
    expect(isWellFormed(keyEmoji)).toBe(true);

    const timeline = createJsWorkerTimeline();
    const largeLocal = 'z'.repeat(1_500_000);
    const recStarted = performance.now();
    for (let i = 0; i < 500; i += 1) timeline.rec(1, () => ({ text: largeLocal }));
    expect(performance.now() - recStarted).toBeLessThan(500);
    expect(timeline.snapshot().steps[0]!.vars[0]![1]).toHaveLength(120);
  });

  it('hands JSON.stringify at most the preview length, whatever the value size', () => {
    const stringify = vi.spyOn(JSON, 'stringify');
    const big = 'q'.repeat(1_000_000);
    previewTimelineValue(big);
    previewTimelineValue({ [big]: big });
    const longest = Math.max(...stringify.mock.calls.map(([arg]) => (typeof arg === 'string' ? arg.length : 0)));
    stringify.mockRestore();
    expect(longest).toBeLessThanOrEqual(120);
  });

  it('never cuts a preview inside a JSON escape', () => {
    const backslashes = previewTimelineValue('\\'.repeat(500));
    expect(backslashes.endsWith('…')).toBe(true);
    expect(backslashes.slice(0, -1).match(/\\+$/)![0].length % 2).toBe(0);
    for (const pad of [112, 113, 114, 115, 116]) {
      const cut = previewTimelineValue(`${'a'.repeat(pad)}${'\u0001'.repeat(50)}`);
      expect(cut.slice(0, -1)).not.toMatch(/\\u[0-9a-f]{0,3}$/);
    }
  });

  it('previews a DOMException by its name and message but not a user accessor', () => {
    expect(previewTimelineValue(new DOMException('The operation was aborted', 'AbortError'))).toBe('AbortError: The operation was aborted');
    const accessor = vi.fn(() => 'secret');
    class Odd extends Error {
      get name() {
        return accessor();
      }
    }
    expect(previewTimelineValue(new Odd('x'))).toBe('[Getter]: x');
    expect(accessor).not.toHaveBeenCalled();
  });

  it('never throws into user code, whatever the recorder is called with', () => {
    const timeline = createJsWorkerTimeline();
    expect(() => timeline.rec(() => 1, 'not a function')).not.toThrow();
    expect(() => timeline.enter({ toString: null }, Symbol('line'))).not.toThrow();
    timeline.rec(2, () => ({ x: 1 }));
    const steps = timeline.snapshot().steps;
    expect(steps[0]).toMatchObject({ line: 0, vars: [] });
    expect(steps[1]).toMatchObject({ line: 2, frames: [{ name: '<module>', line: 0 }, { name: '<anonymous>', line: 2 }] });
    const guarded = createJsWorkerTimeline();
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(() => guarded.rec(1, () => proxy)).not.toThrow();
    expect(guarded.snapshot().truncated).toBe(true);
  });

  it('re-applies the caps and types to a timeline from the worker', () => {
    const forged = {
      steps: [
        { line: 'x', frames: [{ name: { evil: true }, line: 3 }], vars: [['n', 1], 'bad'], log: 'shout', error: 'yes' },
        null,
        { line: 4, frames: [], vars: [['k', 'v'.repeat(500)]], log: 'warn', error: true },
      ],
      truncated: 'no',
    };
    expect(sanitizeTimeline(forged)).toEqual({
      steps: [
        { line: 0, frames: [{ name: '<anonymous>', line: 3 }], vars: [['n', ''], ['', '']] },
        { line: 4, frames: [], vars: [['k', 'v'.repeat(120)]], log: 'warn', error: true },
      ],
      truncated: false,
    });
    expect(sanitizeTimeline({ steps: [{ line: 1, ms: 4.5 }, { line: 2, ms: -1 }, { line: 3, ms: 'x' }], ms: 9 })).toMatchObject({
      steps: [{ line: 1, ms: 4.5 }, { line: 2 }, { line: 3 }],
      ms: 9,
    });
    expect(sanitizeTimeline({ steps: [{ line: 2, ms: -1 }], ms: Number.NaN })?.steps[0]).not.toHaveProperty('ms');
    expect(sanitizeTimeline({ steps: [], ms: Number.POSITIVE_INFINITY })).not.toHaveProperty('ms');
    expect(sanitizeTimeline({ steps: 'no' })).toBeUndefined();
  });

  it('keeps a span only past its own line, and a batch of only late marks', () => {
    expect(sanitizeTimeline({ steps: [{ line: 2, end: 4 }, { line: 3, end: 3 }, { line: 5, end: 'x' }, { line: 0, end: 2 }] })!.steps.map(step => step.end)).toEqual([4, undefined, undefined, undefined]);
    expect(sanitizeTimelineSteps({ steps: [], ms: 5, marks: { log: 'warn', error: 'yes' } })).toEqual({ steps: [], ms: 5, marks: { log: 'warn' } });
    expect(sanitizeTimelineSteps({ steps: [], ms: 5, marks: { log: 'shout' } })).toBeNull();
    expect(sanitizeTimelineSteps({ steps: [], ms: 5, marks: null })).toBeNull();
  });
});

