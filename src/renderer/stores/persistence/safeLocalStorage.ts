import { createJSONStorage, type StateStorage } from 'zustand/middleware';

function getLocalStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/**
 * Quota- and privacy-safe `localStorage` adapter for Zustand `persist`.
 *
 * Swallows `QuotaExceededError` / `SecurityError` (including opaque-origin
 * `window.localStorage` getter throws) so a large snapshot write cannot escape
 * as an uncaught global error and trigger safe mode.
 */
export const safeLocalStorage: StateStorage = {
  getItem: (name) => {
    try {
      return getLocalStorage()?.getItem(name) ?? null;
    } catch {
      return null;
    }
  },
  setItem: (name, value) => {
    try {
      getLocalStorage()?.setItem(name, value);
    } catch {
      // Best-effort — quota / private-mode storage errors must not crash the shell.
    }
  },
  removeItem: (name) => {
    try {
      getLocalStorage()?.removeItem(name);
    } catch {
      // Ignore storage access errors.
    }
  },
};

export function createSafeJSONStorage<S = unknown>() {
  return createJSONStorage<S>(() => safeLocalStorage);
}
