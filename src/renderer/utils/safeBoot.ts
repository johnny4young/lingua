/**
 * safe-boot detection and crash escalation.
 *
 * The app boots in one of three modes:
 *
 *   - `normal` — default. Restore tabs, recent projects, plugins.
 *   - `safe` — triggered by `?safe-mode=1` query param OR a crash
 *     marker set by `markCrashOnNextBoot()`. Skips session restore,
 *     plugin discovery, and last-project re-open.
 *   - `factory` — triggered when 3 crashes occur within a 60s window.
 *     Strips every localStorage key except `lingua-license` and
 *     forces a minimal recovery surface.
 *
 * The active mode is mirrored on `<html data-recovery-state="...">`
 * so e2e tests and Playwright smokes can inspect the boot state
 * without poking localStorage directly.
 */

import { hasSafeModeSearchParam, withoutSafeModeQuery } from '../../shared/safeMode';

const SAFE_MODE_KEY = 'lingua-safe-mode';
const CRASH_LOG_KEY = 'lingua-crash-log';
const FACTORY_MODE_KEY = 'lingua-factory-mode';
export const SESSION_STORAGE_KEY = 'lingua-session';
export const SESSION_QUARANTINE_KEY = 'lingua-session-quarantine';
const PRESERVED_ON_FACTORY = ['lingua-license'] as const;

const SAFE_MODE_GLOBAL_ERROR_THRESHOLD = 2;
const FACTORY_CRASH_THRESHOLD = 3;
const FACTORY_CRASH_WINDOW_MS = 60_000;
const RECOVERY_MARK_CLEAR_DELAY_MS = 1_000;
const RESIZE_OBSERVER_LOOP_RE = /resizeobserver loop/i;

export type RecoveryState = 'normal' | 'safe' | 'factory';

interface RegionalCrashLogEntry {
  timestamp: number;
  region: string;
}

type CrashLogEntry = number | RegionalCrashLogEntry;

let currentBootSawCrash = false;
let safeModeSessionActive = false;
let factoryModeSessionActive = false;

function getStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function safeReadJson<T>(key: string): T | null {
  const storage = getStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function safeWriteJson(key: string, value: unknown): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {
    // Best-effort; quota / private mode failures are non-fatal.
  }
}

function safeRemove(key: string): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    // ignore
  }
}

function hasSafeModeQueryParam(): boolean {
  if (typeof window === 'undefined' || !window.location) return false;
  return hasSafeModeSearchParam(window.location.search);
}

export function isFactoryMode(): boolean {
  const storage = getStorage();
  if (!storage) return false;
  try {
    return storage.getItem(FACTORY_MODE_KEY) === '1';
  } catch {
    return false;
  }
}

export function isSafeMode(): boolean {
  if (isFactoryMode()) return true;
  if (hasSafeModeQueryParam()) return true;
  const storage = getStorage();
  if (!storage) return false;
  try {
    return storage.getItem(SAFE_MODE_KEY) === '1';
  } catch {
    return false;
  }
}

export function resolveRecoveryState(): RecoveryState {
  if (isFactoryMode()) return 'factory';
  if (isSafeMode()) return 'safe';
  return 'normal';
}

export function markCrashOnNextBoot(): void {
  currentBootSawCrash = true;
  // Write the raw string (not JSON-stringified) so the `=== '1'`
  // gate in `isSafeMode` matches. JSON.stringify('1') would emit
  // `'"1"'` which would never match.
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(SAFE_MODE_KEY, '1');
  } catch {
    // ignore — quota / SecurityError on private mode is non-fatal.
  }
}

export function clearSafeModeMark(): void {
  safeRemove(SAFE_MODE_KEY);
}

/**
 * In-memory fingerprint dedupe so the same crash counted by both the
 * React boundary's `componentDidCatch` AND the global `window.error`
 * listener doesn't bump the boot-loop counter twice. React StrictMode
 * re-throws render errors during the second-pass render, which can
 * dispatch a synthetic `error` event in addition to the boundary's
 * catch path. Without dedupe, three component crashes would escalate
 * to factory mode after only two unique events.
 */
