import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import { setImmediate as nextLoop, setTimeout as delay } from 'node:timers/promises';
import type {
  NativeDebuggerPauseFrame,
  NativeDebuggerStepCommand,
} from '../../shared/nativeDebugger';
import { DapClient, type DapMessage } from './dapClient';
import { killProcessTree } from '../runners/processTree';

const DEFAULT_LAUNCH_TIMEOUT_MS = 45_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;
const DEFAULT_MAX_VALUE_LENGTH = 4_096;
const DEFAULT_MAX_VARIABLES = 100;
const KILL_ESCALATION_DELAY_MS = 1_500;
const OUTPUT_QUIET_MS = 10;
const OUTPUT_SETTLE_LIMIT_MS = 250;

interface DapBreakpoint {
  readonly verified?: boolean;
  readonly line?: number;
}

interface DapStackFrame {
  readonly id: number;
  readonly name: string;
  readonly line: number;
  readonly source?: { readonly path?: string };
}

interface DapScope {
  readonly name: string;
  readonly variablesReference: number;
  readonly expensive?: boolean;
  readonly presentationHint?: string;
}

interface DapVariable {
  readonly name: string;
  readonly value: string;
}

export interface NativeDapOutput {
  readonly output: string;
  readonly outputTruncated: boolean;
}

export function stoppedResponse(sessionId: string, { output, outputTruncated }: NativeDapOutput) {
  return {
    kind: 'stopped' as const,
    sessionId,
    ...(output ? { output } : {}),
    ...(outputTruncated ? { outputTruncated: true } : {}),
  };
}

export type NativeDapTransition =
  | { readonly kind: 'stopped'; readonly threadId: number; readonly reason: string }
  | { readonly kind: 'finished' };

export interface NativeDapSessionOptions {
  readonly runtimeName: string;
  readonly adapterID: string;
  readonly scriptPath: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly launchArguments: Readonly<Record<string, unknown>>;
  /** Function name to break on when debugging starts with no line breakpoints (e.g. `main.main`). */
  readonly entryFunctionBreakpoint?: string;
  readonly startAdapter: (signal: AbortSignal) => Promise<{
    readonly child: ChildProcessWithoutNullStreams;
    readonly client: DapClient;
  }>;
  readonly closeRequest?:
    | { readonly command: 'terminate'; readonly arguments: Readonly<Record<string, unknown>> }
    | { readonly command: 'disconnect'; readonly arguments: Readonly<Record<string, unknown>> };
  readonly singleThreadCommands?: boolean;
  /** Set when the program inherits the adapter's stdout and stderr, as with Delve. */
  readonly captureAdapterOutput?: boolean;
  readonly launchTimeoutMs?: number;
  /** Limits the adapter's replies only; the program may run for as long as it needs. */
  readonly commandTimeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly maxValueLength?: number;
  readonly maxVariables?: number;
}

function sameSource(left: string | undefined, right: string): boolean {
  return typeof left === 'string' && path.normalize(left) === path.normalize(right);
}

/** Shared bounded DAP lifecycle for the desktop Go and Rust adapters. */
export class NativeDapSession {
  private child: ChildProcessWithoutNullStreams | null = null;
  private client: DapClient | null = null;
  private transitionQueue: NativeDapTransition[] = [];
  private transitionWaiter:
    | {
        resolve: (value: NativeDapTransition) => void;
        reject: (error: Error) => void;
      }
    | null = null;
  private connectionError: Error | null = null;
  private currentThreadId: number | null = null;
  private adapterChunks = 0;
  private syncedWhileRunning = false;
  private output: string[] = [];
  private outputBytes = 0;
  private outputTruncated = false;
  private finished = false;
  private programEnded = false;
  private started = false;
  private stopped = false;
  private readonly startupController = new AbortController();
  private stoppingChild: ChildProcessWithoutNullStreams | null = null;
  private killTimer: NodeJS.Timeout | null = null;

  constructor(private readonly options: NativeDapSessionOptions) {}

