import i18next from 'i18next';
import type {
  LanguageRunner,
  ExecutionContext,
  ExecutionResult,
  ConsoleOutput,
  ExecutionError,
} from '../types/execution';
import { sanitizeRubyWasmVersion, type RubyWasmVersion } from '../../shared/rubyWasmVersion';
import { useSettingsStore } from '../stores/settingsStore';
import { getActiveTab, useEditorStore } from '../stores/editorStore';
import {
  resolveTimeoutMs,
  type RuntimeTimeoutPreset,
} from '../../shared/runtimeTimeoutPresets';
import {
  appendCappedConsole,
  capStderrIfOverflowing,
  runnerStoppedResult,
  type TranslateFn,
} from './limits';
import { resolveUserEnvForRunner } from './env';
import { trackEvent } from '../utils/telemetry';
import { createNetworkMessageRouter, networkRunPolicyFor, networkTabKey } from './networkPolicyBridge';
import { pushMissingNativeToolchainNotice } from './nativeToolchainGuidance';
import { splitOutputLines } from './outputLines';
import {
  DEFAULT_WASM_IDLE_EVICT_MS,
  DEFAULT_WASM_LOAD_TIMEOUT_MS,
  WasmRuntimeWorkerHost,
} from './wasmRuntimeWorkerHost';

/**
 * Ruby runtime dispatcher — WASM (web) + native (desktop).
 *
 * `RubyRunner` is now a thin façade. On every `execute()` call it
 * inspects the platform (`window.lingua.ruby?` for the desktop bridge)
 * and the user preference (`Settings → Editor → Ruby runtime`) and
 * forwards to one of two implementations:
 *
 *   - `WasmRubyRunner`  — persistent web worker hosting
 *     CRuby + stdlib via `@ruby/wasm-wasi`. Always available.
 *   - `DesktopRubySubprocessRunner`  — spawns the host
 *     `ruby` binary via the `window.lingua.ruby.*` IPC bridge.
 *     Available only on desktop builds when `ruby --version` succeeds.
 *
 * Preference resolution (per execute()):
 *   - `wasm`   → always the worker.
 *   - `system` → desktop subprocess; falls back to WASM with a status
 *                notice when the binary is missing.
 *   - `auto`   → desktop subprocess when detected, WASM otherwise.
 *
 * Telemetry: every dispatch emits `runtime.ruby_runner_dispatched`
 * with `{ mode: 'system' | 'wasm' | 'missing', bucketedSpawnMs }` so
 * dashboards can isolate the two paths and detect spawn-latency
 * regressions.
 */

const RUBY_LOAD_TIMEOUT = DEFAULT_WASM_LOAD_TIMEOUT_MS;
const DEFAULT_RUBY_WASM_IDLE_EVICT_MS = DEFAULT_WASM_IDLE_EVICT_MS;

const t: TranslateFn = (key, options) =>
  i18next.t(key, options ?? {}) as string;

/**
 * Bucket the spawn-to-result latency so a
 * future regression in the IPC marshalling or the spawn path surfaces
 * in telemetry without leaking real timings. Closed-enum values; the
 * update-server parity test pins them.
 */
function bucketRubySpawnMs(ms: number): '<100ms' | '<300ms' | '<1s' | '<3s' | '>=3s' {
  if (ms < 100) return '<100ms';
  if (ms < 300) return '<300ms';
  if (ms < 1000) return '<1s';
  if (ms < 3000) return '<3s';
  return '>=3s';
}

// ----------------------------------------------------------------------
// WASM runtime (was the entire `RubyRunner`)
// ----------------------------------------------------------------------

class WasmRubyRunner implements LanguageRunner {
  id = 'ruby';
  name = 'Ruby (ruby.wasm)';
  language = 'ruby' as const;
  extensions = ['.rb'];

  private ready = false;
  private wasmVersion: RubyWasmVersion = sanitizeRubyWasmVersion(undefined);
  private loadedWasmVersion: RubyWasmVersion | null = null;
  private readonly host: WasmRuntimeWorkerHost;

  constructor(idleEvictMs = DEFAULT_RUBY_WASM_IDLE_EVICT_MS) {
    this.host = new WasmRuntimeWorkerHost({
      language: 'ruby',
      createWorker: () =>
        new Worker(
          new URL('../workers/ruby-worker.ts', import.meta.url),
          { type: 'module' }
        ),
      translate: t,
      loadTimeoutMs: RUBY_LOAD_TIMEOUT,
      idleEvictMs,
      initMessage: () => ({ type: 'init', wasmVersion: this.wasmVersion }),
      loadTimeoutMessage: (timeoutMs) =>
        `Timed out loading Ruby runtime after ${timeoutMs / 1000}s`,
      loadErrorFallback: 'Ruby worker failed to load',
      initErrorFallback: 'Failed to load Ruby',
      crashErrorFallback: 'Ruby worker error',
      loadFailurePrefix: 'Failed to load Ruby runtime',
    });
  }