const RECENT_CRASH_FINGERPRINTS = new Map<string, number>();
const FINGERPRINT_DEDUPE_MS = 50;

export function _resetCrashFingerprintsForTests(): void {
  RECENT_CRASH_FINGERPRINTS.clear();
  currentBootSawCrash = false;
  safeModeSessionActive = false;
  factoryModeSessionActive = false;
}

/**
 * True only while the current boot entered safe or factory recovery (latched via
 * `quarantineSessionSnapshot()` at startup) and has not yet been exited or
 * restored. Separate from the next-boot `lingua-safe-mode` marker so a later
 * crash mark during a normal session does not silently disable autosave.
 */
export function isSafeModeSessionActive(): boolean {
  return safeModeSessionActive;
}

/**
 * True while the current boot entered factory recovery (latched via
 * `quarantineSessionSnapshot()` at startup) and has not yet exited or restored.
 * Never reads live `localStorage` so a `recordCrash` threshold hit mid-session
 * does not mount `FactoryRecoveryNotice` before the next boot.
 */
export function isFactoryModeSessionActive(): boolean {
  return factoryModeSessionActive;
}

const safeModeSessionListeners = new Set<() => void>();

export function subscribeSafeModeSession(listener: () => void): () => void {
  safeModeSessionListeners.add(listener);
  return () => safeModeSessionListeners.delete(listener);
}

/**
 * Copy `lingua-session` to `lingua-session-quarantine` before any store write
 * can touch it during safe or factory recovery, and latch `safeModeSessionActive`
 * for this boot. Never overwrites an existing quarantine copy, so a second reload
 * in recovery preserves the original snapshot.
 */
export function quarantineSessionSnapshot(): boolean {
  const recoveryState = resolveRecoveryState();
  if (recoveryState === 'normal') return false;
  safeModeSessionActive = true;
  if (recoveryState === 'factory') {
    factoryModeSessionActive = true;
  }
  const storage = getStorage();
  if (!storage) return false;
  try {
    const existingQuarantine = storage.getItem(SESSION_QUARANTINE_KEY);
    if (existingQuarantine !== null) return true;
    const currentSession = storage.getItem(SESSION_STORAGE_KEY);
    if (currentSession === null) return false;
    storage.setItem(SESSION_QUARANTINE_KEY, currentSession);
    return true;
  } catch {
    return false;
  }
}

export function readQuarantinedSessionRaw(): string | null {
  const storage = getStorage();
  if (!storage) return null;
  try {
    return storage.getItem(SESSION_QUARANTINE_KEY);
  } catch {
    return null;
  }
}

export function hasQuarantinedSession(): boolean {
  return readQuarantinedSessionRaw() !== null;
}

/**
 * Release the safe-mode autosave latch and clear the quarantine/safe-mode
 * markers AFTER a session restore has succeeded.
 */
export function completeSafeModeSessionRestore(restoredRaw?: string | null): void {
  const storage = getStorage();
  if (restoredRaw && storage) {
    try {
      storage.setItem(SESSION_STORAGE_KEY, restoredRaw);
    } catch {
      // Best-effort; restored state is already live in memory.
    }
  }
  safeRemove(SESSION_QUARANTINE_KEY);
  safeRemove(SAFE_MODE_KEY);
  safeRemove(FACTORY_MODE_KEY);
  safeModeSessionActive = false;
  factoryModeSessionActive = false;
  try {
    const cleanUrl = withoutSafeModeQuery(window.location.href);
    if (cleanUrl !== window.location.href) window.history.replaceState(null, '', cleanUrl);
  } catch {
    // Opaque origins refuse replaceState.
  }
  applyRecoveryStateAttr('normal');
  for (const listener of safeModeSessionListeners) listener();
}

/**
 * Exit safe or factory recovery without restoring tabs right now. If
 * `lingua-session` is missing or empty while a quarantine backup exists, copy
 * the backup back into `lingua-session` so the next normal boot does not lose
 * the protected snapshot.
 */
