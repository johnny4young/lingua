/**
 * Browser preview runtime.
 *
 * Routes JS / TS user code through an iframe-isolated DOM context.
 * The iframe is owned by `<BrowserPreviewPanel>` (the React surface
 * that mounts in the bottom panel); this runner consumes its
 * element ref via `getActiveBrowserPreviewIframe()` and writes the
 * full HTML payload into an independently CSP-governed sandbox document.
 *
 * Privacy / security posture (see RUNTIME_MODES_ADR.md § Decision 5
 * + the CSP audit section):
 *
 *   - Iframe `sandbox` attribute carries `allow-scripts` only — no
 *     `allow-same-origin`. The iframe sees its origin as `null`,
 *     `document.cookie` is empty + ignored, `localStorage` /
 *     `sessionStorage` throw on access. Our app origin stays
 *     unreachable from user code.
 *   - The sandbox document CSP forbids any network fetch.
 *   - `parent.postMessage` is the only escape hatch back, gated on
 *     the `__lingua` discriminator + the per-run UUID.
 *
 * Lifecycle:
 *
 *   1. A manual `execute()` brings the Browser preview tab to the
 *      front and waits briefly for its iframe to register; a live
 *      refresh (`preserveBrowserPreviewOnFailure`) never switches
 *      tabs and ends as stopped when no iframe is mounted. Then it
 *      mints a fresh `runId` (UUID).
 *   2. The renderer picks the sibling `.css` / `.html` tabs of the
 *      tab named by `context.tabId` from the editor store, builds the
 *      srcdoc with `buildPreviewDocument`,
 *      installs a `message` listener gated on (origin === 'null'
 *      OR origin === window.origin) + runId, then loads the isolated document through a per-navigation handshake.
 *   3. The bridge IIFE fires a `ready` message, runs user code,
 *      then fires `done`. Console messages + uncaught errors +
 *      promise rejections stream in between.
 *   4. Parent-owned `setTimeout` clears the document on timeout
 *      (effectively terminating user code).
 *   5. On `done` OR timeout OR stop() OR the iframe unmounting: resolve the promise with
 *      the canonical ExecutionResult shape and detach the listener.
 */

import i18next from 'i18next';
import {
  clearSandboxDocument,
  getSandboxDocument,
  setSandboxDocument,
} from '../runtime/sandboxDocument';
import type {
  ConsoleOutput,
  ExecutionContext,
  ExecutionError,
  ExecutionResult,
  LanguageRunner,
} from '../types/execution';
import {
  buildPreviewDocument,
  isBridgeMessage,
  type BridgeMessage,
} from '../components/BrowserPreview/iframeBridge';
import {
  activateBrowserPreviewTab,
  getActiveBrowserPreviewIframe,
  onBrowserPreviewIframeDetached,
  waitForBrowserPreviewIframe,
} from '../runtime/browserPreviewBridge';
import {
  collectBrowserPreviewSiblingSources,
  type BrowserPreviewSiblingSources,
} from '../runtime/browserPreviewSiblings';
import { useEditorStore } from '../stores/editorStore';
import { useSettingsStore } from '../stores/settingsStore';
import {
  appendCappedOutput,
  createConsoleCapState,
  resolveRunnerTimeout,
  runnerStoppedResult,
  runnerTimeoutResult,
  type TranslateFn,
} from './limits';
import {
  transpileBrowserPreviewCode,
  tryPlainJsBrowserPreview,
  type BrowserPreviewTranspileResult,
} from './browserPreviewTranspile';

const t: TranslateFn = (key, options) =>
  i18next.t(key, options ?? {}) as string;

// The iframe's done signal only means the inline script ended. Chromium can
// deliver unhandledrejection in a later task, after done reaches the parent.
// Keep the run owned and the message listener attached briefly so an
// immediately rejected Promise is reported rather than published as success.
// This does not attempt to await arbitrary asynchronous work from user code.
const POST_DONE_REJECTION_GRACE_MS = 75;

// Activating the preview tab mounts the panel on the next React commit; give
// it that long before reporting the panel as missing.
const PANEL_MOUNT_WAIT_MS = 1_500;

function panelMissingResult(): ExecutionResult {
  return {
    stdout: [],
    stderr: [{ type: 'error', args: [t('browserPreview.error.panelMissing')] }],
    result: undefined,
    executionTime: 0,
    error: { message: t('browserPreview.error.panelMissing') },
    kind: 'error',
  };
}

interface ActiveTabContext {
  tabName?: string;
  filePath?: string;
  siblings: BrowserPreviewSiblingSources | null;
}

