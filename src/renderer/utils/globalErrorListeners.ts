import { isIgnorableGlobalError, recordGlobalError } from './safeBoot';

export type GlobalErrorTelemetryKind =
  | 'resize-observer'
  | 'unhandled-rejection'
  | 'uncaught-error';

type GlobalErrorReporter = (kind: GlobalErrorTelemetryKind) => void;

const TELEMETRY_COOLDOWN_MS = 10_000;
const TELEMETRY_MAX_PER_KIND = 5;

let registeredReporter: GlobalErrorReporter | null = null;

/**
 * Connect React telemetry (`useTelemetry()`) to the global error listeners
 * installed before mount so filtered errors and rejections still record
 * closed-enum counts without adding direct `trackEvent` call sites.
 */
export function setGlobalErrorTelemetryReporter(
  reporter: GlobalErrorReporter | null
): void {
  registeredReporter = reporter;
}

/**
 * Install global listeners for uncaught errors and unhandled promise rejections.
 *
 * - Benign ResizeObserver loop notifications are ignored for crash recovery
 *   (rate-limited telemetry only).
 * - Unhandled promise rejections are recorded as telemetry only so an isolated
 *   rejected async call never forces safe mode on the next boot.
 * - Uncaught errors enter the rolling crash counter and only mark next boot for
 *   safe mode on repeated failures; React error boundaries remain responsible
 *   for marking single render-time crashes.
 */
export function installGlobalErrorListeners(
  target: Window | undefined = typeof window !== 'undefined' ? window : undefined,
  reporter?: GlobalErrorReporter,
  now: () => number = () => Date.now()
): () => void {
  if (!target) return () => undefined;

  const lastReportedAt = new Map<GlobalErrorTelemetryKind, number>();
  const reportedCount = new Map<GlobalErrorTelemetryKind, number>();

  const report = (kind: GlobalErrorTelemetryKind) => {
    const currentCount = reportedCount.get(kind) ?? 0;
    if (currentCount >= TELEMETRY_MAX_PER_KIND) return;
    const timestamp = now();
    const last = lastReportedAt.get(kind);
    if (last !== undefined && timestamp - last < TELEMETRY_COOLDOWN_MS) return;
    lastReportedAt.set(kind, timestamp);
    reportedCount.set(kind, currentCount + 1);
    try {
      (reporter ?? registeredReporter)?.(kind);
    } catch {
      // Telemetry reporting is best-effort.
    }
  };

  const onError = (event: ErrorEvent) => {
    const error = event.error ?? (event.message ? new Error(event.message) : undefined);
    if (isIgnorableGlobalError(error, event.message)) {
      report('resize-observer');
      return;
    }
    report('uncaught-error');
    try {
      recordGlobalError(error ?? new Error('Unknown global error'), now());
    } catch {
      // Non-fatal in private browsing / storage-quota edge cases.
    }
  };

  const onUnhandledRejection = () => {
    report('unhandled-rejection');
  };

  target.addEventListener('error', onError);
  target.addEventListener('unhandledrejection', onUnhandledRejection);

  return () => {
    target.removeEventListener('error', onError);
    target.removeEventListener('unhandledrejection', onUnhandledRejection);
  };
}
