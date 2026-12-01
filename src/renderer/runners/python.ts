import { executionKind } from '../utils/executionOutcome';
import i18next from 'i18next';
import { useBootstrapProgressStore } from '../stores/bootstrapProgressStore';
import type {
  LanguageRunner,
  ExecutionContext,
  ExecutionResult,
  ConsoleOutput,
  ExecutionError,
  MagicCommentResult,
  WorkerResponse,
} from '../types/execution';
import {
  transformPythonMagicComments,
  detectPythonMagicComments,
} from '../utils/magicComments';
import { buildMagicLineMaps } from './magicLineMap';
import { injectPythonLoopProtectionWithLineMap } from '../utils/loopProtection';
import { livePassField, magicPassesField, mapLiveRunLines, sanitizeLiveRun } from '../../shared/liveRun';
import { mapTimelineLines, sanitizeTimeline, sanitizeTimelineSteps, type ExecutionTimeline } from '../../shared/timeline';
import { useSettingsStore } from '../stores/settingsStore';
import { trackEvent } from '../utils/telemetry';
import {
  forceTablePayload,
  payloadForRichMediaMagicDirective,
  tryParseJsonForPayload,
  type RichOutputPayload,
} from '../../shared/richOutput';
import { richKindBucket } from '../components/Console/richConsoleFormat';
import {
  resolveTimeoutMs,
  type RuntimeTimeoutPreset,
} from '../../shared/runtimeTimeoutPresets';
import { resolveUserEnvForRunner } from './env';
import {
  cancelNetworkQuestions,
  createNetworkMessageRouter,
  networkRunPolicyFor,
  networkTabKey,
} from './networkPolicyBridge';
import { BLOCK_ALL_NETWORK } from '../../shared/networkPolicy';
import {
  appendCappedOutput, createConsoleCapState, replaceProgressOutput, sanitizeProgressOutput,
  runnerStoppedResult,
  runnerTimeoutResult,
  type TranslateFn,
} from './limits';
import { sanitizeStdinRequest } from '../utils/stdinRequest';

// The literal run-time DEFAULT_TIMEOUT is gone;
// the runner resolves the deadline from the per-language Settings
// preset (`long` by default for Python = 120 s) on every call. The
// PYODIDE_LOAD_TIMEOUT below is independent — it bounds the
// one-off bootstrap of the Pyodide runtime, not the per-run
// execution window.
const PYODIDE_LOAD_TIMEOUT = 90_000;
const PYODIDE_LOAD_CANCELLED = '__LINGUA_PYODIDE_LOAD_CANCELLED__';
/** Evict idle Pyodide workers after 10 minutes to release WASM linear memory. */
const DEFAULT_PYODIDE_IDLE_EVICT_MS = 10 * 60 * 1000;

const t: TranslateFn = (key, options) =>
  i18next.t(key, options ?? {}) as string;

function workerLoadErrorMessage(event: Event, fallback = 'Python worker failed to load'): string {
  const maybeMessage = (event as { message?: unknown }).message;
  return typeof maybeMessage === 'string' && maybeMessage.length > 0
    ? maybeMessage
    : fallback;
}

const NO_BOOT_PROGRESS = { report: () => {}, clear: () => {} };

export class PythonRunner implements LanguageRunner {
  id = 'python';
  name = 'Python (Pyodide)';
  language = 'python' as const;
  extensions = ['.py'];

  private worker: Worker | null = null;
  private ready = false;
  private pyodideLoaded = false;
  private loadingPromise: Promise<void> | null = null;
  private loadingCancel: (() => void) | null = null;
  /**
   * Opaque token of the currently-running execute() call.
   * Parent message handler drops worker replies whose `runId` does
   * not match. The Pyodide worker is persistent across runs, so the
   * runId guard is the only way to disambiguate buffered output
   * from a previous run that was killed by the parent timer.
   */
  private currentRunId: string | null = null;
  /** See JavaScriptRunner.cancelInFlight. */
  private cancelInFlight: (() => void) | null = null;
  /**
   * Sequence number of the newest execute() call. A call still waiting for
   * the Pyodide boot has no runId or cancelInFlight yet, so the stop guard at
   * the top of execute() cannot see it. Without this check a newer call made
   * during the boot would post a second run once the boot resolved: the
   * persistent worker interleaves concurrent runs over its shared capture
   * buffers, so the newer run would publish without its rows, and the older
   * run's kill timer would later terminate the worker under the next run.
   */
  private latestExecuteSeq = 0;
  private idleEvictTimer: ReturnType<typeof setTimeout> | null = null;
  private activeScopes = new Set<string>();
  /** Installer calls talking to the worker; eviction mid-call would drop their reply. */
  private workerHolds = 0;
  /** micropip packages live only in this worker, so evicting it would lose them. */
  private packageWorker: Worker | null = null;

