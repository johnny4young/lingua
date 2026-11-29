import { LIVE_RUN_MAX_LOOPS, LIVE_RUN_THROTTLE_MS, type LiveLoopSpan, type LiveRunSnapshot } from '../../shared/liveRun';
import { liveLoopOf, resetLoop, sizeOf, type ActiveLoop, type JsWorkerLiveState } from './js-worker-live-loops';

// Probes read the clock on a countdown that grows while they come faster than
// SAMPLE_MS. A loop calls in about every LOOP_CALL_MS, at most MAX_STRIDE passes
// apart; fewer calls let V8 keep a loop's optimized code.
const SAMPLE_MS = 0.5;
const MAX_COUNTDOWN = 512;
const LOOP_CALL_MS = 2;
const MAX_GROWTH = 16;
const MAX_STRIDE = 1 << 24;
// A loop that calls out can slow down at any pass, so it calls in at least this often.
const MAX_OPEN_STRIDE = 1024;

export interface JsWorkerLiveTracker {
  readonly state: JsWorkerLiveState;
  readonly line: (line: number) => void;
  /** Opens a loop that calls out; returns the pass of its first `pass` call. */
  readonly loop: (id: number, name?: string) => number;
  /**
   * A loop's pass reached its threshold; returns the next one. A loop that
   * never calls out is not on the stack and passes its loop variable here.
   */
  readonly pass: (id: number, pass: number, value?: unknown, name?: string) => number;
  readonly of: <T>(id: number, value: T) => T;
  /** The innermost running loop's pass number, 0 outside loops. */
  readonly passOrdinal: () => number;
  readonly stop: () => void;
}

/** `loopSpans[id]` is the header and body end of loop `id` in the source. */
export function createJsWorkerLive(
  post: (live: LiveRunSnapshot) => void,
  loopSpans: readonly LiveLoopSpan[],
  now: () => number = () => performance.now()
): JsWorkerLiveTracker {
  const start = now();
  // Each loop starts a run with the stride its last run ended on.
  const strides = loopSpans.map(() => 1);
  const state: JsWorkerLiveState = { line: 0, pass: 0, value: undefined, depth: 0, strides, slow: false };
  // The pass a loop's next call is due at and when its last came; a call off schedule starts a new run of the loop.
  const due = new Float64Array(loopSpans.length).fill(Number.NaN);
  const lastCall = new Float64Array(loopSpans.length);
  let sampledLine = 0;
  let lineStart = start;
  let countdown = 1;
  let budget = 1;
  let lastProbe = start;
  let lastSample = start;
  let lastPost = start;
  let ordinals = 0;
  // Entries past `size` are kept for reuse: an inner loop opens once per outer pass.
  const stack: ActiveLoop[] = [];
  let size = 0;
  const reporting = {} as ActiveLoop;

  // `finally` blocks close loops by restoring `state.depth`; the stack follows on its next read.
  const top = (): ActiveLoop | undefined => {
    const { depth } = state;
    if (Number.isInteger(depth) && depth >= 0 && depth < size) size = depth;
    return size > 0 ? stack[size - 1] : undefined;
  };

  const sample = (at: number, exact: boolean, self?: ActiveLoop) => {
    const line = typeof state.line === 'number' ? state.line : 0;
    if (line !== sampledLine) {
      lineStart = exact ? at : lastSample;
      sampledLine = line;
    }
    lastSample = at;
    const innermost = top();
    if (line <= 0 || at - lastPost < LIVE_RUN_THROTTLE_MS) return;
    lastPost = at;
    if (innermost) {
      innermost.pass = state.pass;
      innermost.value = state.value;
    }
    const loops = stack.slice(0, size).map(liveLoopOf);
    if (self) loops.push(liveLoopOf(self));
    post({ line, lineMs: at - lineStart, elapsedMs: at - start, loops: loops.slice(-LIVE_RUN_MAX_LOOPS) });
  };

  // Fires only while the run awaits, which is when a probe cannot.
  const heartbeat = setInterval(() => sample(now(), false), LIVE_RUN_THROTTLE_MS);

  return {
    state,
    line(line) {
      state.line = line;
      if (--countdown > 0) return;
      const at = now();
      const gap = at - lastProbe;
      lastProbe = at;
      sample(at, budget === 1);
      budget = gap < SAMPLE_MS / 2 ? Math.min(budget * 2, MAX_COUNTDOWN) : gap > SAMPLE_MS * 2 ? 1 : budget;
      countdown = budget;
    },
    loop(id, name) {
      const outer = top();
      if (outer) {
        outer.pass = state.pass;
        outer.value = state.value;
      }
      resetLoop((stack[size] ??= {} as ActiveLoop), id, loopSpans[id], name);
      size += 1;
      state.depth = size;
      state.pass = 0;
      state.value = undefined;
      return Math.min(strides[id] ?? 1, MAX_OPEN_STRIDE);
    },
    pass(id, pass, value, name) {
      if (!Number.isSafeInteger(id) || id < 0 || id >= loopSpans.length || !Number.isSafeInteger(pass)) return pass + 1;
      let self: ActiveLoop | undefined;
      if (top()?.id !== id) {
        self = resetLoop(reporting, id, loopSpans[id], name, pass, value);
      }
      const at = now();
      const stride = strides[id]!;
      // Sized from the last stride's time, growing at most MAX_GROWTH times per call; shrinks at once when passes slow down.
      const gap = at - lastCall[id]!;
      const sized = gap > 0 ? Math.floor((stride * LOOP_CALL_MS) / gap) : MAX_STRIDE;
      const cap = self ? MAX_STRIDE : MAX_OPEN_STRIDE;
      const next = Math.min(cap, pass !== due[id] ? stride : Math.max(1, Math.min(MAX_STRIDE, stride * MAX_GROWTH, sized)));
      if (!self) state.slow = next === 1;
      strides[id] = next;
      due[id] = pass + next;
      lastCall[id] = at;
      sample(at, false, self);
      return pass + next;
    },
    of(id, value) {
      const entry = top();
      if (entry?.id === id) entry.total = sizeOf(value);
      return value;
    },
    passOrdinal() {
      const entry = top();
      if (entry === undefined) return 0;
      if (state.pass !== entry.numberedPass) {
        entry.numberedPass = state.pass;
        entry.ordinal = ++ordinals;
      }
      return entry.ordinal;
    },
    stop: () => clearInterval(heartbeat),
  };
}
