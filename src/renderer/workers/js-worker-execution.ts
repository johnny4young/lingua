import { createJsWorkerTimeline, watchJsWorkerConsoleForTimeline } from './js-worker-timeline';
import { createJsWorkerLive } from './js-worker-live';
import { LIVE_RUN_PROTOCOL_VERSION } from '../../shared/liveRun';
import type { DebuggerExpressionFailure, DebuggerWatchResult } from '../../shared/debuggerExpressionErrors';
import type { ScopeVariable } from '../../shared/scopeSnapshot';
import { finalizeScopeSnapshot } from '../../shared/scopeSnapshot';
import {
  applyJsWorkerExecutePayload,
  createJsWorkerDebuggerSession,
  sanitizeJsWorkerWatches,
  type JsWorkerDebuggerFrame,
  type JsWorkerDebuggerSession,
} from './js-worker-debugger';
import { jsWorkerPauseFrames, noteJsWorkerDebugLine, parseJsWorkerUnassigned, reachJsWorkerDebugLines, readJsWorkerLocals } from './js-worker-debugger-frames';
import { createJsWorkerDebugHelpers, holdJsWorkerPause, jsWorkerDebugFrame, jsWorkerStepPauses } from './js-worker-debugger-stack';
import {
  evaluateDebuggerExpression,
  renderDebuggerLogpoint,
  snapshotDebuggerScope,
  type DebuggerScopeSnapshot,
} from './debuggerExpression';
import type { JsWorkerInboundMessage } from './js-worker-protocol';
import {
  JS_WORKER_FALLBACK_RESULT_TRUNCATION_MARKER,
  captureJsScope,
  captureLexicalScope,
  installJsWorkerConsoleProxy,
  restoreJsWorkerConsole,
  safeJsWorkerStructuredResult,
  serializeJsWorkerValues,
  truncateJsWorkerValue,
} from './js-worker-serialization';
import { buildLinguaWorkerBridge, flushLinguaProgress } from './js-worker-runtime';
import { createJsWorkerSourceMapper } from './js-worker-source';
import { createJsWorkerStdinReader, JsWorkerStdinRequest } from './js-worker-stdin';
import { createNetworkAsker, installNetworkGuard, type NetworkGuard } from './networkGuard';
import { MAX_MAGIC_COMMENT_ENTRIES } from '../../shared/runnerLimits';

const noop = (): void => {};
const passThrough = (_id: number, value: unknown): unknown => value;

function evaluateWatchExpressions(
  watches: readonly string[],
  scope: DebuggerScopeSnapshot,
  marker: string
): Record<string, DebuggerWatchResult> {
  const results: Record<string, DebuggerWatchResult> = {};
  for (const expression of watches) {
    const result = evaluateDebuggerExpression(expression, scope);
    results[expression] = result.ok
      ? { value: serializeJsWorkerValues([result.value], marker)[0] ?? 'undefined' }
      : { error: result.error, errorCode: result.errorCode, errorDetail: result.errorDetail };
  }
  return results;
}