  /** Isolated runs (Edit with AI previews) get no user env vars and leave the shared boot progress alone. */
  constructor(
    private readonly isolated = false,
    private readonly idleEvictMs = DEFAULT_PYODIDE_IDLE_EVICT_MS
  ) {}

  private clearIdleEviction(): void {
    if (this.idleEvictTimer !== null) {
      clearTimeout(this.idleEvictTimer);
      this.idleEvictTimer = null;
    }
  }

  private isWorkerPinned(): boolean {
    return (
      this.activeScopes.size > 0 ||
      this.workerHolds > 0 ||
      (this.packageWorker !== null && this.packageWorker === this.worker)
    );
  }

  private scheduleIdleEviction(): void {
    this.clearIdleEviction();
    if (this.idleEvictMs <= 0 || !this.worker || this.isWorkerPinned()) return;
    this.idleEvictTimer = setTimeout(() => {
      this.idleEvictTimer = null;
      if (
        this.currentRunId !== null ||
        !this.pyodideLoaded ||
        !this.worker ||
        this.isWorkerPinned()
      ) {
        return;
      }
      this.worker.terminate();
      this.worker = null;
      this.pyodideLoaded = false;
      this.loadingPromise = null;
    }, this.idleEvictMs);
  }

  private get bootProgress(): Pick<ReturnType<typeof useBootstrapProgressStore.getState>, 'report' | 'clear'> {
    return this.isolated ? NO_BOOT_PROGRESS : useBootstrapProgressStore.getState();
  }

  async init(): Promise<void> {
    this.ready = true;
    // Pyodide is loaded lazily on first execution
  }

  isReady(): boolean {
    return this.ready;
  }

  /**
   * Whether the Pyodide worker finished its init handshake. `isReady()` only
   * says the runner object exists; this flag flips when the worker posts
   * `ready`, i.e. the WASM runtime is actually usable. The e2e hooks read it
   * so tests can stage their waits: boot first (on the app's own
   * PYODIDE_LOAD_TIMEOUT budget), result rows second (on a normal assertion
   * budget) — instead of one long wait that undercuts the boot budget.
   */
  isPyodideBooted(): boolean {
    return this.pyodideLoaded;
  }

  /**
   * Runs `task` against the shared Pyodide worker, booting it if needed.
   * `pythonWebInstaller` goes through this so installs land in the same
   * runtime user code runs in. Idle eviction is held off until the task
   * settles, then re-armed.
   */
  async usePyodideWorker<T>(task: (worker: Worker) => Promise<T>): Promise<T> {
    this.clearIdleEviction();
    this.workerHolds += 1;
    try {
      return await task(await this.ensurePyodide());
    } finally {
      this.workerHolds -= 1;
      if (this.currentRunId === null) this.scheduleIdleEviction();
    }
  }

  /**
   * Marks `worker` as holding micropip-installed packages. Re-installing
   * after a re-boot would need the network and could pick other versions,
   * so that worker is simply never evicted for idleness.
   */
  keepWorkerForInstalledPackages(worker: Worker): void {
    if (this.worker !== worker) return;
    this.packageWorker = worker;
    this.clearIdleEviction();
  }

