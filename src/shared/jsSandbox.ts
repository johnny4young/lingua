/**
 * Shared contract for the desktop isolated JS/TS runner process.
 *
 * Control messages cross Electron IPC (`JsSandboxBridge`); execution payloads
 * cross a native `MessagePort` handed off to the renderer main world so
 * HTML Structured Clone stays lossless (errors, circular graphs, shared buffers).
 */

export const JS_SANDBOX_PORT_MESSAGE_TYPE = 'lingua:js-sandbox-port' as const;
export const JS_SANDBOX_RUNNER_PATH = '/.lingua/js-runner.html' as const;
export const JS_SANDBOX_RUNNER_CSP = "default-src 'none'; worker-src 'self'" as const;
export const JS_SANDBOX_RUNNER_HTML =
  '<!doctype html><html><head><meta charset="utf-8"><title></title></head><body></body></html>';

export interface JsSandboxProcessGoneEvent {
  reason: string;
  exitCode: number;
  outOfMemory: boolean;
}

export type JsSandboxWorkerEvent =
  | { kind: 'ready' }
  | { kind: 'worker-message'; runId: string; data: unknown }
  | { kind: 'worker-error'; runId: string; message: string };

export type JsSandboxCommand =
  | { kind: 'start'; runId: string; payload: unknown }
  | { kind: 'post'; runId: string; payload: unknown }
  | { kind: 'stop'; runId: string };

export interface JsSandboxEnsureReadyResult {
  ok: boolean;
  error?: string;
}

export interface JsSandboxBridge {
  ensureReady: (handshakeToken: string) => Promise<JsSandboxEnsureReadyResult>;
  restart: () => Promise<void>;
  onProcessGone: (handler: (event: JsSandboxProcessGoneEvent) => void) => () => void;
  onEvicted: (handler: () => void) => () => void;
}

type CloseableMessagePort = MessagePort & {
  addEventListener(type: 'close', listener: () => void): void;
  removeEventListener(type: 'close', listener: () => void): void;
};

/**
 * Subscribe to Electron's renderer-side `MessagePort` `'close'` event without
 * spreading untyped casts across callers.
 */
export function onMessagePortClose(port: MessagePort, listener: () => void): () => void {
  const closeable = port as CloseableMessagePort;
  closeable.addEventListener('close', listener);
  return () => {
    closeable.removeEventListener('close', listener);
  };
}

/**
 * Exact exit codes V8 / Chromium emit on fatal JS heap OOM when Electron
 * reports `reason === 'crashed'`:
 * - POSIX SIGILL/SIGTRAP/SIGABRT (4, 5, 6) and 128+signal forms (132, 133, 134)
 * - Windows kOomExceptionCode (0xE0000008) and STATUS_BREAKPOINT (0x80000003)
 *   in both signed 32-bit and unsigned 32-bit forms.
 *
 * Never bitmask `exitCode & 0x7f`: Windows STATUS_ACCESS_VIOLATION (0xC0000005)
 * would falsely match signal 5.
 */
const OOM_CRASH_EXIT_CODES: ReadonlySet<number> = new Set([
  4, 5, 6, 132, 133, 134, -536870904, 3758096392, -2147483645, 2147483651,
]);

export function isOutOfMemoryGoneDetails(details: { reason: string; exitCode: number }): boolean {
  if (details.reason === 'oom') return true;
  return details.reason === 'crashed' && OOM_CRASH_EXIT_CODES.has(details.exitCode);
}