  async init(): Promise<void> {
    this.ready = true;
  }

  isReady(): boolean {
    return this.ready;
  }

  async execute(code: string, context?: ExecutionContext): Promise<ExecutionResult> {
    const settingsSnapshot = useSettingsStore.getState();
    const callerOverrode = typeof context?.timeout === 'number';
    const presetForLanguage: RuntimeTimeoutPreset | undefined =
      settingsSnapshot.runtimeTimeoutPresetByLanguage?.['ruby'];
    const timeout = callerOverrode
      ? (context!.timeout as number)
      : resolveTimeoutMs('ruby', presetForLanguage);
    const timeoutPreset: RuntimeTimeoutPreset | 'override' = callerOverrode
      ? 'override'
      : presetForLanguage ?? 'normal';

    const wasmVersion = sanitizeRubyWasmVersion(settingsSnapshot.rubyWasmVersion);
    if (this.loadedWasmVersion !== null && this.loadedWasmVersion !== wasmVersion) {
      this.host.stop();
    }
    this.wasmVersion = wasmVersion;
    this.loadedWasmVersion = wasmVersion;

    return this.host.run({
      timeout,
      timeoutPreset,
      prepare: (run) => {
        const stdout: ConsoleOutput[] = [];
        const stderr: ConsoleOutput[] = [];
        let nextCaptureOrder = 0;
        let error: ExecutionError | undefined;
        let droppedStdout = 0;
        let droppedStderr = 0;
        let stderrByteTruncated = false;

        const networkKey = networkTabKey(context ?? {});
        const network = networkRunPolicyFor(networkKey);
        // Ruby never asks (its eval cannot wait); only the trust-log events arrive.
        const routeNetworkMessage = createNetworkMessageRouter({
          tabKey: networkKey,
          network,
          runtime: 'ruby',
          post: () => undefined,
          pauseDeadline: () => undefined,
          resumeDeadline: () => undefined,
        });

        return {
          payload: {
            type: 'execute',
            runId: run.runId,
            code,
            timeout,
            network,
            wasmVersion,
          },
          getStreams: () => ({ stdout, stderr }),
          onMessage: (msg) => {
            if (routeNetworkMessage(msg)) return;

            switch (msg.type) {
              case 'bootstrap-progress':
                run.reportBootstrapProgress(msg.loadedBytes, msg.totalBytes);
                break;
              case 'console': {
                const output: ConsoleOutput = {
                  captureOrder: nextCaptureOrder++,
                  type: msg.method,
                  args: msg.args,
                };
                if (typeof msg.line === 'number') output.line = msg.line;
                if (msg.isExecutionError) output.isExecutionError = true;
                if (msg.method === 'error' || msg.method === 'warn') {
                  if (!stderrByteTruncated) {
                    droppedStderr = appendCappedConsole(
                      stderr,
                      output,
                      droppedStderr,
                      t
                    );
                    stderrByteTruncated = capStderrIfOverflowing(stderr, t);
                  }
                } else {
                  droppedStdout = appendCappedConsole(
                    stdout,
                    output,
                    droppedStdout,
                    t
                  );
                }
                break;
              }
              case 'error':
                error = msg.error;
                break;
              case 'done':
                run.clearBootstrapProgress();
                run.finish({
                  stdout,
                  stderr,
                  result: undefined,
                  executionTime: msg.executionTime,
                  error,
                  kind: error ? 'error' : 'success',
                  timeoutPreset,
                  timeoutMs: timeout,
                });
                break;
            }
          },
        };
      },
    });
  }

  stop(): void {
    this.host.stop();
  }
}

// ----------------------------------------------------------------------
// Desktop subprocess runtime
// ----------------------------------------------------------------------

interface DesktopBridge {
  detect: (
    userEnv?: Record<string, string>,
    force?: boolean
  ) => Promise<RubyDetectResult>;
  run: (
    source: string,
    options?: RubyRunInvokeOptions
  ) => Promise<RubyRunResult>;
  stop: (runId: string) => Promise<{ stopped: boolean }>;
}

function getDesktopBridge(): DesktopBridge | null {
  if (typeof window === 'undefined') return null;
  return (window as Window & { lingua?: { ruby?: DesktopBridge } }).lingua?.ruby ?? null;
}