export function exitSafeModeSession(): void {
  const storage = getStorage();
  if (storage) {
    try {
      const quarantined = storage.getItem(SESSION_QUARANTINE_KEY);
      const current = storage.getItem(SESSION_STORAGE_KEY);
      if (quarantined !== null && (current === null || current.trim().length === 0)) {
        storage.setItem(SESSION_STORAGE_KEY, quarantined);
      }
    } catch {
      // Ignore storage access/quota failures.
    }
  }
  safeModeSessionActive = false;
  factoryModeSessionActive = false;
  safeRemove(SAFE_MODE_KEY);
  safeRemove(FACTORY_MODE_KEY);
  safeRemove(SESSION_QUARANTINE_KEY);
  for (const listener of safeModeSessionListeners) listener();
}

/**
 * Benign browser layout notifications that fire on `window.error` without
 * indicating broken application state.
 */
export function isIgnorableGlobalError(error: unknown, message?: string): boolean {
  if (typeof message === 'string' && RESIZE_OBSERVER_LOOP_RE.test(message)) {
    return true;
  }
  if (error instanceof Error && RESIZE_OBSERVER_LOOP_RE.test(error.message)) {
    return true;
  }
  if (typeof error === 'string' && RESIZE_OBSERVER_LOOP_RE.test(error)) {
    return true;
  }
  return false;
}

/**
 * Record a global uncaught error from `window.error`. Unlike React error
 * boundaries (which immediately mark next boot for safe mode), a single
 * isolated async/event error only enters the rolling log; repeated failures
 * within the 60s window trigger safe mode (and three escalate to factory).
 */
export function recordGlobalError(
  error: unknown,
  now: number = Date.now()
): { escalatedToSafeMode: boolean; state: RecoveryState } {
  const state = recordCrash(now, buildCrashFingerprint(error));
  if (state === 'factory') {
    // Factory mode already supersedes safe mode; do not write an orphaned safe-mode mark.
    return { escalatedToSafeMode: false, state };
  }
  const log = safeReadJson<CrashLogEntry[]>(CRASH_LOG_KEY) ?? [];
  const cutoff = now - FACTORY_CRASH_WINDOW_MS;
  const recentCount = log.filter(entry => {
    const timestamp = typeof entry === 'number' ? entry : entry.timestamp;
    return Number.isFinite(timestamp) && timestamp >= cutoff;
  }).length;
  if (recentCount >= SAFE_MODE_GLOBAL_ERROR_THRESHOLD) {
    markCrashOnNextBoot();
    return { escalatedToSafeMode: true, state: resolveRecoveryState() };
  }
  return { escalatedToSafeMode: false, state };
}

/**
 * Record a crash in the rolling log. If `FACTORY_CRASH_THRESHOLD`
 * crashes have occurred within `FACTORY_CRASH_WINDOW_MS`, escalate
 * to factory mode. Returns the resulting state so the caller can
 * decide whether to also `markCrashOnNextBoot()`.
 *
 * `fingerprint` is optional. When provided, two `recordCrash` calls
 * with the same fingerprint within `FINGERPRINT_DEDUPE_MS` count as a
 * single crash for the boot-loop counter.
 */
export function recordCrash(
  now: number = Date.now(),
  fingerprint?: string,
  region?: string
): RecoveryState {
  currentBootSawCrash = true;
  if (fingerprint) {
    const last = RECENT_CRASH_FINGERPRINTS.get(fingerprint);
    if (last !== undefined && now - last < FINGERPRINT_DEDUPE_MS) {
      return resolveRecoveryState();
    }
    RECENT_CRASH_FINGERPRINTS.set(fingerprint, now);
    // Best-effort cleanup so the map doesn't grow unbounded over a
    // long session. Ten entries is plenty for the dedupe window.
    if (RECENT_CRASH_FINGERPRINTS.size > 10) {
      const cutoffStamp = now - FINGERPRINT_DEDUPE_MS;
      for (const [key, stamp] of RECENT_CRASH_FINGERPRINTS) {
        if (stamp < cutoffStamp) RECENT_CRASH_FINGERPRINTS.delete(key);
      }
    }
  }

  const log = safeReadJson<CrashLogEntry[]>(CRASH_LOG_KEY) ?? [];
  const cutoff = now - FACTORY_CRASH_WINDOW_MS;
  const recent = log.filter(entry => {
    const timestamp = typeof entry === 'number' ? entry : entry.timestamp;
    return Number.isFinite(timestamp) && timestamp >= cutoff;
  });
  recent.push(region ? { timestamp: now, region } : now);
  safeWriteJson(CRASH_LOG_KEY, recent);

  if (recent.length >= FACTORY_CRASH_THRESHOLD) {
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem(FACTORY_MODE_KEY, '1');
      } catch {
        // ignore
      }
    }
    return 'factory';
  }

  if (hasSafeModeQueryParam()) return 'safe';
  if (typeof localStorage !== 'undefined' && localStorage.getItem(SAFE_MODE_KEY) === '1') {
    return 'safe';
  }
  return 'normal';
}