export function createJsWorkerMessageHandler(ctx: Worker) {
  let activeSession: JsWorkerDebuggerSession | null = null;
  let networkRunId = '';
  const networkAsker = createNetworkAsker(message => ctx.postMessage(message), () => networkRunId);
  let networkGuard: NetworkGuard | null = null;

  return async (event: MessageEvent<unknown>): Promise<void> => {
    // One deliberate boundary assertion; `MessageEvent.data` is
    // untyped by the DOM. Every branch below narrows by `msg.type` with no
    // further casts, and the exhaustiveness guard after the last branch
    // makes an unhandled variant a compile error.
    const msg = event.data as JsWorkerInboundMessage;

    // Answers to a network question arrive while the run awaits its fetch.
    if (msg.type === 'network-decision') {
      networkAsker.receive(msg);
      return;
    }

    // Debugger control messages from main. These
    // arrive WHILE a run is ongoing (the worker is paused awaiting a
    // resume), so we route them ahead of the `execute` branch.
    if (msg.type === 'resume' || msg.type === 'step') {
      const session = activeSession;
      if (!session || !session.resumeResolver) return;
      if (msg.type === 'step') {
        session.stepMode = msg.mode ?? 'over';
      } else {
        session.stepMode = 'none';
      }
      ctx.postMessage({ type: 'resumed', runId: session.runId });
      session.pausedScope = null;
      const resolver = session.resumeResolver;
      session.resumeResolver = null;
      resolver();
      return;
    }

    if (msg.type === 'set-breakpoints') {
      const session = activeSession;
      if (!session) return;
      session.breakpoints.clear();
      const bps = msg.breakpoints;
      if (Array.isArray(bps)) {
        for (const bp of bps) {
          if (typeof bp.line === 'number' && bp.line > 0) {
            session.breakpoints.set(bp.line, {
              mode:
                bp.mode === 'conditional' || bp.mode === 'logpoint' ? bp.mode : 'pause',
              condition: bp.condition ?? '',
              logMessage: bp.logMessage ?? '',
            });
          }
        }
      }
      return;
    }

    if (msg.type === 'set-watches') {
      const session = activeSession;
      if (!session) return;
      session.watches = sanitizeJsWorkerWatches(msg.watches);
      if (session.pausedScope) {
        ctx.postMessage({
          type: 'watch-results',
          runId: session.runId,
          watchResults: evaluateWatchExpressions(
            session.watches,
            session.pausedScope,
            session.resultMarker
          ),
        });
      }
      return;
    }

    if (msg.type === 'execute') {
      const exec = msg;
      const { runId, code, resultTruncationMarker } = exec;
      const marker =
        typeof resultTruncationMarker === 'string' && resultTruncationMarker.length > 0
          ? resultTruncationMarker
          : JS_WORKER_FALLBACK_RESULT_TRUNCATION_MARKER;
      const startTime = performance.now();

      const source = await createJsWorkerSourceMapper(exec.sourceMaps, exec.sourceLineCount);
      const live = exec.live
        ? createJsWorkerLive(snapshot => ctx.postMessage({ type: 'live-line', runId, v: LIVE_RUN_PROTOCOL_VERSION, live: snapshot }), exec.live.loops)
        : null;
      installJsWorkerConsoleProxy(runId, marker, source.callingLine, exec.sourceMappingEnabled !== false, source.errorFrames, live?.passOrdinal);
      const timeline =
        exec.record === true
          ? createJsWorkerTimeline(undefined, progress => ctx.postMessage({ type: 'timeline-steps', runId, ...progress }))
          : null;
      if (timeline) watchJsWorkerConsoleForTimeline(timeline);
      // A timeline that cannot be posted is dropped, so `done` still follows.
      const flushTimeline = () => {
        if (!timeline) return;
        try {
          ctx.postMessage({ type: 'timeline', runId, timeline: timeline.snapshot() });
        } catch {
          // Nothing to recover; the run result does not depend on it.
        }
      };

      const session = createJsWorkerDebuggerSession(runId);
      applyJsWorkerExecutePayload(session, exec);
      session.resultMarker = marker;
      activeSession = session;
      let lexicalScopeVariables: ScopeVariable[] | null = null;

      if (exec.network && exec.network.policy !== 'allow') {
        networkRunId = runId;
        networkGuard ??= installNetworkGuard(self as unknown as typeof globalThis, {
          ask: networkAsker.ask,
          report: (host, verdict) => ctx.postMessage({ type: 'network-event', runId, host, verdict }),
        });
        networkGuard.begin(exec.network);
      }

      // Line-by-line stdin readers; the previous bindings are restored after the run.
      const stdinReader = createJsWorkerStdinReader(exec.stdin);
      let lingua: ReturnType<typeof buildLinguaWorkerBridge> | undefined;
      const prevPrompt = (self as unknown as { prompt?: unknown }).prompt;
      const prevReadline = (self as unknown as { readline?: unknown }).readline;
      const askStdin = exec.askStdin === true;
      if ((exec.stdin && exec.stdin.length > 0) || askStdin) {
        const consumer = (message?: unknown) => {
          const line = stdinReader.consume();
          if (line === null && askStdin) throw new JsWorkerStdinRequest(message, source.callingLine());
          return line;
        };
        (self as unknown as { prompt: (message?: string) => string | null }).prompt = consumer;
        (self as unknown as { readline: () => string | null }).readline = () => consumer();
      }

      // per-statement wall-clock ticks. The runner's
      // transform prefixes each top-level statement with
      // `__mc_tick(<line>)`; each tick closes the PREVIOUS statement's
      // interval and opens its own, so the elapsed time between two
      // ticks is attributed to the earlier statement. `flushLineTimings`
      // closes the final open interval and posts ONE batched message —
      // called on success AND on the error path so the statements that
      // did complete keep their measurements.
      const lineTimings: Array<{ line: number; durationMs: number }> = [];
      let tickLine: number | null = null;
      let tickStart = 0;
      const __mc_tick = (line: number) => {
        const now = performance.now();
        if (tickLine !== null) {
          lineTimings.push({ line: tickLine, durationMs: now - tickStart });
        }
        tickLine = line > 0 ? line : null;
        tickStart = now;
      };
      const flushLineTimings = () => {
        __mc_tick(0);
        if (lineTimings.length > 0) {
          ctx.postMessage({ type: 'line-timing', runId, entries: lineTimings });
          lineTimings.length = 0;
        }
      };

      type SerializedMagicComment = {
        value: string;
        pass: number | undefined;
        isError: boolean;
        error?: ReturnType<typeof source.parseError>;
      };
      const serializeMagicComment = (value: unknown, pass: number | undefined): SerializedMagicComment => {
        let serialized: string;
        try {
          serialized = serializeJsWorkerValues([value], marker)[0]!;
        } catch {
          serialized = truncateJsWorkerValue(String(value), marker);
        }
        return value instanceof Error
          ? { value: serialized, pass, isError: true, error: source.parseError(value) }
          : { value: serialized, pass, isError: false };
      };
      const postMagicComment = (line: number, entry: SerializedMagicComment) => {
        ctx.postMessage({
          type: 'magic-comment',
          runId,
          line,
          value: entry.value,
          ...(entry.pass !== undefined ? { pass: entry.pass } : {}),
          ...(entry.isError ? { isError: true, error: entry.error } : {}),
        });
      };
      let magicCommentCount = 0;
      const overflowMagicByLine = new Map<number, SerializedMagicComment>();
      const flushOverflowMagic = () => {
        if (overflowMagicByLine.size === 0) return;
        const pending = [...overflowMagicByLine.entries()];
        overflowMagicByLine.clear();
        for (const [line, entry] of pending) {
          postMagicComment(line, entry);
        }
      };

      try {
        const executionPromise = (async () => {
          const __mc = (line: number, value: unknown) => {
            const pass = live ? live.passOrdinal() : undefined;
            const entry = serializeMagicComment(value, pass);
            if (magicCommentCount < MAX_MAGIC_COMMENT_ENTRIES) {
              magicCommentCount += 1;
              postMagicComment(line, entry);
            } else {
              // Snapshot value eagerly and coalesce per line to avoid postMessage flooding and live-object drift.
              overflowMagicByLine.set(line, entry);
            }
            return value;
          };

          // Yield helper. Called before each instrumented statement. Fast path
          // when debug is off OR no breakpoint matches AND no step mode is armed.
          const __lingua_dbg_yield = async (
            line: number,
            getLocals: () => Record<string, unknown>,
            endLine = line,
            unassigned?: string, token?: unknown
          ): Promise<unknown> => {
            if (!session.enabled) return token;
            const frame = jsWorkerDebugFrame(session, token);
            noteJsWorkerDebugLine(session, line, frame);
            const pause = session.breakpoints.has(line) || jsWorkerStepPauses(session, frame) ? holdJsWorkerPause(session, () => pauseAt(line, getLocals, unassigned, frame)) : null;
            // The frame suspends at this yield, so control goes back to its caller until __lingua_dbg_at.
            session.active = frame.parent ?? session.root;
            if (pause) await pause;
            // Recorded after any pause, so a statement first reached by this pause still reads as not run.
            reachJsWorkerDebugLines(session, line, endLine);
            return token;
          };

          const pauseAt = async (
            line: number,
            getLocals: () => Record<string, unknown>,
            pendingBindings: string | undefined, frame: JsWorkerDebuggerFrame
          ): Promise<void> => {
            // Decided once any earlier pause resumed, since a Continue there disarms its step.
            const breakpoint = session.breakpoints.get(line);
            const shouldPauseForStep = jsWorkerStepPauses(session, frame);
            if (!breakpoint && !shouldPauseForStep) return;
            const localsRaw = readJsWorkerLocals(getLocals);
            const scope = snapshotDebuggerScope(localsRaw);

            let shouldPauseForBreakpoint = breakpoint?.mode === 'pause';
            let conditionError: DebuggerExpressionFailure | undefined;
            if (breakpoint?.mode === 'conditional') {
              const condition = evaluateDebuggerExpression(breakpoint.condition ?? '', scope);
              if (condition.ok) {
                shouldPauseForBreakpoint = Boolean(condition.value);
              } else {
                // Fail safe: an invalid predicate must never silently skip a
                // breakpoint. Pause and explain the configuration error.
                shouldPauseForBreakpoint = true;
                conditionError = { error: condition.error, errorCode: condition.errorCode, errorDetail: condition.errorDetail };
              }
            }
            if (breakpoint?.mode === 'logpoint') {
              const logpoint = renderDebuggerLogpoint(breakpoint.logMessage ?? '', scope);
              ctx.postMessage({
                type: 'console',
                runId,
                method: logpoint.ok ? 'log' : 'warn',
                args: [logpoint.ok ? logpoint.output : `Logpoint error: ${logpoint.error}`],
                line,
              });
            }

            if (!shouldPauseForBreakpoint && !shouldPauseForStep) return;

            const localsSerialized: Record<string, string> = {};
            for (const [name, value] of Object.entries(localsRaw)) {
              localsSerialized[name] = serializeJsWorkerValues([value], marker)[0]!;
            }

            const watchResults = evaluateWatchExpressions(session.watches, scope, marker);

            const reason: 'user-breakpoint' | 'step' = shouldPauseForBreakpoint
              ? 'user-breakpoint'
              : 'step';

            ctx.postMessage({
              type: 'paused',
              runId,
              line,
              reason,
              locals: localsSerialized,
              unassigned: parseJsWorkerUnassigned(pendingBindings),
              ...jsWorkerPauseFrames(session, frame),
              watchResults,
              conditionError,
            });

            session.pausedScope = scope;
            // A step from here lands relative to the paused frame, whatever runs while it waits.
            session.stepFrame = frame;
            await new Promise<void>(resolve => {
              session.resumeResolver = resolve;
            });
          };

          const debug = createJsWorkerDebugHelpers(session);

          const __lingua_capture_scope = (getters: Record<string, () => unknown>): void => {
            lexicalScopeVariables = captureLexicalScope(getters, exec.scopeDepth, marker);
          };

          // rich-media helpers exposed to user code as
          // the `lingua` parameter. Closure-bound (not on globalThis) so
          // there's no global pollution and the binding goes out of scope
          // when the AsyncFunction returns. Each helper validates the
          // payload via the shared whitelist. Rejects include a
          // `richMediaRejected` flag; the JS / TS / Python runners
          // forward that flag to `runtime.rich_media_payload_rejected`.
          lingua = buildLinguaWorkerBridge(ctx, runId, {
            ...(exec.sourceMappingEnabled !== false ? { callingLine: source.callingLine } : {}),
            truncate: text => truncateJsWorkerValue(text, marker),
          });

          const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
          const fn = new AsyncFunction(
            '__mc',
            '__mc_tick',
            '__lingua_dbg_yield',
            '__lingua_dbg_frame',
            '__lingua_dbg_pop',
            '__lingua_dbg_reach',
            '__lingua_dbg_at',
            '__lingua_capture_scope',
            '__lingua_rec',
            '__lingua_rec_enter',
            '__lingua_rec_exit',
            '__lingua_live',
            '__lingua_loop',
            '__lingua_t',
            '__lingua_pass',
            '__lingua_of',
            'lingua',
            source.body(code)
          );
          return await fn(
            __mc,
            __mc_tick,
            __lingua_dbg_yield,
            debug.frame,
            debug.pop,
            debug.reach,
            debug.at,
            __lingua_capture_scope,
            timeline?.rec ?? noop,
            timeline?.enter ?? noop,
            timeline?.exit ?? noop,
            live?.line ?? noop,
            live?.loop ?? noop,
            live?.state,
            live?.pass ?? noop,
            live?.of ?? passThrough,
            lingua
          );
        })();

        const result = await executionPromise;
        // Close the last statement's interval BEFORE scope capture /
        // result serialization so their cost never pollutes it.
        flushLineTimings();
        flushOverflowMagic();
        flushTimeline();
        if (lingua) flushLinguaProgress(lingua);

        if (result !== undefined) {
          const resultMessage: {
            type: 'result';
            runId: string;
            value: unknown;
            structured?: unknown;
          } = {
            type: 'result',
            runId,
            value: serializeJsWorkerValues([result], marker)[0],
          };
          // The notebook's `{ stdout, stderr, sessionDelta }` round-trips losslessly when asked.
          // `safeStructuredResult` cascades per leaf, so a function beside data drops alone.
          if (exec.captureStructuredResult === true) {
            const snapshot = safeJsWorkerStructuredResult(result);
            if (snapshot !== undefined) resultMessage.structured = snapshot;
          }
          ctx.postMessage(resultMessage);
        }

        // Capture the post-execute scope BEFORE the
        // stdin-consumed / done replies so the runner can stitch the
        // snapshot onto the `ExecutionResult` it builds at `done`.
        // The capture is gated on `exec.captureScope` to keep the hot
        // path cheap when the inspector toggle is off; the runner
        // decides whether to ask. Reads `globalThis` keys, subtracts
        // the boot-time set + the known internal helpers, and walks
        // each remaining binding via the shared serializer.
        if (exec.captureScope === true) {
          try {
            const snapshot =
              lexicalScopeVariables !== null
                ? finalizeScopeSnapshot(exec.scopeLanguage ?? 'javascript', lexicalScopeVariables)
                : captureJsScope(exec.scopeLanguage ?? 'javascript', exec.scopeDepth, marker);
            ctx.postMessage({ type: 'scope-snapshot', runId, snapshot });
          } catch (captureErr) {
            // Capture failures must not break the run. Emit an empty
            // snapshot so the runner still threads the field through
            // to the result store and the panel can render the empty
            // state instead of stale data.
            ctx.postMessage({
              type: 'scope-snapshot',
              runId,
              snapshot: finalizeScopeSnapshot(exec.scopeLanguage ?? 'javascript', []),
              error: captureErr instanceof Error ? captureErr.message : String(captureErr),
            });
          }
        }

        const executionTime = performance.now() - startTime;
        // Emit consumption summary BEFORE the
        // `done` reply so the runner can stitch it onto the
        // `ExecutionResult` the panel renders.
        if (stdinReader.getTotal() > 0) {
          ctx.postMessage({
            type: 'stdin-consumed',
            runId,
            count: stdinReader.getCount(),
            total: stdinReader.getTotal(),
          });
        }
        ctx.postMessage({ type: 'done', runId, executionTime });
      } catch (err) {
        const executionTime = performance.now() - startTime;
        // Flush what we have: completed statements keep their exact
        // measurements and the failing statement reports the time it ran
        // before throwing — often the most interesting number of the run.
        flushLineTimings();
        flushOverflowMagic();
        timeline?.noteError();
        flushTimeline();
        if (lingua) flushLinguaProgress(lingua);
        if (err instanceof JsWorkerStdinRequest) {
          ctx.postMessage({ type: 'stdin-request', runId, message: err.message, ...(err.line ? { line: err.line } : {}) });
        } else {
          ctx.postMessage({ type: 'error', runId, error: source.parseError(err, code) });
        }

        if (stdinReader.getTotal() > 0) {
          ctx.postMessage({
            type: 'stdin-consumed',
            runId,
            count: stdinReader.getCount(),
            total: stdinReader.getTotal(),
          });
        }
        ctx.postMessage({ type: 'done', runId, executionTime });
      } finally {
        // The guard stays on: this worker is single-shot, and work the code
        // scheduled for later still runs until the shell terminates it.
        networkAsker.cancelAll();
        live?.stop();
        restoreJsWorkerConsole();
        // Restore prompt / readline for a harness that reuses the context; a binding
        // that was absent is deleted, so `'prompt' in self` stays false.
        const selfWithIO = self as unknown as {
          prompt?: unknown;
          readline?: unknown;
        };
        if (prevPrompt === undefined) {
          delete selfWithIO.prompt;
        } else {
          selfWithIO.prompt = prevPrompt;
        }
        if (prevReadline === undefined) {
          delete selfWithIO.readline;
        } else {
          selfWithIO.readline = prevReadline;
        }
        activeSession = null;
      }
      return;
    }

    // Exhaustiveness lock: adding a new JsWorkerInboundMessage
    // variant without a branch above turns this assignment into a compile
    // error (the narrowed remainder must be `never`).
    const unhandled: never = msg;
    void unhandled;
  };
}