class DesktopRubySubprocessRunner implements LanguageRunner {
  id = 'ruby';
  name = 'Ruby (system)';
  language = 'ruby' as const;
  extensions = ['.rb'];

  private ready = false;
  private currentRunId: string | null = null;

  async init(): Promise<void> {
    this.ready = true;
  }

  isReady(): boolean {
    return this.ready;
  }

  async execute(code: string, context?: ExecutionContext): Promise<ExecutionResult> {
    const bridge = getDesktopBridge();
    if (!bridge) {
      // Defensive — the dispatcher should never call us when the bridge
      // is absent. Return a structured error so this never silently
      // hangs the runner manager.
      return {
        stdout: [],
        stderr: [],
        result: undefined,
        executionTime: 0,
        error: { message: 'Desktop Ruby bridge is not available.' },
        kind: 'error',
      };
    }

    const settingsSnapshot = useSettingsStore.getState();
    const callerOverrode = typeof context?.timeout === 'number';
    const presetForLanguage: RuntimeTimeoutPreset | undefined =
      settingsSnapshot.runtimeTimeoutPresetByLanguage?.['ruby'];
    const timeout = callerOverrode
      ? (context!.timeout as number)
      : resolveTimeoutMs('ruby', presetForLanguage);
    const timeoutPreset: RuntimeTimeoutPreset | 'override' = callerOverrode
      ? 'override'
      : presetForLanguage ?? 'normal';

    const runId = crypto.randomUUID();
    this.currentRunId = runId;

    const filePath = context?.filePath ?? resolveActiveFilePath();
    const userEnv = resolveUserEnvForRunner();

    let result: RubyRunResult;
    try {
      result = await bridge.run(code, {
        runId,
        timeoutMs: timeout,
        ...(filePath ? { filePath } : {}),
        userEnv,
        messages: {
          stdoutTruncated: t('runner.truncated.stdout', {
            defaultValue: '[stdout truncated]',
          }),
          stderrTruncated: t('runner.truncated.stderr', {
            defaultValue: '[stderr truncated]',
          }),
        },
      });
    } catch (err) {
      this.currentRunId = null;
      const message = err instanceof Error ? err.message : String(err);
      return {
        stdout: [],
        stderr: [],
        result: undefined,
        executionTime: 0,
        error: { message: `Ruby IPC failed: ${message}` },
        kind: 'error',
      };
    }

    if (this.currentRunId === runId) this.currentRunId = null;

    // Translate the IPC text streams into ConsoleOutput rows. The
    // worker path already splits on newline; mirror that here so the
    // ConsolePanel surface stays line-oriented.
    const stdoutRows = splitOutputLines(result.stdout).map<ConsoleOutput>((line) => ({
      type: 'log',
      args: [line],
    }));
    const stderrRows = splitOutputLines(result.stderr).map<ConsoleOutput>((line) => ({
      type: 'warn',
      args: [line],
    }));

    const kind: ExecutionResult['kind'] =
      result.kind === 'success'
        ? 'success'
        : result.kind === 'timeout'
          ? 'timeout'
          : result.kind === 'stopped'
            ? 'stopped'
            : 'error';

    const executionResult: ExecutionResult = {
      stdout: stdoutRows,
      stderr: stderrRows,
      result: undefined,
      executionTime: result.executionTime,
      kind,
      timeoutPreset,
      timeoutMs: result.timeoutMs,
    };
    if (result.kind !== 'success' && result.error) {
      executionResult.error = { message: result.error };
    }
    if (result.kind === 'stopped') {
      executionResult.cancelled = true;
    }
    return executionResult;
  }

  stop(): void {
    const bridge = getDesktopBridge();
    if (bridge && this.currentRunId) {
      void bridge.stop(this.currentRunId).catch(() => {
        // The IPC may race the natural close — safe to ignore.
      });
    }
    this.currentRunId = null;
  }
}

function resolveActiveFilePath(): string | undefined {
  try {
    const editor = useEditorStore.getState();
    const tab = getActiveTab(editor);
    return typeof tab?.filePath === 'string' ? tab.filePath : undefined;
  } catch {
    return undefined;
  }
}
type RubyDispatchedMode = 'system' | 'wasm' | 'missing';

interface DetectionState {
  inFlight: Promise<RubyDetectResult> | null;
  cached: RubyDetectResult | null;
  envKey: string | null;
}

function envCacheKey(userEnv: Record<string, string>): string {
  return JSON.stringify(
    Object.entries(userEnv).sort(([left], [right]) => left.localeCompare(right))
  );
}

/**
 * Public `RubyRunner` consumed by `RunnerManager`. Internally owns
 * both the WASM worker and the desktop subprocess wrappers, plus a
 * per-session detection cache so we don't spawn `ruby --version`
 * before every run.
 */