/**
 * Build a deterministic-ish fingerprint for a thrown error so the
 * dedupe path above works for both the boundary and the global
 * listener. Caller-side helper; pure module so tests can call it
 * directly.
 */
export function buildCrashFingerprint(error: unknown): string {
  if (!(error instanceof Error)) {
    return `non-error:${typeof error === 'string' ? error.slice(0, 80) : 'unknown'}`;
  }
  const firstFrame = error.stack ? (error.stack.split('\n')[1] ?? '').trim() : '';
  return `${error.name}:${error.message.slice(0, 120)}:${firstFrame.slice(0, 200)}`;
}

/**
 * Wipe everything except keys in `PRESERVED_ON_FACTORY`. Called when
 * the user explicitly invokes "Reset to factory defaults" or when
 * the boot-loop counter trips automatically.
 */
export function applyFactoryReset(): void {
  if (typeof localStorage === 'undefined') return;
  const preserved: Array<[string, string]> = [];
  for (const key of PRESERVED_ON_FACTORY) {
    const value = localStorage.getItem(key);
    if (value !== null) preserved.push([key, value]);
  }
  try {
    localStorage.clear();
  } catch {
    // `clear()` can throw under quota pressure (Firefox
    // private mode, some WebKit builds). Fall through to per-key
    // removal AND skip the preserved keys directly so the license
    // survives even if the post-clear `setItem` re-write fails.
    for (let i = localStorage.length - 1; i >= 0; i -= 1) {
      const key = localStorage.key(i);
      if (key && !PRESERVED_ON_FACTORY.includes(key as (typeof PRESERVED_ON_FACTORY)[number])) {
        safeRemove(key);
      }
    }
  }
  for (const [key, value] of preserved) {
    try {
      localStorage.setItem(key, value);
    } catch {
      // ignore — preserved key is already in place if `clear()` threw
      // (we skipped it in the per-key fallback above).
    }
  }
}

/**
 * Clear the factory + safe-mode marks. Called once the renderer has
 * mounted cleanly past its first frame.
 */
export function clearRecoveryMarks(): void {
  safeRemove(SAFE_MODE_KEY);
  safeRemove(CRASH_LOG_KEY);
  safeRemove(FACTORY_MODE_KEY);
  currentBootSawCrash = false;
}

/**
 * Clear stale recovery marks once the current boot proves it can render
 * without recording a fresh crash. A previous crash should force the next
 * boot into safe mode, but it should not trap the user there forever.
 */
export function clearRecoveryMarksIfCurrentBootClean(): boolean {
  if (currentBootSawCrash) return false;
  clearRecoveryMarks();
  // Drop any orphaned quarantine left over from a previous safe-mode boot once a
  // normal boot finishes cleanly, so it can never shadow a newer session later.
  if (!safeModeSessionActive) {
    safeRemove(SESSION_QUARANTINE_KEY);
  }
  return true;
}

export function scheduleRecoveryMarksClear(delayMs: number = RECOVERY_MARK_CLEAR_DELAY_MS): void {
  if (typeof window === 'undefined') return;
  window.setTimeout(() => {
    if (clearRecoveryMarksIfCurrentBootClean()) {
      applyRecoveryStateAttr(resolveRecoveryState());
    }
  }, delayMs);
}

/**
 * Mirror the recovery state on `<html data-recovery-state="...">` so
 * tests + smokes can inspect without poking localStorage.
 */
export function applyRecoveryStateAttr(state: RecoveryState): void {
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.recoveryState = state;
}
