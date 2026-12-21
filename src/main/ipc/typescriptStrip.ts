import { Worker } from 'node:worker_threads';
import { registerOwnerCleanup } from '../runners/ownerReset';
import { typedHandle } from './typedHandle';

const MAX_STRIP_SOURCE_LENGTH = 200_000;
// swc can backtrack for seconds on a few hundred characters of nested arrow
// functions. Thread startup gets its own, looser budget.
const STRIP_TIMEOUT_MS = 750;
const STARTUP_TIMEOUT_MS = 5_000;
const BACKOFF_FAILURE_THRESHOLD = 3;
const BACKOFF_BASE_MS = 2_000;
const BACKOFF_MAX_MS = 16_000;

// Plain CommonJS so bundling cannot rename what the thread requires. Syntax
// Node refuses or the worker's async body cannot compile returns null; any
// other error (a wasm trap, a stack overflow) asks for a fresh thread.
const WORKER_SOURCE = `
const { parentPort } = require('node:worker_threads');
const { stripTypeScriptTypes } = require('node:module');
const { Script } = require('node:vm');
if (typeof stripTypeScriptTypes !== 'function') {
  throw new Error('stripTypeScriptTypes is unavailable');
}
const expected = /^ERR_(UNSUPPORTED|INVALID)_TYPESCRIPT_SYNTAX$/;
// Node blanks a type-only statement together with its own semicolon, which
// can join the statements on either side, as in a no-semicolon ;(iife)().
const joinsStatements = (code, js) => {
  for (let i = code.indexOf(';'); i !== -1; i = code.indexOf(';', i + 1)) {
    if (js[i] === ';') continue;
    let next = i + 1;
    while (/\\s/.test(js[next] || '')) next++;
    if (!'([+-/\\x60'.includes(js[next] || ' ')) continue;
    let prev = i - 1;
    while (/\\s/.test(js[prev] || '')) prev--;
    if (prev >= 0 && js[prev] !== ';' && js[prev] !== '{') return true;
  }
  return false;
};
parentPort.on('message', ({ id, code }) => {
  try {
    const js = stripTypeScriptTypes(code, { mode: 'strip' });
    if (joinsStatements(code, js)) return parentPort.postMessage({ id, js: null });
    new Script('(async function () {\\n' + js + '\\n})');
    parentPort.postMessage({ id, js });
  } catch (error) {
    const broken = !(error instanceof SyntaxError) && !expected.test(error && error.code);
    parentPort.postMessage({ id, js: null, broken });
  }
});
`;

interface Waiting {
  readonly code: string;
  readonly resolve: (js: string | null) => void;
}