  async start(breakpoints: readonly number[]): Promise<NativeDapTransition> {
    this.assertNotStopped();
    if (this.started) throw new Error(`${this.options.runtimeName} debug session already started`);
    this.started = true;
    try {
      const { child, client } = await this.options.startAdapter(this.startupController.signal);
      if (this.stopped) {
        // A provider may complete despite cancellation; never initialize it.
        client.close();
        killProcessTree(child, 'SIGKILL');
        this.assertNotStopped();
      }
      this.child = child;
      this.client = client;
      client.onEvent(message => this.onEvent(message));
      client.onClose(error => this.onConnectionLost(error));
      if (this.options.captureAdapterOutput) {
        for (const stream of [child.stdout, child.stderr]) {
          stream.on('data', (chunk: Buffer | string) => {
            if (this.stopped) return;
            this.adapterChunks += 1;
            this.appendOutput(chunk.toString());
          });
        }
      }
      child.once('exit', () => {
        if (this.killTimer) {
          // Adapter exit does not prove its debuggee tree has exited.
          killProcessTree(child, 'SIGKILL');
          clearTimeout(this.killTimer);
          this.killTimer = null;
        }
        if (this.stoppingChild === child) this.stoppingChild = null;
        if (!this.finished) this.pushTransition({ kind: 'finished' });
      });

      await client.request('initialize', {
        clientID: 'lingua',
        clientName: 'Lingua',
        adapterID: this.options.adapterID,
        linesStartAt1: true,
        columnsStartAt1: true,
        pathFormat: 'path',
        supportsVariableType: true,
        supportsVariablePaging: true,
      });

      this.assertNotStopped();
      const launchTimeoutMs = this.options.launchTimeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS;
      const initialized = client.waitForEvent('initialized', undefined, launchTimeoutMs);
      const useStopOnEntry = breakpoints.length === 0 && !this.options.entryFunctionBreakpoint;
      const launchArguments = useStopOnEntry
        ? { ...this.options.launchArguments, stopOnEntry: true }
        : this.options.launchArguments;
      const launchOutcome = client
        .request('launch', launchArguments, launchTimeoutMs)
        .then(
          () => ({ ok: true as const }),
          error => ({ ok: false as const, error: error as Error })
        );

      // Some adapters reject launch before emitting initialized (notably LLDB
      // when macOS denies debugserver). Surface that diagnostic immediately
      // instead of replacing it with an initialized-event timeout.
      await Promise.race([
        initialized,
        launchOutcome.then(outcome => {
          if (!outcome.ok) throw outcome.error;
          return new Promise<never>(() => undefined);
        }),
      ]);
      await initialized;
      this.assertNotStopped();
      if (breakpoints.length > 0) {
        const verified = await this.setBreakpoints(breakpoints);
        this.assertNotStopped();
        if (verified.length === 0) {
          throw new Error(`${this.options.runtimeName} did not verify any requested breakpoint`);
        }
      } else if (this.options.entryFunctionBreakpoint) {
        await client.request(
          'setFunctionBreakpoints',
          { breakpoints: [{ name: this.options.entryFunctionBreakpoint }] },
          this.commandTimeoutMs
        );
        this.assertNotStopped();
      }
      await client.request('configurationDone', {}, this.commandTimeoutMs);
      this.assertNotStopped();
      const launch = await launchOutcome;
      if (!launch.ok) throw launch.error;
      this.assertNotStopped();
      return await this.waitForTransition();
    } catch (error) {
      const wasStopped = this.stopped;
      this.terminate(true);
      if (wasStopped) this.assertNotStopped();
      throw error;
    }
  }

  /** True once the program has ended by itself, even if its last output is still being read. */
  get hasFinished(): boolean {
    return this.programEnded;
  }

  private assertNotStopped(): void {
    if (this.stopped) throw new Error(`${this.options.runtimeName} debugger stopped`);
  }

  async setBreakpoints(lines: readonly number[]): Promise<number[]> {
    if (this.transitionWaiter) this.syncedWhileRunning = true;
    const body = await this.requireClient().request<{ breakpoints?: DapBreakpoint[] }>(
      'setBreakpoints',
      {
        source: { name: path.basename(this.options.scriptPath), path: this.options.scriptPath },
        breakpoints: lines.map(line => ({ line })),
        sourceModified: false,
      }
    );
    return (body.breakpoints ?? [])
      .filter(breakpoint => breakpoint.verified === true && Number.isInteger(breakpoint.line))
      .map(breakpoint => breakpoint.line!);
  }

  async command(command: NativeDebuggerStepCommand): Promise<NativeDapTransition> {
    const client = this.requireClient();
    const threadId = this.currentThreadId;
    if (threadId === null) throw new Error(`${this.options.runtimeName} debugger is not paused`);
    this.currentThreadId = null;
    const dapCommand =
      command === 'continue'
        ? 'continue'
        : command === 'step-over'
          ? 'next'
          : command === 'step-into'
            ? 'stepIn'
            : 'stepOut';
    await client.request(
      dapCommand,
      this.stepArguments(threadId),
      this.commandTimeoutMs
    );
    return this.waitForTransition();
  }

