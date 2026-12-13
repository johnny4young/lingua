import { beginPythonNetwork, endPythonNetwork } from './python-worker-network';
import {
  PYTHON_EXECUTION_BOUNDARY_SOURCE,
  buildPythonBoundedExecutionSource,
} from './python-worker-boundary';
import { syncUserEnvInPyodide } from './python-worker-env';
import { createStdinLineReader } from './python-worker-stdin';
import { parsePythonStdinRequest, PYTHON_TAKE_STDIN_REQUEST_SOURCE } from './python-worker-stdin-request';
import { finalizeScopeSnapshot } from '../../shared/scopeSnapshot';
import { parsePythonTraceback } from '../../shared/errorStack';
import type { RichOutputPayload } from '../../shared/richOutput';
import type { PythonWorkerExecutionMessage, PythonWorkerPort } from './python-worker-protocol';
import type { PythonRuntimeAdapter } from './python-worker-runtime';
import { createRichOutputBudget } from '../../shared/richOutputBudget';
import {
  PYTHON_WORKER_FALLBACK_RESULT_TRUNCATION_MARKER,
  buildPythonRichMediaBridge,
  capturePythonScope,
  parsePythonWorkerError,
  postPythonBufferedOutput,
  createPythonPrintPoster,
  primePythonBootGlobalsIfNeeded,
  truncatePythonWorkerValue,
  type PythonPrintEntry,
} from './python-worker-serialization';
import {
  buildPythonExecutionBootstrapSource,
  PYTHON_STREAM_STATE_SOURCE,
} from './python-worker-sources';
import {
  buildPythonAutoLogExecutionSource,
  PYTHON_AUTO_LOG_HELPERS_SOURCE,
} from './python-worker-auto-log-source';
import { buildPythonCellExecutionSource, PYTHON_CELL_SOURCE } from './python-worker-cell-source';
import { PYTHON_CELL_ANSWER_SOURCE } from './python-worker-cell-answer-source';
import { startPythonLive } from './python-worker-live-source';
import { startPythonTrace } from './python-worker-trace-source';
import { livePassField, magicPassesField } from '../../shared/liveRun';