/**
 * Active tab metadata and sibling `.css` / `.html` tabs, read once from the
 * editor store at execute time. A run without a `tabId`, an unknown tab, or a
 * lookup that throws degrades to a plain run with no seed.
 */
function activeTabContextFor(tabId: string | undefined): ActiveTabContext {
  if (!tabId) return { siblings: null };
  try {
    const { tabs } = useEditorStore.getState();
    const activeTab = tabs.find(tab => tab.id === tabId);
    if (!activeTab) return { siblings: null };
    return {
      tabName: activeTab.name,
      filePath: activeTab.filePath,
      siblings: collectBrowserPreviewSiblingSources(tabs, activeTab),
    };
  } catch {
    return { siblings: null };
  }
}

export class BrowserPreviewRunner implements LanguageRunner {
  id = 'browser-preview';
  name = 'Browser preview';
  language = 'javascript' as const;
  extensions = ['.js', '.mjs', '.jsx', '.ts', '.tsx'];

  private ready = false;
  private executionOwner: symbol | null = null;
  private currentRunId: string | null = null;
  private cancelInFlight: (() => void) | null = null;
  private pendingMount: AbortController | null = null;
  // Keep only the serializable document. Retaining the iframe would pin a
  // detached BrowserPreviewPanel for the renderer session and would prevent a
  // remounted panel from recovering the last successful preview.
  private lastSuccessfulDocument: { tabId: string; srcdoc: string } | null = null;

  private restoreOrClearPreview(
    frame: HTMLIFrameElement,
    documentTabId: string | null,
    preserve: boolean,
    clearWhenDisabled = false
  ): void {
    if (!preserve && !clearWhenDisabled) return;
    try {
      const previous =
        preserve &&
        documentTabId !== null &&
        this.lastSuccessfulDocument?.tabId === documentTabId
          ? this.lastSuccessfulDocument.srcdoc
          : null;
      if (previous) {
        // Avoid reloading an already-mounted good preview (preserves canvas/input state).
        if (getSandboxDocument(frame) !== previous) {
          setSandboxDocument(frame, previous);
        }
      } else {
        clearSandboxDocument(frame);
      }
    } catch {
      /* iframe may be detached; ignore */
    }
  }

  async init(): Promise<void> {
    this.ready = true;
  }

  isReady(): boolean {
    return this.ready;
  }