  async inspect(
    tabId: string,
    watches: readonly string[],
    reason: NativeDebuggerPauseFrame['reason']
  ): Promise<NativeDebuggerPauseFrame> {
    const client = this.requireClient();
    const threadId = this.currentThreadId;
    if (threadId === null) throw new Error(`${this.options.runtimeName} debugger is not paused`);
    const stackBody = await client.request<{ stackFrames?: DapStackFrame[] }>('stackTrace', {
      threadId,
      startFrame: 0,
      levels: 50,
    });
    const allFrames = stackBody.stackFrames ?? [];
    const sourceFrames = allFrames.filter(frame =>
      sameSource(frame.source?.path, this.options.scriptPath)
    );
    // Fall back to external/stdlib frames so Step Into stdlib stays inspectable
    // and lets the user Step Out instead of aborting the debug session.
    const visibleFrames = sourceFrames.length > 0 ? sourceFrames : allFrames.slice(0, 10);
    const active = visibleFrames[0];
    if (!active) {
      throw new Error(`${this.options.runtimeName} did not return a stack frame`);
    }

    const scopesBody = await client.request<{ scopes?: DapScope[] }>('scopes', {
      frameId: active.id,
    });
    const locals: Record<string, string> = {};
    let remaining = this.options.maxVariables ?? DEFAULT_MAX_VARIABLES;
    const maxValueLength = this.options.maxValueLength ?? DEFAULT_MAX_VALUE_LENGTH;
    for (const scope of scopesBody.scopes ?? []) {
      if (scope.expensive || remaining <= 0) continue;
      if (!['locals', 'arguments'].includes((scope.presentationHint ?? scope.name).toLowerCase())) {
        continue;
      }
      const variablesBody = await client.request<{ variables?: DapVariable[] }>('variables', {
        variablesReference: scope.variablesReference,
        start: 0,
        count: remaining,
      });
      for (const variable of variablesBody.variables ?? []) {
        if (!variable.name || Object.hasOwn(locals, variable.name)) continue;
        locals[variable.name] = String(variable.value).slice(0, maxValueLength);
        remaining -= 1;
        if (remaining <= 0) break;
      }
    }

    const watchResults: Record<string, { value?: string; error?: string }> = {};
    for (const expression of watches) {
      try {
        const evaluated = await client.request<{ result?: string }>('evaluate', {
          expression,
          frameId: active.id,
          context: 'watch',
        });
        watchResults[expression] = {
          value: String(evaluated.result ?? '').slice(0, maxValueLength),
        };
      } catch (error) {
        watchResults[expression] = {
          error: (error instanceof Error ? error.message : 'Evaluation failed').slice(
            0,
            maxValueLength
          ),
        };
      }
    }

    return {
      tabId,
      // Keep editor highlight off when paused inside external/stdlib code.
      line: sourceFrames.length > 0 ? active.line : 0,
      reason,
      locals,
      callStack: visibleFrames.map(frame => ({
        functionName: frame.name || '<anonymous>',
        line: frame.line,
      })),
      watchResults,
    };
  }

  drainOutput(): NativeDapOutput {
    this.trimOutput();
    const result = {
      output: this.output.join('').trim(),
      outputTruncated: this.outputTruncated,
    };
    this.output = [];
    this.outputBytes = 0;
    this.outputTruncated = false;
    return result;
  }

  terminate(force = false): void {
    this.stopped = true;
    this.startupController.abort();
    if (force && this.stoppingChild) {
      killProcessTree(this.stoppingChild, 'SIGKILL');
      if (this.killTimer) clearTimeout(this.killTimer);
      this.killTimer = null;
    }
    if (this.finished && !this.child && !this.client) return;
    this.finished = true;
    const client = this.client;
    this.client = null;
    if (client) {
      const closeRequest = this.options.closeRequest ?? {
        command: 'disconnect' as const,
        arguments: { terminateDebuggee: true },
      };
      if (!force) {
        void client
          .request(closeRequest.command, { ...closeRequest.arguments }, 1_000)
          .catch(() => undefined);
      }
      client.close();
    }
    const child = this.child;
    this.child = null;
    if (child) {
      this.stoppingChild = child;
      killProcessTree(child, force ? 'SIGKILL' : 'SIGTERM');
      if (!force && this.killTimer === null) {
        this.killTimer = setTimeout(() => killProcessTree(child, 'SIGKILL'), KILL_ESCALATION_DELAY_MS);
        this.killTimer.unref?.();
      }
    }
    if (this.transitionWaiter) {
      this.transitionWaiter.reject(new Error(`${this.options.runtimeName} debugger stopped`));
      this.transitionWaiter = null;
    }
    this.transitionQueue = [];
  }

