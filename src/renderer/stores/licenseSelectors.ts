import { useLicenseStore } from './licenseStore';
import type { LicenseStatus } from './licenseTypes';
import {
  DEFAULT_GRACE_PERIOD_MS,
  entitledTier,
  nextLicenseClockTransitionAt,
  type LicenseTier,
} from '../../shared/license';

/**
 * Non-React license selectors and live grace/expiry clock scheduler.
 *
 * Lives in the store layer so store modules never import from `hooks/`.
 * Schedules at most one exact deadline `setTimeout` for the next active->grace
 * or grace->expired boundary (plus focus/visibility wake checks), so long-open
 * sessions reflect grace and expiry transitions live with zero idle polling.
 */

const MAX_SET_TIMEOUT_MS = 2_147_483_647;

let cachedSourceStatus: LicenseStatus | null = null;
let cachedLivePhase = '';
let cachedLiveStatus: LicenseStatus | null = null;

function computeLiveStatus(status: LicenseStatus, now: number): LicenseStatus {
  if (status.kind !== 'active' && status.kind !== 'grace') return status;
  const { verification } = status;
  if (verification.payload.tier === 'pro_lifetime') return status;
  const { supportWindowEndsAt } = verification;
  if (
    !Number.isFinite(supportWindowEndsAt) ||
    !Number.isFinite(now) ||
    now > supportWindowEndsAt + DEFAULT_GRACE_PERIOD_MS
  ) {
    return { kind: 'invalid', reason: 'expired' };
  }
  if (now > supportWindowEndsAt && status.kind === 'active') {
    return {
      kind: 'grace',
      verification: { ...verification, state: 'grace' },
    };
  }
  return status;
}

function phaseKeyForLive(live: LicenseStatus): string {
  if (live.kind === 'active' || live.kind === 'grace') {
    return `${live.kind}:${live.verification.payload.tier}:${live.verification.supportWindowEndsAt}`;
  }
  if (live.kind === 'invalid') return `invalid:${live.reason}`;
  return live.kind;
}

export function resolveLiveLicenseStatus(
  status: LicenseStatus,
  now = Date.now()
): LicenseStatus {
  const next = computeLiveStatus(status, now);
  const phase = phaseKeyForLive(next);
  if (status === cachedSourceStatus && phase === cachedLivePhase && cachedLiveStatus !== null) {
    return cachedLiveStatus;
  }
  cachedSourceStatus = status;
  cachedLivePhase = phase;
  cachedLiveStatus = next;
  return next;
}

export function currentEffectiveTier(now = Date.now()): LicenseTier {
  return entitledTier(useLicenseStore.getState().status, now);
}

const clockListeners = new Set<() => void>();
let lastObservedPhase = '';
let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
let storeUnsubscribe: (() => void) | null = null;
let windowListenersAttached = false;

function phaseKeyFor(status: LicenseStatus, now: number): string {
  return phaseKeyForLive(computeLiveStatus(status, now));
}

function clearDeadlineTimer(): void {
  if (deadlineTimer !== null) {
    clearTimeout(deadlineTimer);
    deadlineTimer = null;
  }
}

function scheduleNextBoundary(): void {
  clearDeadlineTimer();
  if (clockListeners.size === 0) return;
  const now = Date.now();
  const nextAt = nextLicenseClockTransitionAt(useLicenseStore.getState().status, now);
  if (nextAt === null) return;
  const delay = Math.min(MAX_SET_TIMEOUT_MS, Math.max(0, nextAt - now));
  deadlineTimer = setTimeout(() => {
    deadlineTimer = null;
    checkLicenseClockBoundary();
  }, delay);
}

function checkLicenseClockBoundary(): void {
  const now = Date.now();
  const nextPhase = phaseKeyFor(useLicenseStore.getState().status, now);
  if (nextPhase !== lastObservedPhase) {
    lastObservedPhase = nextPhase;
    for (const listener of clockListeners) listener();
  }
  scheduleNextBoundary();
}

function onVisibilityOrFocus(): void {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  checkLicenseClockBoundary();
}

function attachClockDrivers(): void {
  lastObservedPhase = phaseKeyFor(useLicenseStore.getState().status, Date.now());
  if (!storeUnsubscribe) {
    storeUnsubscribe = useLicenseStore.subscribe(() => {
      checkLicenseClockBoundary();
    });
  }
  if (!windowListenersAttached && typeof window !== 'undefined') {
    window.addEventListener('focus', onVisibilityOrFocus);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityOrFocus);
    }
    windowListenersAttached = true;
  }
  scheduleNextBoundary();
}

function detachClockDrivers(): void {
  clearDeadlineTimer();
  storeUnsubscribe?.();
  storeUnsubscribe = null;
  if (windowListenersAttached && typeof window !== 'undefined') {
    window.removeEventListener('focus', onVisibilityOrFocus);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityOrFocus);
    }
    windowListenersAttached = false;
  }
}

export function subscribeLicenseClock(listener: () => void): () => void {
  const wasEmpty = clockListeners.size === 0;
  clockListeners.add(listener);
  if (wasEmpty) attachClockDrivers();
  return () => {
    clockListeners.delete(listener);
    if (clockListeners.size === 0) detachClockDrivers();
  };
}

export function getLicenseClockSnapshot(): string {
  return phaseKeyFor(useLicenseStore.getState().status, Date.now());
}