  async execute(code: string, context?: ExecutionContext): Promise<ExecutionResult> {
    // One runner serves JS and TS tabs, so the tab's language picks the preset.
    const settingsSnapshot = useSettingsStore.getState();
    const { timeoutMs: timeout, timeoutPreset } = resolveRunnerTimeout(
      context?.language === 'typescript' ? 'typescript' : 'javascript',
      context?.timeout,
      settingsSnapshot.runtimeTimeoutPresetByLanguage
    );
    const stdout: ConsoleOutput[] = [];
    const stderr: ConsoleOutput[] = [];
    let nextCaptureOrder = 0;
    const caps = createConsoleCapState();
    let executionError: ExecutionError | undefined;

    const liveRefresh = context?.preserveBrowserPreviewOnFailure === true;
    let iframe = getActiveBrowserPreviewIframe();
    if (!iframe && liveRefresh) {
      // A live refresh never pulls another bottom tab out of the way, so with
      // the preview hidden there is nothing to refresh.
      return { stdout, stderr, result: undefined, executionTime: 0, cancelled: true, kind: 'stopped' };
    }

    // Bring the Browser preview tab to the front so the iframe is
    // visible while user code runs. No-op if it's already active.
    if (!liveRefresh) activateBrowserPreviewTab();

    // Stop any previous in-flight run before starting a new one.
    this.stop();

    const owner = Symbol('browser-preview-run');
    this.executionOwner = owner;

    if (!iframe) {
      const pendingMount = new AbortController();
      this.pendingMount = pendingMount;
      iframe = await waitForBrowserPreviewIframe(PANEL_MOUNT_WAIT_MS, pendingMount.signal);
      if (this.pendingMount === pendingMount) this.pendingMount = null;
      if (pendingMount.signal.aborted || this.executionOwner !== owner) {
        return runnerStoppedResult(t, { stdout, stderr });
      }
      if (!iframe) {
        if (this.executionOwner === owner) this.executionOwner = null;
        return panelMissingResult();
      }
    }

    const documentTabId = context?.tabId || null;
    const tabCtx = activeTabContextFor(context?.tabId);
    const tabNameOrPath = tabCtx.filePath ?? tabCtx.tabName ?? context?.filePath;
    const fastPath = tryPlainJsBrowserPreview(code, {
      language: context?.language,
      tabNameOrPath,
    });
    let prepared: BrowserPreviewTranspileResult;
    if (fastPath) {
      prepared = fastPath;
    } else {
      // Register cancellation before async transpile so stop() settles execute() immediately.
      let cancelTranspile: (() => void) | null = null;
      const cancelledDuringTranspile = new Promise<BrowserPreviewTranspileResult>((resolve) => {
        cancelTranspile = () => {
          const currentFrame = getActiveBrowserPreviewIframe();
          if (currentFrame) {
            this.restoreOrClearPreview(currentFrame, documentTabId, liveRefresh, true);
          }
          resolve({ ok: false, cancelled: true });
        };
      });
      this.cancelInFlight = cancelTranspile;
      try {
        prepared = await Promise.race([
          transpileBrowserPreviewCode(code, {
            language: context?.language,
            tabNameOrPath,
            isCurrent: () => this.executionOwner === owner,
          }),
          cancelledDuringTranspile,
        ]);
      } finally {
        if (this.cancelInFlight === cancelTranspile) this.cancelInFlight = null;
      }
    }

    if (this.executionOwner !== owner || (!prepared.ok && 'cancelled' in prepared)) {
      return runnerStoppedResult(t, { stdout, stderr });
    }

    // Re-read after async transpilation in case the panel detached or remounted.
    const previewFrame = getActiveBrowserPreviewIframe();
    if (!previewFrame) {
      if (this.executionOwner === owner) this.executionOwner = null;
      return runnerStoppedResult(t, { stdout, stderr });
    }

    if (!prepared.ok) {
      this.restoreOrClearPreview(previewFrame, documentTabId, liveRefresh, true);
      if (this.executionOwner === owner) this.executionOwner = null;
      const live = appendCappedOutput(
        { stdout, stderr },
        caps,
        {
          captureOrder: nextCaptureOrder++,
          isExecutionError: true,
          type: 'error',
          args: [prepared.error.message],
        },
        true,
        t
      );
      if (live) context?.onConsole?.(live);
      return {
        stdout,
        stderr,
        result: undefined,
        executionTime: 0,
        error: prepared.error,
        kind: 'error',
        timeoutPreset,
        timeoutMs: timeout,
      };
    }

    const runId = crypto.randomUUID();
    this.currentRunId = runId;
    const doc = buildPreviewDocument({
      runId,
      userCode: prepared.js,
      siblingCss: tabCtx.siblings?.css,
      siblingHtml: tabCtx.siblings?.html,
      includeJsxRuntime: prepared.usesJsx,
    });

    return new Promise<ExecutionResult>((resolve) => {
      let resolved = false;
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      let settleHandle: ReturnType<typeof setTimeout> | null = null;
      // Capture the wall-clock start so the `done` branch reports
      // actual elapsed time, not the timeout budget. The clock starts
      // just before the listener attaches; the document navigation +
      // bridge installation cost is what we want to measure.
      const startMs = Date.now();

      const clearDeadline = () => {
        if (timeoutHandle !== null) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
      };

      const clearSettlement = () => {
        if (settleHandle !== null) {
          clearTimeout(settleHandle);
          settleHandle = null;
        }
      };

      // An unmounted panel can neither render nor report back, so end the run
      // now instead of at the deadline.
      const stopOnDetach = onBrowserPreviewIframeDetached(detached => {
        if (detached === previewFrame) finish(runnerStoppedResult(t, { stdout, stderr }));
      });

      const detachListener = () => {
        window.removeEventListener('message', handleMessage);
        stopOnDetach();
      };

      const restoreLastSuccessfulDocument = (clearWhenDisabled = false) => {
        this.restoreOrClearPreview(previewFrame, documentTabId, liveRefresh, clearWhenDisabled);
      };

      const finish = (value: ExecutionResult) => {
        if (resolved) return;
        resolved = true;
        clearDeadline();
        clearSettlement();
        detachListener();
        if (this.executionOwner === owner) this.executionOwner = null;
        if (this.currentRunId === runId) this.currentRunId = null;
        if (this.cancelInFlight === cancel) this.cancelInFlight = null;
        resolve(value);
      };

      const cancel = () => {
        // Manual stop keeps the legacy blanking behavior. A superseded silent
        // refresh restores the last successful document instead, so rapid
        // edits never flash an empty preview between accepted runs.
        restoreLastSuccessfulDocument(true);
        finish(runnerStoppedResult(t, { stdout, stderr }));
      };
      this.cancelInFlight = cancel;

      const handleMessage = (event: MessageEvent) => {
        if (event.source !== previewFrame.contentWindow) return;
        // Origin guard: sandboxed iframe without `allow-same-origin`
        // posts as `null`. In test or future allow-origin contexts,
        // accept the parent origin too. Everything else is rejected.
        const expectedOrigins = new Set<string>(['null']);
        if (typeof window !== 'undefined' && window.location?.origin) {
          expectedOrigins.add(window.location.origin);
        }
        if (event.origin && !expectedOrigins.has(event.origin)) return;
        if (!isBridgeMessage(event.data)) return;
        const message = event.data as BridgeMessage;
        // Anti-spoof: only process messages from the active runId.
        if (message.runId !== runId) return;
        if (this.currentRunId !== runId) return;

        switch (message.type) {
          case 'ready':
            // Bridge installed; user code about to run. No-op for
            // now — the runner's start time is `execute()` entry.
            break;
          case 'console': {
            const output: ConsoleOutput = {
              captureOrder: nextCaptureOrder++,
              type: message.method,
              args: message.args,
            };
            const live = appendCappedOutput({ stdout, stderr }, caps, output, message.method === 'error', t);
            if (live) context?.onConsole?.(live);
            break;
          }
          case 'error': {
            const error: ConsoleOutput = {
              captureOrder: nextCaptureOrder++,
              isExecutionError: true,
              type: 'error',
              args: [message.stack ?? message.message],
            };
            const live = appendCappedOutput({ stdout, stderr }, caps, error, true, t);
            executionError = {
              message: message.message,
              line: prepared.transpiled ? undefined : message.lineno,
              column: prepared.transpiled ? undefined : message.colno,
              stack: message.stack,
            };
            if (live) context?.onConsole?.(live);
            break;
          }
          case 'unhandledrejection': {
            const error: ConsoleOutput = {
              captureOrder: nextCaptureOrder++,
              isExecutionError: true,
              type: 'error',
              args: [message.message],
            };
            const live = appendCappedOutput({ stdout, stderr }, caps, error, true, t);
            executionError = executionError ?? { message: message.message };
            if (live) context?.onConsole?.(live);
            break;
          }
          case 'done': {
            if (settleHandle !== null) break;
            clearDeadline();
            // The grace window is listening time, not user execution time.
            const executionTime = Date.now() - startMs;
            settleHandle = setTimeout(() => {
              settleHandle = null;
              if (executionError) {
                restoreLastSuccessfulDocument();
              } else {
                this.lastSuccessfulDocument =
                  documentTabId === null ? null : { tabId: documentTabId, srcdoc: doc };
              }
              finish({
                stdout,
                stderr,
                result: undefined,
                executionTime,
                error: executionError,
                kind: executionError ? 'error' : 'success',
                timeoutPreset,
                timeoutMs: timeout,
              });
            }, POST_DONE_REJECTION_GRACE_MS);
            break;
          }
        }
      };

      window.addEventListener('message', handleMessage);

      timeoutHandle = setTimeout(() => {
        restoreLastSuccessfulDocument(true);
        finish(runnerTimeoutResult(timeout, t, { stdout, stderr }, timeoutPreset));
      }, timeout);

      // The transport waits for the isolated bootstrap, then the execution
      // bridge streams ready/output/done. The deadline also covers loading.
      try {
        setSandboxDocument(previewFrame, doc);
      } catch (assignError) {
        restoreLastSuccessfulDocument();
        finish({
          stdout,
          stderr: [
            {
              type: 'error',
              args: [
                assignError instanceof Error
                  ? assignError.message
                  : 'Failed to load browser preview document.',
              ],
            },
          ],
          result: undefined,
          executionTime: 0,
          error: {
            message:
              assignError instanceof Error
                ? assignError.message
                : 'Failed to load browser preview document.',
          },
          kind: 'error',
          timeoutPreset,
          timeoutMs: timeout,
        });
      }
    });
  }

  stop(): void {
    this.executionOwner = null;
    if (this.pendingMount) {
      const pendingMount = this.pendingMount;
      this.pendingMount = null;
      pendingMount.abort();
    }
    if (this.cancelInFlight) {
      const cancel = this.cancelInFlight;
      this.cancelInFlight = null;
      cancel();
    }
    this.currentRunId = null;
  }
}

// Re-export the discriminator + types so callers can build their
// own protocol-aware tests without re-importing from the bridge
// directly.