  /** Ensure Pyodide is loaded in the worker */
  private async ensurePyodide(): Promise<Worker> {
    if (this.worker && this.pyodideLoaded) {
      return this.worker;
    }

    // Create a persistent worker for Python (Pyodide takes time to load)
    if (!this.worker) {
      this.worker = new Worker(
        new URL('../workers/python-worker.ts', import.meta.url),
        { type: 'module' }
      );
    }
    const worker = this.worker;

    let loadingPromise = this.loadingPromise;
    if (!loadingPromise) {
      loadingPromise = new Promise<void>((resolve, reject) => {
        let timeoutId: ReturnType<typeof globalThis.setTimeout> | null =
          globalThis.setTimeout(() => {
            cleanup();
            this.bootProgress.clear('python');
            worker.terminate();
            if (this.worker === worker) {
              this.worker = null;
            }
            this.pyodideLoaded = false;
            this.loadingPromise = null;
            reject(new Error(`Timed out loading Pyodide after ${PYODIDE_LOAD_TIMEOUT / 1000}s`));
          }, PYODIDE_LOAD_TIMEOUT);

        const cleanup = () => {
          worker.removeEventListener('message', handler);
          worker.removeEventListener('error', errorHandler);
          if (timeoutId !== null) {
            globalThis.clearTimeout(timeoutId);
            timeoutId = null;
          }
          if (this.loadingCancel === cancelLoading) {
            this.loadingCancel = null;
          }
        };

        const cancelLoading = () => {
          cleanup();
          this.bootProgress.clear('python');
          worker.terminate();
          if (this.worker === worker) {
            this.worker = null;
          }
          this.pyodideLoaded = false;
          this.loadingPromise = null;
          reject(new Error(PYODIDE_LOAD_CANCELLED));
        };

        const handler = (event: MessageEvent) => {
          const msg = event.data;
          if (msg.type === 'bootstrap-progress') {
            // The Pyodide download streams progress DURING the
            // init handshake (no run in flight yet, so no runId guard
            // here); the action pill reads this store live.
            this.bootProgress.report({
              language: 'python',
              loadedBytes: msg.loadedBytes,
              totalBytes: msg.totalBytes,
            });
          } else if (msg.type === 'ready') {
            this.bootProgress.clear('python');
            this.pyodideLoaded = true;
            cleanup();
            resolve();
          } else if (msg.type === 'error') {
            cleanup();
            this.bootProgress.clear('python');
            worker.terminate();
            if (this.worker === worker) {
              this.worker = null;
            }
            this.pyodideLoaded = false;
            this.loadingPromise = null;
            reject(new Error(msg.error?.message ?? 'Failed to load Pyodide'));
          }
        };

        const errorHandler = (event: Event) => {
          cleanup();
          this.bootProgress.clear('python');
          worker.terminate();
          if (this.worker === worker) {
            this.worker = null;
          }
          this.pyodideLoaded = false;
          this.loadingPromise = null;
          reject(new Error(workerLoadErrorMessage(event)));
        };

        this.loadingCancel = cancelLoading;
        worker.addEventListener('message', handler);
        worker.addEventListener('error', errorHandler);
      });
      this.loadingPromise = loadingPromise;
      worker.postMessage({ type: 'init' });
    }

    await loadingPromise;
    if (!this.worker) {
      throw new Error('Python worker failed to load');
    }
    return this.worker;
  }

