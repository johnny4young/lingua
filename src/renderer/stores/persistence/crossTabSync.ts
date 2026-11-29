import type { PersistOptions } from 'zustand/middleware';

interface CrossTabStore<S, P> {
  getState: () => S;
  /** Absent when storage is blocked: zustand then creates the store without it. */
  persist?: {
    getOptions: () => Partial<PersistOptions<S, P>>;
    setOptions: (options: Partial<PersistOptions<S, P>>) => void;
    rehydrate: () => Promise<void> | void;
  };
}

interface CrossTabOptions<S> {
  /** The persisted fields as a fresh install has them; a removed key resets to these. */
  defaults: () => Partial<S>;
  /** Fields that belong to this tab, resolved against what the other tab stored. */
  keepLocal?: (next: S, live: S) => Partial<S>;
  /**
   * Called right before/after a synchronous localStorage cross-tab rehydration
   * so observers avoid writing rehydrated rows back to external stores.
   */
  onSyncStart?: () => void;
  onSyncEnd?: () => void;
}

/**
 * Re-read a persisted store when another tab changes it, or when this page comes
 * back from the back/forward cache, where it received no `storage` events.
 * Without this a tab's next write restores whatever another tab changed or cleared.
 * Reads storage instead of `event.newValue`, which a later write may have
 * replaced. Skips other schema versions: zustand writes back after any version
 * mismatch, so two bundles would rewrite each other forever.
 *
 * Call it right after `create()`. localStorage hydrates synchronously there, so
 * boot and migrations keep the store's own `merge`; only later rehydrates use the
 * one installed here. It never calls `setState`, which would write.
 *
 * zustand writes on every `set`, even one that changes nothing stored, and each
 * write carries this tab's own fields. So a tab writes only when its stored fields
 * differ from what it last read or wrote.
 */
const DETACHERS_KEY = Symbol.for('lingua.crossTabSync.detachers');

function replaceDetacher(name: string, detach: () => void): void {
  const host = window as unknown as Record<symbol, Map<string, () => void> | undefined>;
  const map = (host[DETACHERS_KEY] ??= new Map<string, () => void>());
  map.get(name)?.();
  map.set(name, detach);
}

export function attachCrossTabSync<S, P>(
  store: CrossTabStore<S, P>,
  { defaults, keepLocal, onSyncStart, onSyncEnd }: CrossTabOptions<S>
): void {
  const { persist } = store;
  if (!persist || typeof window === 'undefined') return;
  const { name, version, merge, partialize, storage } = persist.getOptions() as Required<
    PersistOptions<S, P>
  >;
  let lastSeen = JSON.stringify(partialize(store.getState()));
  const seen = (state: S): S => {
    lastSeen = JSON.stringify(partialize(state));
    return state;
  };
  persist.setOptions({
    merge: (stored, live) => {
      if (stored === undefined) return seen(merge(undefined, { ...live, ...defaults() }));
      const next = merge(stored, live);
      return seen(keepLocal ? { ...next, ...keepLocal(next, live) } : next);
    },
    storage: {
      ...storage,
      setItem: (key, value) => {
        const next = JSON.stringify(value.state);
        if (next === lastSeen) return;
        const written = storage.setItem(key, value);
        lastSeen = next;
        return written;
      },
    },
  });
  const sync = () => {
    try {
      const raw = window.localStorage.getItem(name);
      if (raw === null || JSON.parse(raw)?.version === version) {
        onSyncStart?.();
        let finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          onSyncEnd?.();
        };
        try {
          const result = persist.rehydrate();
          if (result && typeof (result as PromiseLike<void>).then === 'function') {
            const chained = (result as PromiseLike<void>).then(finish, finish) as Promise<void> | undefined;
            if (chained && typeof chained.catch === 'function') void chained.catch(finish);
          } else {
            finish();
          }
        } catch (error) {
          finish();
          throw error;
        }
      }
    } catch {
      // Unreadable value: keep the live copy.
    }
  };
  const onStorage = (event: StorageEvent) => {
    // A null key means `localStorage.clear()`.
    if (event.key === name || event.key === null) sync();
  };
  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted) sync();
  };
  window.addEventListener('storage', onStorage);
  window.addEventListener('pageshow', onPageShow);
  // Replace any prior listener registered for the same key (HMR / test module resets).
  replaceDetacher(name, () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener('pageshow', onPageShow);
  });
}
