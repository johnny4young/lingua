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
  type TranslateFn,
} from './limits';
import { sanitizeStdinRequest } from '../utils/stdinRequest';
import {
  DEFAULT_WASM_IDLE_EVICT_MS,
  DEFAULT_WASM_LOAD_TIMEOUT_MS,
  WasmRuntimeWorkerHost,
  type BootProgressReporter,
} from './wasmRuntimeWorkerHost';

// The literal run-time DEFAULT_TIMEOUT is gone;
// the runner resolves the deadline from the per-language Settings
// preset (`long` by default for Python = 120 s) on every call. The
// PYODIDE_LOAD_TIMEOUT below is independent — it bounds the
// one-off bootstrap of the Pyodide runtime, not the per-run
// execution window.
const PYODIDE_LOAD_TIMEOUT = DEFAULT_WASM_LOAD_TIMEOUT_MS;
const DEFAULT_PYODIDE_IDLE_EVICT_MS = DEFAULT_WASM_IDLE_EVICT_MS;

const t: TranslateFn = (key, options) =>
  i18next.t(key, options ?? {}) as string;

const NO_BOOT_PROGRESS: BootProgressReporter = { report: () => {}, clear: () => {} };

export class PythonRunner implements LanguageRunner {
  id = 'python';
  name = 'Python (Pyodide)';
  language = 'python' as const;
  extensions = ['.py'];

  private ready = false;
  private activeScopes = new Set<string>();
  /** Installer calls talking to the worker; eviction mid-call would drop their reply. */
  private workerHolds = 0;
  /** micropip packages live only in this worker, so evicting it would lose them. */
  private packageWorker: Worker | null = null;
  private readonly host: WasmRuntimeWorkerHost;

  /** Isolated runs (Edit with AI previews) get no user env vars and leave the shared boot progress alone. */
  constructor(
    private readonly isolated = false,
    idleEvictMs = DEFAULT_PYODIDE_IDLE_EVICT_MS
  ) {
    this.host = new WasmRuntimeWorkerHost({
      language: 'python',
      createWorker: () =>
        new Worker(
          new URL('../workers/python-worker.ts', import.meta.url),
          { type: 'module' }
        ),
      translate: t,
      loadTimeoutMs: PYODIDE_LOAD_TIMEOUT,
      idleEvictMs,
      getBootProgress: () =>
        this.isolated ? NO_BOOT_PROGRESS : useBootstrapProgressStore.getState(),
      isPinned: (worker) =>
        this.activeScopes.size > 0 ||
        this.workerHolds > 0 ||
        (this.packageWorker !== null && this.packageWorker === worker),
      onWorkerTerminated: (worker) => {
        if (this.packageWorker === worker) {
          this.packageWorker = null;
        }
        this.activeScopes.clear();
      },
      loadTimeoutMessage: (timeoutMs) =>
        `Timed out loading Pyodide after ${timeoutMs / 1000}s`,
      loadErrorFallback: 'Python worker failed to load',
      initErrorFallback: 'Failed to load Pyodide',
      crashErrorFallback: 'Python worker error',
      loadFailurePrefix: 'Failed to load Python runtime',
    });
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
    return this.host.isLoaded();
  }

  /**
   * Runs `task` against the shared Pyodide worker, booting it if needed.
   * `pythonWebInstaller` goes through this so installs land in the same
   * runtime user code runs in. Idle eviction is held off until the task
   * settles, then re-armed.
   */
  async usePyodideWorker<T>(task: (worker: Worker) => Promise<T>): Promise<T> {
    this.host.clearIdleEviction();
    this.workerHolds += 1;
    try {
      return await task(await this.host.ensureLoaded());
    } finally {
      this.workerHolds -= 1;
      if (!this.host.isRunning()) this.host.scheduleIdleEviction();
    }
  }

  /**
   * Marks `worker` as holding micropip-installed packages. Re-installing
   * after a re-boot would need the network and could pick other versions,
   * so that worker is simply never evicted for idleness.
   */
  keepWorkerForInstalledPackages(worker: Worker): void {
    if (this.host.getWorker() !== worker) return;
    this.packageWorker = worker;
    this.host.clearIdleEviction();
  }

  async execute(code: string, context?: ExecutionContext): Promise<ExecutionResult> {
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

    return this.host.run({
      timeout,
      timeoutPreset,
      stopPrevious: () => this.stop(),
      prepare: (run) => {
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

        const networkKey = networkTabKey(context ?? {});
        const network = context?.blockNetwork ? BLOCK_ALL_NETWORK : networkRunPolicyFor(networkKey);

        const routeNetworkMessage = createNetworkMessageRouter({
          tabKey: networkKey,
          network,
          runtime: 'pyodide',
          post: (message) => {
            if (run.isCurrentRun()) run.worker.postMessage(message);
          },
          pauseDeadline: run.pauseDeadline,
          resumeDeadline: run.resumeDeadline,
        });

        // Pipe the resolved user env
        // into the Pyodide worker so user code's `os.environ` reflects
        // the global / project / tab tiers. Empty record keeps the
        // worker's fast path untouched.
        const userEnv = this.isolated ? {} : resolveUserEnvForRunner();

        // Tracked only once preparation succeeds so a throw above cannot pin the worker.
        if (context?.scopeId) {
          this.activeScopes.add(context.scopeId);
        }

        return {
          payload: {
            type: 'execute',
            runId: run.runId,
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
          },
          getStreams: () => ({ stdout, stderr }),
          onCleanup: () => {
            if (network) cancelNetworkQuestions(networkKey);
          },
          onMessage: (msg) => {
            if (routeNetworkMessage(msg)) return;

            switch (msg.type) {
              case 'bootstrap-progress':
                run.reportBootstrapProgress(msg.loadedBytes, msg.totalBytes);
                break;
              case 'console': {
                const originalLine = sourceLineFor(msg.line);
                const output: ConsoleOutput = sanitizeProgressOutput(
                  msg.payload
                    ? { type: msg.method, args: msg.args, line: originalLine, payload: msg.payload }
                    : { type: msg.method, args: msg.args, line: originalLine },
                  run.runId
                );
                if (msg.captureOrder !== undefined) output.captureOrder = msg.captureOrder;
                Object.assign(output, livePassField(msg.pass));
                if (msg.payload) {
                  for (const payload of msg.payload) {
                    void trackEvent('runtime.python_console_payload_emitted', {
                      kind: richKindBucket(payload),
                    });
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
                run.clearBootstrapProgress();
                run.finish({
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
          },
        };
      },
    });
  }

  stop(): void {
    this.activeScopes.clear();
    this.host.stop();
    this.packageWorker = null;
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
    const worker = this.host.getWorker();
    if (!worker) return;
    worker.postMessage({ type: 'reset-scope', scopeId });
    if (this.activeScopes.size === 0 && !this.host.isRunning() && this.host.isLoaded()) {
      this.host.scheduleIdleEviction();
    }
  }
}