  async execute(code: string, context?: ExecutionContext): Promise<ExecutionResult> {
    this.clearIdleEviction();
    // Resolve the per-run deadline from the
    // language preset unless the caller passed an explicit override.
    // The Pyodide bootstrap deadline is independent (see
    // PYODIDE_LOAD_TIMEOUT above) — only the post-bootstrap run is
    // bounded by this value.
    const settingsSnapshot = useSettingsStore.getState();
    const callerOverrode = typeof context?.timeout === 'number';
    const presetForLanguage: RuntimeTimeoutPreset | undefined =
      settingsSnapshot.runtimeTimeoutPresetByLanguage?.['python'];
    const timeout = callerOverrode
      ? (context!.timeout as number)
      : resolveTimeoutMs('python', presetForLanguage);
    const timeoutPreset: RuntimeTimeoutPreset | 'override' = callerOverrode
      ? 'override'
      : presetForLanguage ?? 'long';
    const stdout: ConsoleOutput[] = [];
    const stderr: ConsoleOutput[] = [];
    const magicResults: MagicCommentResult[] = [];
    let result: unknown;
    let error: ExecutionError | undefined;
    // Pyodide worker's stdin consumption
    // summary; mirror of the JS runner shape.
    let stdinConsumed: { count: number; total: number } | undefined;
    let stdinRequest: ExecutionResult['stdinRequest'];
    // Scope snapshot relay (same shape as JS/TS).
    let scopeSnapshot: ExecutionResult['scopeSnapshot'] = null;
    let timeline: ExecutionTimeline | undefined;
    // Notebook cells keep their own kernel view; a recording is for editor runs.
    const record = context?.record === true && !context.scopeId;
    // Independent caps per stream — see JavaScriptRunner.
    const caps = createConsoleCapState();

    if (this.currentRunId !== null || this.cancelInFlight !== null) {
      this.stop();
    }
    const executeSeq = ++this.latestExecuteSeq;

    let worker: Worker;
    try {
      worker = await this.ensurePyodide();
    } catch (err) {
      if (err instanceof Error && err.message === PYODIDE_LOAD_CANCELLED) {
        return runnerStoppedResult(t, { stdout, stderr });
      }
      return {
        stdout: [],
        stderr: [],
        result: undefined,
        executionTime: 0,
        error: {
          message: `Failed to load Python runtime: ${err instanceof Error ? err.message : String(err)}`,
        },
        // Bootstrap failures count as `'error'`.
        kind: 'error',
      };
    }

    // A newer execute() arrived while this one waited for the boot. Only the
    // newest call may reach the worker, so this one settles as stopped, the
    // outcome the stop guard above gives a run already in flight, and the
    // shared boot stays in place for the newer call.
    if (executeSeq !== this.latestExecuteSeq) {
      return runnerStoppedResult(t, { stdout, stderr });
    }

    // Tracked only once this run owns the worker: the stop guard above clears every scope.
    if (context?.scopeId) {
      this.activeScopes.add(context.scopeId);
    }

    // Loop protection is baseline.
    const { maxLoopIterations } = useSettingsStore.getState();
    const loopProtected = injectPythonLoopProtectionWithLineMap(
      code,
      maxLoopIterations,
    );
    const processedCode = loopProtected.code;
    const sourceLineFor = (line: number | undefined) =>
      typeof line === 'number'
        ? (loopProtected.sourceLineMap[line] ?? line)
        : undefined;

    // Transform magic comments before execution
    const magicEntries = detectPythonMagicComments(processedCode);
    const hasMagic = magicEntries.length > 0;
    const transformedCode = hasMagic ? transformPythonMagicComments(processedCode) : processedCode;
    // Explicit Python arrows and watches populate these side-tables;
    // AST auto-log rows carry their worker-owned kind on the message
    // itself, which is why Python never merges auto-log lines here.
    const { kindByLine: magicKindByLine, directiveByLine: magicDirectiveByLine } =
      buildMagicLineMaps(magicEntries);

    const runId = crypto.randomUUID();
    this.currentRunId = runId;
    const networkKey = networkTabKey(context ?? {});
    const network = context?.blockNetwork ? BLOCK_ALL_NETWORK : networkRunPolicyFor(networkKey);

    return new Promise<ExecutionResult>((resolve) => {
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      let resolved = false;

      const clearDeadline = () => {
        if (timeoutHandle !== null) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
      };

      const finish = (value: ExecutionResult) => {
        if (resolved) return;
        resolved = true;
        clearDeadline();
        if (network) cancelNetworkQuestions(networkKey);
        worker.removeEventListener('message', handler);
        worker.removeEventListener('error', crashHandler);
        if (this.currentRunId === runId) {
          this.currentRunId = null;
        }
        if (this.cancelInFlight === cancelInFlight) {
          this.cancelInFlight = null;
        }
        this.scheduleIdleEviction();
        resolve(value);
      };

      const cancelInFlight = () => {
        finish(runnerStoppedResult(t, { stdout, stderr }));
      };
      this.cancelInFlight = cancelInFlight;

      // A crashed worker never posts done; without this the run would wait
      // for the kill timer and report a timeout.
      const crashHandler = (event: Event) => {
        if (this.currentRunId !== runId) return;
        this.bootProgress.clear('python');
        worker.terminate();
        if (this.packageWorker === worker) this.packageWorker = null;
        if (this.worker === worker) {
          this.worker = null;
          this.pyodideLoaded = false;
          this.loadingPromise = null;
        }
        finish({
          stdout,
          stderr,
          result: undefined,
          executionTime: 0,
          error: { message: workerLoadErrorMessage(event, 'Python worker error') },
          kind: 'error',
          timeoutPreset,
          timeoutMs: timeout,
        });
      };

      const routeNetworkMessage = createNetworkMessageRouter({
        tabKey: networkKey,
        network,
        runtime: 'pyodide',
        post: message => {
          if (this.currentRunId === runId) worker.postMessage(message);
        },
        pauseDeadline: clearDeadline,
        resumeDeadline: () => {
          if (!resolved) armDeadline();
        },
      });

      const handler = (event: MessageEvent<WorkerResponse>) => {
        const msg = event.data;
        // RunId guard. Drop buffered output from a previous,
        // killed run; the persistent Pyodide worker can otherwise
        // leak stale stdout / stderr into the next call.
        if (!('runId' in msg) || msg.runId !== runId) return;
        if (this.currentRunId !== runId) return;
        if (routeNetworkMessage(msg)) return;

        switch (msg.type) {
          case 'bootstrap-progress':
            // Live runtime download progress; the
            // initialization window in executeTabManually composes it
            // into the loading message.
            this.bootProgress.report({
              language: 'python',
              loadedBytes: msg.loadedBytes,
              totalBytes: msg.totalBytes,
            });
            break;
          case 'console': {
            // Forward the additive payload from the
            // Pyodide worker. Absent on text-only fallback paths
            // (sys.stdout.write bypasses the print override, or rich-console
            // disabled mode), so the renderer's text path stays the
            // canonical fallback.
            const originalLine = sourceLineFor(msg.line);
            const output: ConsoleOutput = sanitizeProgressOutput(
              msg.payload
                ? { type: msg.method, args: msg.args, line: originalLine, payload: msg.payload }
                : { type: msg.method, args: msg.args, line: originalLine },
              runId
            );
            if (msg.captureOrder !== undefined) output.captureOrder = msg.captureOrder;
            Object.assign(output, livePassField(msg.pass));
            // Adoption signal per produced
            // payload kind. Intentionally fires once per payload
            // ELEMENT, not once per console entry: a multi-arg
            // `print(a, b, c)` ships three aligned payloads
            // and emits three events. This gives the dashboard the
            // per-kind distribution directly without needing a JOIN
            // against the renderer-side `runtime.console_rich_rendered`
            // (which uses a WeakSet de-dup and counts entries, not
            // payloads). Dashboards correlating both events should
            // expect an N:1 skew for multi-arg prints by design.
            if (msg.payload) {
              for (const payload of msg.payload) {
                void trackEvent('runtime.python_console_payload_emitted', {
                  kind: richKindBucket(payload),
                });
                // security-relevant
                // adoption signal: count `__lingua.chart/image/html`
                // acceptances separately from the generic Python
                // payload stream so the security dashboard can split
                // user-emitted rich media from automatic table /
                // object payloads emitted by the print override.
                if (
                  payload.kind === 'chart' ||
                  payload.kind === 'image' ||
                  payload.kind === 'html'
                ) {
                  void trackEvent('runtime.python_rich_media_used', {
                    kind: payload.kind,
                  });
                }
              }
            }
            // runner-side forwarding of
            // the Python worker's rich-media rejection flag. Closes
            // the runner-side telemetry hook that was deferred since
            // the JS bridge (see `buildLinguaWorkerBridge` in js-worker.ts
            // and `buildPythonRichMediaBridge` in python-worker.ts).
            if (msg.richMediaRejected) {
              const { kind, reason } = msg.richMediaRejected;
              void trackEvent('runtime.rich_media_payload_rejected', {
                kind,
                reason,
              });
            }
            const updated = replaceProgressOutput(stdout, output);
            const live = updated ?? appendCappedOutput({ stdout, stderr }, caps, output, msg.method === 'error', t);
            if (live) context?.onConsole?.(live);
            break;
          }
          case 'magic-comment': {
            // `#=> table` directive: the
            // worker either ships a forced-table payload alongside the
            // text value (preferred), or we recover one client-side by
            // round-tripping the `value` string through
            // `tryParseJsonForPayload` + `forceTablePayload`. Mirrors
            // the JS / TS runner pattern.
            //
            // Widened to `chart` / `image` /
            // `html` via the shared `payloadForRichMediaMagicDirective`
            // helper. JS / TS / Python now share the same client-side
            // recovery path so cross-language rich-media payloads
            // produce identical shapes.
            const directive = magicDirectiveByLine[msg.line];
            let payload: RichOutputPayload | undefined;
            if (msg.payload) {
              payload = msg.payload;
            } else if (directive === 'table') {
              const parsed = tryParseJsonForPayload(msg.value);
              if (parsed.ok) payload = forceTablePayload(parsed.value);
            } else if (
              directive === 'chart' ||
              directive === 'image' ||
              directive === 'html'
            ) {
              payload = payloadForRichMediaMagicDirective(directive, msg.value);
            }
            const entry: MagicCommentResult = {
              line: sourceLineFor(msg.line) ?? msg.line,
              value: msg.value,
              kind: msg.kind ?? magicKindByLine[msg.line] ?? 'arrow',
              ...livePassField(msg.pass),
              ...magicPassesField(msg.passes),
              ...(msg.isError === true ? { isError: true } : {}),
              // User code reaches the worker, so the size is checked on this side.
              ...(Number.isSafeInteger(msg.size) && (msg.size ?? -1) >= 0 ? { size: msg.size } : {}),
            };
            if (payload) entry.payload = payload;
            magicResults.push(entry);
            break;
          }
          case 'stdin-consumed': {
            const summary = msg as unknown as { count: unknown; total: unknown };
            const count =
              typeof summary.count === 'number' && Number.isInteger(summary.count)
                ? Math.max(0, summary.count)
                : 0;
            const total =
              typeof summary.total === 'number' && Number.isInteger(summary.total)
                ? Math.max(0, summary.total)
                : 0;
            stdinConsumed = { count, total };
            break;
          }
          case 'stdin-request': {
            const request = sanitizeStdinRequest(msg);
            const line = sourceLineFor(request.line);
            stdinRequest = line === undefined ? { message: request.message } : { message: request.message, line };
            break;
          }
          case 'scope-snapshot': {
            // Relay scope capture; same defensive
            // coercion as the JS/TS runners.
            const incoming = msg as unknown as {
              snapshot?: { language?: unknown; variables?: unknown };
            };
            if (
              incoming.snapshot &&
              typeof (incoming.snapshot as { language?: unknown }).language === 'string' &&
              Array.isArray((incoming.snapshot as { variables?: unknown }).variables)
            ) {
              scopeSnapshot = incoming.snapshot as ExecutionResult['scopeSnapshot'];
            }
            break;
          }
          case 'timeline-steps': {
            const progress = sanitizeTimelineSteps(msg);
            if (progress) context?.onTimeline?.({ ...progress, steps: mapTimelineLines({ steps: progress.steps, truncated: false }, sourceLineFor).steps });
            break;
          }
          case 'timeline': {
            const recorded = sanitizeTimeline(msg.timeline);
            if (recorded) timeline = mapTimelineLines(recorded, sourceLineFor);
            break;
          }
          case 'live-line': {
            const live = sanitizeLiveRun(msg.live);
            const mapped = live && mapLiveRunLines(live, sourceLineFor);
            if (mapped) context?.onLive?.(mapped);
            break;
          }
          case 'result':
            result = msg.value;
            break;
          case 'error':
            error = msg.error;
            break;
          case 'done':
            // Boot finished (or was already warm); drop the
            // progress line so the pill returns to its normal label.
            this.bootProgress.clear('python');
            finish({
              stdout,
              stderr,
              result,
              executionTime: msg.executionTime,
              error,
              magicResults: magicResults.length > 0 ? magicResults : undefined,
              stdinConsumed,
              ...(stdinRequest ? { stdinRequest } : {}),
              kind: executionKind({ error, magicResults }),
              timeoutPreset,
              timeoutMs: timeout,
              scopeSnapshot,
              ...(timeline ? { timeline } : {}),
            });
            break;
        }
      };

      worker.addEventListener('message', handler);
      worker.addEventListener('error', crashHandler);

      // Re-armed with the full budget after a network question, like a debugger resume.
      const armDeadline = () => {
        clearDeadline();
        timeoutHandle = setTimeout(() => {
          worker.terminate();
          if (this.packageWorker === worker) this.packageWorker = null;
          if (this.worker === worker) {
            this.worker = null;
            this.pyodideLoaded = false;
            this.loadingPromise = null;
          }
          finish(runnerTimeoutResult(timeout, t, { stdout, stderr }, timeoutPreset));
        }, timeout);
      };

      // parent-owned kill timer. Pyodide can't yield a
      // CPU-bound `while True: pass` from inside the worker, so the
      // only deterministic recovery is to terminate the worker and
      // recreate it on the next execute(). We clear `pyodideLoaded`
      // and `loadingPromise` so `ensurePyodide()` rebuilds from
      // scratch instead of returning a dead handle.
      armDeadline();

      // Pipe the resolved user env
      // into the Pyodide worker so user code's `os.environ` reflects
      // the global / project / tab tiers. Empty record keeps the
      // worker's fast path untouched.
      const userEnv = this.isolated ? {} : resolveUserEnvForRunner();
      worker.postMessage({
        type: 'execute',
        runId,
        code: transformedCode,
        timeout,
        resultTruncationMarker: t('runner.truncated.result'),
        userEnv,
        // pre-set stdin buffer forwarded into Pyodide
        // via `pyodide.setStdin`. Empty / undefined installs the same
        // line reader with zero lines so bare `input()` raises a clean
        // EOFError (the worker never falls back to Pyodide's stock
        // `prompt()` handler, which is unavailable in a Worker and
        // leaks ReferenceError noise to the renderer console).
        stdin: context?.stdin,
        // Variable inspector capture. The Python
        // worker handles capture/error gracefully; passing `false`
        // keeps the hot path identical to pre-slice behavior.
        captureScope: context?.captureScope === true,
        scopeDepth: context?.scopeDepth,
        // per-notebook kernel scope. When set, the worker runs the
        // cell against a persistent namespace dedicated to this scope
        // (cross-cell state), isolated from the editor scratchpad's globals.
        scopeId: context?.scopeId,
        // Rich console + source mapping are baseline. The
        // worker preamble unconditionally serializes payloads and
        // walks frames for origin.
        richConsoleEnabled: true,
        sourceMappingEnabled: true,
        autoLog: Boolean(context?.autoLog),
        ...(typeof context?.autoLog === 'string' ? { autoLogMode: context.autoLog } : {}),
        askStdin: context?.askStdin === true,
        network,
        live: context?.onLive !== undefined && !record,
        record,
      });
    });
  }

  stop(): void {
    this.clearIdleEviction();
    this.activeScopes.clear();
    this.bootProgress.clear('python');
    if (this.loadingCancel) {
      const cancelLoading = this.loadingCancel;
      this.loadingCancel = null;
      cancelLoading();
    }
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
      this.pyodideLoaded = false;
      this.loadingPromise = null;
    }
    this.packageWorker = null;
    this.currentRunId = null;
    if (this.cancelInFlight) {
      const cancel = this.cancelInFlight;
      this.cancelInFlight = null;
      cancel();
    }
  }

  /**
   * Restart kernel / notebook-close. Drops a notebook's persistent
   * Python namespace in the worker so the next run in that scope starts
   * clean. No-op when the worker has not been created yet (nothing to
   * reset) — Pyodide is never booted just to clear an empty scope.
   */
  resetScope(scopeId: string): void {
    if (!scopeId) return;
    this.activeScopes.delete(scopeId);
    if (!this.worker) return;
    this.worker.postMessage({ type: 'reset-scope', scopeId });
    if (this.activeScopes.size === 0 && this.currentRunId === null && this.pyodideLoaded) {
      this.scheduleIdleEviction();
    }
  }
}