  private stepArguments(threadId: number): Record<string, unknown> {
    return { threadId, ...(this.options.singleThreadCommands ? { singleThread: true } : {}) };
  }

  private get commandTimeoutMs(): number {
    return this.options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  }

  private onEvent(message: DapMessage): void {
    if (this.stopped) return;
    const body = message.body as Record<string, unknown> | undefined;
    if (message.event === 'output' && typeof body?.output === 'string') {
      this.appendOutput(body.output);
      return;
    }
    if (message.event === 'stopped' && typeof body?.threadId === 'number') {
      const pausedForSync = this.syncedWhileRunning && body.reason === 'pause';
      this.syncedWhileRunning = false;
      if (pausedForSync) {
        // Delve halts a running program to set breakpoints and leaves it halted.
        this.requireClient()
          .request('continue', this.stepArguments(body.threadId), this.commandTimeoutMs)
          .catch(error => this.onConnectionLost(error as Error));
        return;
      }
      this.currentThreadId = body.threadId;
      this.pushTransition({
        kind: 'stopped',
        threadId: body.threadId,
        reason: typeof body.reason === 'string' ? body.reason : 'breakpoint',
      });
      return;
    }
    if (message.event === 'terminated' || message.event === 'exited') {
      this.currentThreadId = null;
      if (!this.finished) {
        this.finished = true;
        this.pushTransition({ kind: 'finished' });
      }
    }
  }

  private appendOutput(chunk: string): void {
    this.output.push(chunk);
    this.outputBytes += Buffer.byteLength(chunk, 'utf8');
    // Trimming at twice the limit keeps a program that never stops printing cheap to follow.
    if (this.outputBytes > this.maxOutputBytes * 2) this.trimOutput();
  }

  private trimOutput(): void {
    if (this.outputBytes <= this.maxOutputBytes) return;
    const tail = Buffer.from(this.output.join(''), 'utf8').subarray(-this.maxOutputBytes);
    this.output = [tail.toString('utf8')];
    this.outputBytes = tail.length;
    this.outputTruncated = true;
  }

  private get maxOutputBytes(): number {
    return this.options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  }

  private async waitForTransition(): Promise<NativeDapTransition> {
    const transition = await this.nextTransition();
    if (this.options.captureAdapterOutput) await this.settleAdapterOutput();
    this.assertNotStopped();
    return transition;
  }

  private nextTransition(): Promise<NativeDapTransition> {
    const queued = this.transitionQueue.shift();
    if (queued) return Promise.resolve(queued);
    if (this.transitionWaiter) {
      return Promise.reject(new Error(`${this.options.runtimeName} debugger command already pending`));
    }
    if (this.connectionError) return Promise.reject(this.connectionError);
    return new Promise((resolve, reject) => {
      this.transitionWaiter = { resolve, reject };
    });
  }

  /**
   * Program output and pause events travel separately, so a pause can overtake the last lines.
   * Bounded, because a background process can keep writing or hold the stream open.
   */
  private async settleAdapterOutput(): Promise<void> {
    const deadline = performance.now() + OUTPUT_SETTLE_LIMIT_MS;
    let seen: number;
    do {
      seen = this.adapterChunks;
      await delay(OUTPUT_QUIET_MS);
      // A busy main process can fire the timer before it reads the stream.
      await nextLoop();
    } while (this.adapterChunks !== seen && performance.now() < deadline);
  }

  private onConnectionLost(error: Error): void {
    if (this.stopped || this.finished) return;
    this.connectionError = error;
    this.transitionWaiter?.reject(error);
    this.transitionWaiter = null;
  }

  private pushTransition(transition: NativeDapTransition): void {
    if (transition.kind === 'finished') this.programEnded = true;
    const waiter = this.transitionWaiter;
    if (!waiter) {
      this.transitionQueue.push(transition);
      return;
    }
    this.transitionWaiter = null;
    waiter.resolve(transition);
  }

  private requireClient(): DapClient {
    if (!this.client || this.finished) {
      throw new Error(`${this.options.runtimeName} debug session is not running`);
    }
    return this.client;
  }
}