export class RubyRunner implements LanguageRunner {
  id = 'ruby';
  name = 'Ruby';
  language = 'ruby' as const;
  extensions = ['.rb'];

  private wasm: WasmRubyRunner;
  private desktop = new DesktopRubySubprocessRunner();
  private ready = false;
  private detection: DetectionState = { inFlight: null, cached: null, envKey: null };
  /** Bumped by stop() so a run still awaiting detection never spawns afterwards. */
  private stopGeneration = 0;

  constructor(idleEvictMs = DEFAULT_RUBY_WASM_IDLE_EVICT_MS) {
    this.wasm = new WasmRubyRunner(idleEvictMs);
  }

  async init(): Promise<void> {
    this.ready = true;
    // Eagerly init both inner runners; both are idempotent and cheap
    // until the first execute() actually triggers the WASM boot or
    // the desktop IPC.
    await Promise.all([this.wasm.init(), this.desktop.init()]);
  }

  isReady(): boolean {
    return this.ready;
  }

  /** Test-only: reset the detection cache. */
  resetDetectionCache(): void {
    this.detection = { inFlight: null, cached: null, envKey: null };
  }

  private async detect(force = false): Promise<RubyDetectResult | null> {
    const bridge = getDesktopBridge();
    if (!bridge) return null;
    const userEnv = resolveUserEnvForRunner();
    const cacheKey = envCacheKey(userEnv);
    if (!force && this.detection.cached && this.detection.envKey === cacheKey) {
      return this.detection.cached;
    }
    if (!force && this.detection.inFlight && this.detection.envKey === cacheKey) {
      return this.detection.inFlight;
    }
    const promise = bridge
      .detect(userEnv, force)
      .catch<RubyDetectResult>(() => ({
        installed: false,
        error: 'Ruby detection IPC failed',
      }))
      .then((result) => {
        this.detection.cached = result;
        this.detection.inFlight = null;
        this.detection.envKey = cacheKey;
        return result;
      });
    this.detection.inFlight = promise;
    this.detection.envKey = cacheKey;
    return promise;
  }

  async execute(code: string, context?: ExecutionContext): Promise<ExecutionResult> {
    const preference =
      useSettingsStore.getState().rubyRuntimePreference ?? 'auto';
    const bridge = getDesktopBridge();
    const generation = this.stopGeneration;

    let mode: RubyDispatchedMode;
    let dispatchTarget: 'wasm' | 'desktop';

    if (!bridge || preference === 'wasm') {
      // Web build or explicit user opt-out → always WASM.
      dispatchTarget = 'wasm';
      mode = 'wasm';
    } else if (preference === 'system') {
      // User insists on the system binary. If missing we still fall
      // back to WASM so the run doesn't dead-end — the renderer will
      // surface a status notice elsewhere.
      const detect = await this.detect();
      if (detect?.installed) {
        dispatchTarget = 'desktop';
        mode = 'system';
      } else {
        pushMissingNativeToolchainNotice('ruby', async () => {
          const retry = await this.detect(true);
          return retry?.installed === true;
        });
        dispatchTarget = 'wasm';
        mode = 'missing';
      }
    } else {
      // `auto` — system when detected, WASM otherwise.
      const detect = await this.detect();
      if (detect?.installed) {
        dispatchTarget = 'desktop';
        mode = 'system';
      } else {
        dispatchTarget = 'wasm';
        mode = 'wasm';
      }
    }

    if (generation !== this.stopGeneration) {
      return runnerStoppedResult(t, { stdout: [], stderr: [] });
    }

    const start =
      typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
    const inner = dispatchTarget === 'wasm' ? this.wasm : this.desktop;
    const result = await inner.execute(code, context);
    const elapsed =
      (typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now()) - start;

    void trackEvent('runtime.ruby_runner_dispatched', {
      mode,
      bucketedSpawnMs: bucketRubySpawnMs(elapsed),
    });

    return { ...result, runtime: dispatchTarget === 'wasm' ? 'ruby-wasm' : 'local-process' };
  }

  stop(): void {
    // Always stop both inner runners. The dispatcher cannot know which path is in-flight
    // during the `await this.detect()` window inside execute(), so
    // routing on a tracked `lastDispatched` would miss any Stop that
    // arrives before detect resolves. Both `stop()` methods are
    // idempotent: `WasmRubyRunner.stop()` is a no-op when the worker
    // is null, `DesktopRubySubprocessRunner.stop()` is a no-op when
    // `currentRunId` is null.
    this.stopGeneration += 1;
    this.wasm.stop();
    this.desktop.stop();
  }
}