interface Running {
  readonly id: number;
  readonly resolve: (js: string | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Erasable TypeScript as worker-ready JavaScript with every line and column
 * unchanged, or null when esbuild has to transform it. One request runs at a
 * time on a thread main can kill; each owner keeps at most one waiting request
 * and repeated infrastructure failures open a bounded cooldown.
 */
export class TypeScriptStripper {
  private worker: Worker | null = null;
  private online = false;
  private running: Running | null = null;
  private readonly waiting = new Map<number, Waiting>();
  private nextId = 0;
  private consecutiveInfraFailures = 0;
  private backoffUntil = 0;

  constructor(
    private readonly timeoutMs = STRIP_TIMEOUT_MS,
    private readonly createWorker = () => new Worker(WORKER_SOURCE, { eval: true }),
    private readonly now: () => number = Date.now,
    private readonly startupTimeoutMs = STARTUP_TIMEOUT_MS
  ) {}

  strip(code: unknown, ownerId = 0): Promise<string | null> {
    if (typeof code !== 'string' || code.length > MAX_STRIP_SOURCE_LENGTH) {
      return Promise.resolve(null);
    }
    if (this.isInBackoff()) {
      return Promise.resolve(null);
    }
    return new Promise(resolve => {
      const previous = this.waiting.get(ownerId);
      if (previous) {
        this.waiting.delete(ownerId);
        previous.resolve(null);
      }
      this.waiting.set(ownerId, { code, resolve });
      this.pump();
    });
  }

  cancelOwner(ownerId: number): void {
    const pending = this.waiting.get(ownerId);
    if (!pending) return;
    this.waiting.delete(ownerId);
    pending.resolve(null);
  }

  dispose(): void {
    this.drainWaiting();
    this.replaceWorker(false);
  }

  private isInBackoff(): boolean {
    return this.backoffUntil > 0 && this.now() < this.backoffUntil;
  }

  private drainWaiting(): void {
    if (this.waiting.size === 0) return;
    const entries = [...this.waiting.values()];
    this.waiting.clear();
    for (const entry of entries) entry.resolve(null);
  }

  private recordInfraFailure(): void {
    this.consecutiveInfraFailures += 1;
    if (this.consecutiveInfraFailures < BACKOFF_FAILURE_THRESHOLD) return;
    const exponent = this.consecutiveInfraFailures - BACKOFF_FAILURE_THRESHOLD;
    const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** exponent);
    this.backoffUntil = this.now() + delay;
    this.drainWaiting();
  }

  private clearBackoff(): void {
    this.consecutiveInfraFailures = 0;
    this.backoffUntil = 0;
  }

  private pump(): void {
    if (this.isInBackoff()) {
      this.drainWaiting();
      return;
    }
    if (this.running || this.waiting.size === 0) return;
    const next = this.waiting.entries().next();
    if (next.done) return;
    const [ownerId, { code, resolve }] = next.value;
    this.waiting.delete(ownerId);
    const id = ++this.nextId;
    const isStartup = !this.online;
    const timer = this.startTimer(
      isStartup ? this.startupTimeoutMs : this.timeoutMs,
      isStartup
    );
    this.running = { id, resolve, timer };
    try {
      this.ensureWorker().postMessage({ id, code });
    } catch {
      this.replaceWorker(true);
    }
  }

  private startTimer(ms: number, infraFailure: boolean): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => this.replaceWorker(infraFailure), ms);
    timer.unref();
    return timer;
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = this.createWorker();
    worker.unref();
    worker.once('online', () => {
      if (this.worker !== worker) return;
      this.online = true;
      if (!this.running) return;
      clearTimeout(this.running.timer);
      // Post-online timeouts reflect runaway source input, not broken worker startup.
      this.running.timer = this.startTimer(this.timeoutMs, false);
    });
    worker.on('message', (reply: { id?: unknown; js?: unknown; broken?: unknown }) => {
      // A replaced thread can still deliver a queued reply.
      if (this.worker !== worker || reply.id !== this.running?.id) return;
      if (reply.broken === true) {
        // Post-online broken replies can be input-induced (e.g. deeply nested syntax);
        // replace the thread without opening global backoff against sibling windows.
        this.replaceWorker(!this.online);
        return;
      }
      this.clearBackoff();
      this.settle(typeof reply.js === 'string' ? reply.js : null);
    });
    worker.on('error', () => {
      if (this.worker === worker) this.replaceWorker(true);
    });
    worker.on('exit', () => {
      if (this.worker === worker) this.replaceWorker(true);
    });
    this.worker = worker;
    return worker;
  }

  /** Kills the thread, fails the running request, and lets the next one start a fresh thread. */
  private replaceWorker(infraFailure: boolean): void {
    const worker = this.worker;
    this.worker = null;
    this.online = false;
    void worker?.terminate();
    if (infraFailure) this.recordInfraFailure();
    this.settle(null);
  }

  private settle(js: string | null): void {
    const running = this.running;
    if (!running) return;
    clearTimeout(running.timer);
    this.running = null;
    running.resolve(js);
    this.pump();
  }
}

export function registerTypeScriptHandlers(): void {
  const stripper = new TypeScriptStripper();
  const owners = new Map<number, () => void>();
  typedHandle('typescript:strip', (event, code: unknown) => {
    if (event.sender.isDestroyed()) return null;
    const ownerId = registerOwnerCleanup(event.sender, owners, id => stripper.cancelOwner(id));
    return stripper.strip(code, ownerId);
  });
}