export function createPythonExecutionHandler(ctx: PythonWorkerPort, runtime: PythonRuntimeAdapter) {
  let appliedUserEnvKeys: string[] = [];
  const scopeNamespaces = new Map<string, { destroy?: () => void }>();

  return async (msg: PythonWorkerExecutionMessage): Promise<void> => {
    if (msg.type === 'reset-scope') {
      // Restart kernel / tab close: drop a notebook's persistent scope
      // dict so the next run starts clean. Idempotent for an unknown scopeId.
      const { scopeId } = msg;
      if (typeof scopeId === 'string' && scopeId.length > 0) {
        const ns = scopeNamespaces.get(scopeId);
        if (ns && typeof ns.destroy === 'function') {
          try {
            ns.destroy();
          } catch {
            /* proxy already finalized */
          }
        }
        scopeNamespaces.delete(scopeId);
      }
      return;
    }

    if (msg.type === 'init') {
      try {
        ctx.postMessage({ type: 'loading', stage: 'Loading Python runtime...' });
        await runtime.loadPyodide();
        ctx.postMessage({ type: 'ready' });
      } catch (err) {
        ctx.postMessage({
          type: 'error',
          error: {
            message: `Failed to load Pyodide: ${err instanceof Error ? err.message : String(err)}`,
          },
        });
      }
      return;
    }

    if (msg.type === 'execute') {
      const {
        runId,
        code,
        userEnv,
        resultTruncationMarker,
        stdin,
        captureScope,
        scopeDepth,
        scopeId,
        network,
      } = msg;
      const marker =
        typeof resultTruncationMarker === 'string' && resultTruncationMarker.length > 0
          ? resultTruncationMarker
          : PYTHON_WORKER_FALLBACK_RESULT_TRUNCATION_MARKER;
      const startTime = performance.now();
      runtime.setActiveRunId(runId);

      // line-by-line stdin reader (see
      // python-worker-stdin.ts for the EOF / empty-buffer contract).
      const stdinReader = createStdinLineReader(stdin);
      const stdinTotal = stdinReader.total;

      try {
        const py = await runtime.loadPyodide();
        // After loading, so Pyodide's own boot never meets the policy.
        beginPythonNetwork(runId, network);

        // Install the stdin handler for EVERY run, not
        // only when the panel has lines. With an empty buffer the reader
        // returns `null` on the first read, so a bare `input()` raises a
        // clean `EOFError` — the documented panel behavior. Falling back
        // to Pyodide's STOCK handler instead would try `prompt()`, which
        // does not exist in a Worker: Pyodide logs a raw
        // `ReferenceError: prompt is not defined` to the renderer console
        // on every read and surfaces an OSError instead of EOFError
        // (caught live in the 2026-06-10 desktop validation).
        if (typeof py.setStdin === 'function') {
          py.setStdin({
            stdin: () => stdinReader.read(),
            isatty: false,
          });
        }

        // Bridge user-space env into
        // Pyodide's os.environ so user code can call os.getenv(...) just
        // like the Go and Rust subprocess paths. Because this worker is
        // persistent, we must also remove keys that disappeared between
        // runs; otherwise stale values would linger in os.environ after
        // the user clears or renames a var.
        appliedUserEnvKeys = await syncUserEnvInPyodide(py, userEnv, appliedUserEnvKeys);

        // Install the JS-backed rich-media
        // callbacks BEFORE the Python preamble runs so the `__lingua`
        // namespace can reference them. The bridge is captured per-run
        // (`runId`-bound) so a stale reply from a killed run cannot
        // tag the next run's output. Pyodide's `globals.set` is
        // re-entrant; the previous run's binding is overwritten in place
        // without leaking.
        const richOutputBudget = createRichOutputBudget();
        const richMediaBridge = buildPythonRichMediaBridge(runId, richOutputBudget);
        py.globals.set('__lingua_emit_chart', richMediaBridge.chart);
        py.globals.set('__lingua_emit_image', richMediaBridge.image);
        py.globals.set('__lingua_emit_html', richMediaBridge.html);
        // The preamble hands over print batches while the run goes.
        const postPrintEntries = createPythonPrintPoster(runId, richOutputBudget);
        let printBatchesPosted = false;
        py.globals.set('__lingua_flush_print_entries', (batch: string) => {
          printBatchesPosted = true;
          postPrintEntries(JSON.parse(batch) as PythonPrintEntry[]);
        });

        const bootstrapSource = msg.autoLog
          ? `${buildPythonExecutionBootstrapSource(msg)}\n${PYTHON_AUTO_LOG_HELPERS_SOURCE}\n${PYTHON_CELL_ANSWER_SOURCE}\n${PYTHON_CELL_SOURCE}`
          : buildPythonExecutionBootstrapSource(msg);
        await py.runPythonAsync(`${bootstrapSource}\n${PYTHON_EXECUTION_BOUNDARY_SOURCE}`, {
          filename: '<lingua-bootstrap>',
        });

        if (captureScope === true) {
          await primePythonBootGlobalsIfNeeded(py);
        }

        // Deadline enforcement is parent-owned. We just run.
        let result: unknown;
        let errorText: string | null = null;
        // The live signal is best effort: a run never fails because it could not start.
        // Record run owns the line view, so it never runs beside the live signal.
        const stopTrace = msg.record === true && !scopeId ? await startPythonTrace(py, ctx, runId, code).catch(() => null) : null;
        const stopLive = msg.live === true && !scopeId && !stopTrace ? await startPythonLive(py, ctx, runId).catch(() => null) : null;

        try {
          const live = stopLive !== null;
          const executionSource = buildPythonBoundedExecutionSource(
            !msg.autoLog
              ? code
              : msg.autoLogMode === 'cell'
                ? buildPythonCellExecutionSource(code)
                : buildPythonAutoLogExecutionSource(code, msg.autoLogMode, live),
            live && !msg.autoLog,
            msg.autoLog === true
          );
          if (typeof scopeId === 'string' && scopeId.length > 0) {
            // Run user code against the notebook's persistent scope
            // dict. Seed it with the framework helpers (refreshed each run),
            // then execute with `globals: ns` so assignments land in — and
            // reads resolve from — the per-notebook namespace.
            let ns = scopeNamespaces.get(scopeId);
            if (ns === undefined && typeof py.runPython === 'function') {
              ns = py.runPython('dict()') as { destroy?: () => void };
              scopeNamespaces.set(scopeId, ns);
            }
            const seed = py.globals.get?.('__lingua_seed_scope') as
              | ((namespace: unknown) => void)
              | undefined;
            if (seed && ns !== undefined) {
              try {
                seed(ns);
              } finally {
                (seed as unknown as { destroy?: () => void }).destroy?.();
              }
            }
            // Only pass `globals` when a real dict proxy exists. If `runPython`
            // was unavailable (an odd build / a mock), `ns` is undefined —
            // passing `{ globals: undefined }` would either throw or silently
            // fall back to the module globals; run the legacy unscoped path
            // explicitly instead so the call never sees an undefined globals.
            result =
              ns !== undefined
                ? await py.runPythonAsync(executionSource, {
                    globals: ns, filename: '<lingua-execution>',
                  })
                : await py.runPythonAsync(executionSource, { filename: '<lingua-execution>' });
          } else {
            result = await py.runPythonAsync(executionSource, { filename: '<lingua-execution>' });
          }
        } catch (err) {
          errorText =
            (err instanceof Error ? err.message : String(err)) || String(err) || 'Python execution failed';
        } finally {
          stopLive?.();
          stopTrace?.(errorText !== null);
        }

        const streamState = await py.runPythonAsync(PYTHON_STREAM_STATE_SOURCE);

        const streams =
          typeof streamState === 'string'
            ? (JSON.parse(streamState) as {
                stdout: string;
                stderr: string;
                magic?: Array<{
                  line: number;
                  value: string;
                  kind?: 'arrow' | 'watch' | 'autoLog';
                  is_error?: boolean;
                  payload?: RichOutputPayload;
                  pass?: number | null;
                  passes?: number;
                  size?: number;
                }>;
                print_entries?: PythonPrintEntry[];
              })
            : { stdout: '', stderr: '' };

        // When the Python preamble produced typed
        // print entries (the common case once the override is in place),
        // post those instead of splitting the buffered stdout. The
        // buffered text path remains the fallback when no entry was
        // produced (e.g. the user opted out via Settings).
        const printEntries = Array.isArray(streams.print_entries) ? streams.print_entries : [];
        if (printEntries.length > 0) {
          postPrintEntries(printEntries);
        } else if (!printBatchesPosted) {
          postPythonBufferedOutput(runId, 'log', streams.stdout);
          postPythonBufferedOutput(runId, 'error', streams.stderr);
        }

        // Send magic comment results
        if (streams.magic) {
          for (const entry of streams.magic) {
            // `#=> table` adds a forced-table payload beside `value`, which
            // stays the text fallback for renderers that skip the payload.
            const magicMessage: {
              type: 'magic-comment';
              runId: string;
              line: number;
              value: string;
              kind?: 'arrow' | 'watch' | 'autoLog';
              isError?: boolean;
              payload?: RichOutputPayload;
              pass?: number;
              passes?: number;
              size?: number;
            } = {
              type: 'magic-comment',
              runId,
              line: entry.line,
              value: truncatePythonWorkerValue(entry.value, marker),
            };
            if (entry.kind) magicMessage.kind = entry.kind;
            if (entry.is_error === true) magicMessage.isError = true;
            if (entry.payload) magicMessage.payload = entry.payload;
            if (entry.size !== undefined) magicMessage.size = entry.size;
            Object.assign(magicMessage, livePassField(entry.pass), magicPassesField(entry.passes));
            ctx.postMessage(magicMessage);
          }
        }

        // Send result if non-None
        if (result !== undefined && result !== null) {
          const resultStr =
            typeof result === 'object' && result && 'toString' in result
              ? (result as { toString(): string }).toString()
              : String(result);
          if (resultStr !== 'None') {
            ctx.postMessage({
              type: 'result',
              runId,
              value: truncatePythonWorkerValue(resultStr, marker),
            });
          }
        }

        const stdinRequest =
          errorText !== null && msg.askStdin === true ? parsePythonStdinRequest(await py.runPythonAsync(PYTHON_TAKE_STDIN_REQUEST_SOURCE)) : null;
        if (stdinRequest) {
          ctx.postMessage({ type: 'stdin-request', runId, ...stdinRequest });
        } else if (errorText !== null) {
          const parsed = parsePythonWorkerError(errorText);
          // A notebook cell's error answers on its own line, even when a function another cell defined raised it.
          const cellLine = py.globals.get?.('__lingua_error_line');
          const tracebackText = errorText;
          // Structured stack frames for the
          // renderer's clickable-stack surface. Best-effort parse;
          // unparseable lines stay as text-only frames so they render
          // as non-clickable spans.
          const frames = parsePythonTraceback(tracebackText);
          ctx.postMessage({
            type: 'error',
            runId,
            error: {
              message: parsed.message,
              line: typeof cellLine === 'number' ? cellLine : parsed.line,
              stack: tracebackText,
              ...(frames.length > 0 ? { frames } : {}),
            },
          });
        }

        // Capture the post-execute globals BEFORE
        // the stdin-consumed / done replies. Runs only when the runner
        // asked (`captureScope === true`); the runner asks when the
        // inspector toggle is on for the active tab OR when the user
        // wants the toggle to light up after the next run. The first
        // capture primes `pythonBootGlobals` so subsequent runs can
        // subtract the boot-time set.
        if (captureScope === true && errorText === null) {
          try {
            const snapshot = await capturePythonScope(py, scopeDepth);
            ctx.postMessage({ type: 'scope-snapshot', runId, snapshot });
          } catch (captureErr) {
            ctx.postMessage({
              type: 'scope-snapshot',
              runId,
              snapshot: finalizeScopeSnapshot('python', []),
              error: captureErr instanceof Error ? captureErr.message : String(captureErr),
            });
          }
        }

        // Emit consumption summary BEFORE
        // `done` so the runner can stitch it onto `ExecutionResult`.
        if (stdinTotal > 0) {
          ctx.postMessage({
            type: 'stdin-consumed',
            runId,
            count: stdinReader.consumedCount(),
            total: stdinTotal,
          });
        }

        ctx.postMessage({
          type: 'done',
          runId,
          executionTime: performance.now() - startTime,
        });
      } catch (err) {
        const errorText =
          (err instanceof Error ? err.message : String(err)) || String(err) || 'Python execution failed';
        const parsed = parsePythonWorkerError(errorText);
        // Implementation parity. The inner-streams
        // error path (above) already parses Pyodide's stderr traceback;
        // this outer-catch fires when Pyodide itself throws BEFORE the
        // user code's traceback reaches stderr (SyntaxError on compile,
        // import-time failures, etc.). Pyodide formats the Python
        // traceback into `err.message`, so the same parser produces the
        // same structured frames here. Omitting `frames` would have
        // produced a silently text-only error for these paths.
        const frames = parsePythonTraceback(errorText);

        ctx.postMessage({
          type: 'error',
          runId,
          error: {
            message: parsed.message,
            line: parsed.line,
            stack: errorText,
            ...(frames.length > 0 ? { frames } : {}),
          },
        });

        if (stdinTotal > 0) {
          ctx.postMessage({
            type: 'stdin-consumed',
            runId,
            count: stdinReader.consumedCount(),
            total: stdinTotal,
          });
        }

        ctx.postMessage({
          type: 'done',
          runId,
          executionTime: performance.now() - startTime,
        });
      } finally {
        endPythonNetwork();
        runtime.setActiveRunId(null);
        // Restore Pyodide's stock stdin handler so
        // the next run starts on a clean baseline (the worker is
        // persistent unlike js-worker.ts). Reset unconditionally: the
        // line reader above is now installed on every run.
        runtime.resetStdin();
      }
      return;
    }

    const unhandled: never = msg;
    void unhandled;
  };
}
