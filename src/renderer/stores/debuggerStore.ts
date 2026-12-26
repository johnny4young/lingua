import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { createSafeJSONStorage } from './persistence/safeLocalStorage';
import { createMigrate } from './persistence/migrationRegistry';
import { pauseDepth } from '../utils/debuggerStack';
import type { DebuggerExpressionFailure, DebuggerWatchResult } from '../../shared/debuggerExpressionErrors';
import type { UnassignedBinding } from '../../shared/scopeSnapshot';

/**
 * Debugger state machine store.
 *
 * # Purpose
 *
 * Source of truth for the active debug session, registered breakpoints
 * (per file), watch expressions (global), and the last call-stack frame
 * snapshot. The store is intentionally **runtime-agnostic** — it serves
 * the JS worker adapter plus desktop Python, Go, and Rust adapters while the
 * discriminated `runtime` field keeps presentation state protocol-neutral.
 *
 * # Persistence
 *
 * Lives in a dedicated localStorage key `lingua-debugger-state` (Vite
 * config `envDir` precedent so the persisted
 * blob never collides with `lingua-settings`). Persisted: `breakpoints`
 * + `watches`. NOT persisted: `session` (transient, dies on reload),
 * `pausedFrame` (only meaningful while paused).
 *
 * # Caps
 *
 * `MAX_BREAKPOINTS_GLOBAL = 100` with FIFO eviction of the
 * oldest-by-line breakpoint when the cap is hit. The cap is global
 * across all files so a misclick spam at the gutter cannot blow the
 * localStorage budget.
 *
 * # Concurrency
 *
 * The store is read both reactively (`useDebuggerStore(...)`) and
 * imperatively from event handlers (`useDebuggerStore.getState()`).
 * Every mutator returns a new state object so React subscribers
 * re-render correctly.
 *
 * Reference: `docs/DEBUGGER_ADR.md`.
 */

export const DEBUGGER_STORAGE_KEY = 'lingua-debugger-state';
export const MAX_BREAKPOINTS_GLOBAL = 100;
export const MAX_WATCHES = 20;
export const MAX_WATCH_EXPRESSION_LENGTH = 512;
export const MAX_BREAKPOINT_CONDITION_LENGTH = 512;
export const MAX_LOGPOINT_MESSAGE_LENGTH = 1_024;

export type DebuggerRuntime = 'js' | 'python' | 'go' | 'rust';
type PauseReason = 'user-breakpoint' | 'step' | 'exception';

export type BreakpointMode = 'pause' | 'conditional' | 'logpoint';

const NEXT_BREAKPOINT_MODE: Record<BreakpointMode, BreakpointMode> = {
  pause: 'conditional',
  conditional: 'logpoint',
  logpoint: 'pause',
};

interface Breakpoint {
  /** Tab id (matches `tabsStore.activeTabId`) — uniquely identifies the file. */
  tabId: string;
  /** 1-indexed line number in the user's source (NOT the instrumented JS). */
  line: number;
  /**
   * Optional predicate (conditional breakpoints). When set,
   * the worker evaluates the expression in the paused-frame closure
   * and only pauses if the result is truthy. Empty string === no
   * condition.
   */
  condition: string;
  /** Behavior at this line: pause, predicate-gated pause, or console-only log. */
  mode: BreakpointMode;
  /** Logpoint message with optional `{expression}` placeholders. */
  logMessage: string;
  /** Set to `false` to keep the gutter mark but skip the pause. */
  enabled: boolean;
}

interface CallStackFrame {
  /**
   * Display name of the function, or `<anonymous>` for nameless
   * function expressions. The worker computes this from
   * `Function.prototype.name`.
   */
  functionName: string;
  /** 1-indexed source line the frame is running: its call site of the frame above, or the paused line. */
  line: number;
  /** Where the function is declared, when the runtime reports it. */
  declarationLine?: number;
  /** JS: which call of this function on its caller's line it is, from 1. */
  callIndex?: number;
}

export interface PausedFrame {
  /** Tab the user paused in (selects the file gutter to highlight). */
  tabId: string;
  /** 1-indexed source line that triggered the pause. */
  line: number;
  /** Why the pause fired (per ADR §4 — feeds telemetry `reasonBucket`). */
  reason: PauseReason;
  /**
   * Locals + args at the paused frame, captured via the yield
   * closure thunk. Values are pre-serialized strings (worker can't
   * postMessage every JS value type — Functions, DOM nodes, etc.
   * stringify lossy here).
   */
  locals: Record<string, string>;
  /** Read-only call-stack snapshot, newest frame first. */
  callStack: CallStackFrame[];
  /** JS: every line the session ran so far, so the rail leaves code that never ran dotted. */
  reachedLines?: readonly number[];
  /** JS: the lines the paused frame's own invocation has started, except the paused one. */
  frameLines?: readonly number[];
  /** JS: the frame's `const`, `let` and `class` bindings its code has not declared yet. */
  unassigned?: readonly UnassignedBinding[];
  /**
   * Latest watch evaluations, keyed by the user-typed expression. Each
   * entry is `{ value, error }` (exactly one defined when evaluated)
   * OR `{ pending: true }` while the eval pass is not shipped —
   * a later change introduces predicate evaluation under a security review.
   */
  watchResults: Record<string, DebuggerWatchResult>;
  /** Invalid conditional expressions pause fail-safe and surface their reason. */
  conditionError?: DebuggerExpressionFailure;
}

/** Where and with which values a session last paused, so the next pause can show what changed. */
interface PauseSnapshot {
  tabId: string;
  line: number;
  locals: Record<string, string>;
  /** Watch values by expression; errors and pending results are left out. */
  watches: Record<string, string>;
  /** Calls deep, outermost frame 0. */
  depth: number;
  /** The paused function's name, so a sibling call at the same depth is not the same frame. */
  frame: string;
}

interface DebuggerSession {
  /** Which language adapter is attached. */
  runtime: DebuggerRuntime;
  /** Tab the session is bound to. */
  tabId: string;
  /** Wall-clock time the session attached, used for telemetry latency. */
  attachedAt: number;
  /** JS/TS: user-source lines that stayed synchronous in this debug session. */
  nonPromotedLines?: readonly number[];
}

export interface WatchExpression {
  /** Stable id for React keys + delete actions. */
  id: string;
  /** Raw user-typed expression — never trusted, always evaluated in
   * the paused closure (no eval if no pause). */
  expression: string;
}

export interface DebuggerState {
  /** All breakpoints, flat (cross-tab). Indexed by `${tabId}:${line}`. */
  breakpoints: Record<string, Breakpoint>;
  /** Order of insertion for FIFO eviction at the cap. */
  breakpointOrder: string[];
  /** Watch expressions — global; same set evaluates against every pause. */
  watches: WatchExpression[];

  // Session state — NOT persisted.
  session: DebuggerSession | null;
  pausedFrame: PausedFrame | null;
  /** The pause before the current one in this session, in the same tab. */
  previousPause: PauseSnapshot | null;
  /** The latest pause, kept while execution runs to the next one. */
  lastPause: PauseSnapshot | null;
  /** Pauses per `${tabId}:${line}` this session, any reason. */
  pauseVisits: Record<string, number>;
  /** Breakpoint pauses per `${tabId}:${line}` this session. */
  breakpointHits: Record<string, number>;
  /** Transient per-tab breakpoint lines skipped because their function stayed sync; survives detach until the next Debug run. */
  skippedSyncBreakpoints: Record<string, number[]>;
  /** Whether paused values show the value they replaced; session-only, on by default. */
  showPauseChanges: boolean;

  // Mutators — breakpoints
  toggleBreakpoint: (tabId: string, line: number) => void;
  setBreakpointMode: (tabId: string, line: number, mode: BreakpointMode) => void;
  /** Alt-click in the gutter: adds a conditional breakpoint, or moves to the next mode. */
  cycleBreakpointMode: (tabId: string, line: number) => void;
  setBreakpointCondition: (tabId: string, line: number, condition: string) => void;
  setBreakpointLogMessage: (tabId: string, line: number, message: string) => void;
  setBreakpointEnabled: (tabId: string, line: number, enabled: boolean) => void;
  /**
   * batch-update `enabled` on every breakpoint.
   * Used by the Debugger panel's Disable all / Enable all control: a
   * single mutator avoids tearing UI re-render across 100 individual calls.
   */
  setAllBreakpointsEnabled: (enabled: boolean, tabId?: string) => void;
  clearAllBreakpoints: (tabId?: string) => void;
  breakpointsForTab: (tabId: string) => Breakpoint[];

  // Mutators — session lifecycle
  attachSession: (session: DebuggerSession) => void;
  detachSession: () => void;
  setPausedFrame: (frame: PausedFrame | null) => void;
  setSkippedSyncBreakpoints: (tabId: string, lines: number[]) => void;

  // Mutators — watches
  addWatch: (expression: string) => void;
  removeWatch: (id: string) => void;
  updateWatchResults: (
    results: Record<string, { value?: string; error?: string; pending?: boolean }>
  ) => void;

  setShowPauseChanges: (show: boolean) => void;
}

/** The previous pause when its values can be compared with the one on screen: changes on, same function. */
export function comparablePreviousPause(state: DebuggerState): PauseSnapshot | null {
  const { previousPause, lastPause, showPauseChanges } = state;
  return showPauseChanges && previousPause && lastPause && previousPause.frame === lastPause.frame ? previousPause : null;
}

/**
 * Enabled breakpoint lines in `tabId` that fall inside non-promoted sync bodies,
 * combining the last Debug run's skipped lines with any live session's `nonPromotedLines`.
 */
export function skippedSyncBreakpointsForTab(
  state: Pick<DebuggerState, 'breakpoints' | 'session' | 'skippedSyncBreakpoints'>,
  tabId: string | null
): number[] {
  if (!tabId) return [];
  const candidateLines = new Set<number>(state.skippedSyncBreakpoints[tabId] ?? []);
  if (state.session?.tabId === tabId && state.session.nonPromotedLines) {
    for (const line of state.session.nonPromotedLines) {
      if (isPositiveLine(line)) candidateLines.add(line);
    }
  }
  if (candidateLines.size === 0) return [];
  const matched: number[] = [];
  for (const bp of Object.values(state.breakpoints)) {
    if (bp.tabId === tabId && bp.enabled && candidateLines.has(bp.line)) {
      matched.push(bp.line);
    }
  }
  return matched.sort((a, b) => a - b);
}

export function bpKey(tabId: string, line: number): string {
  return `${tabId}:${line}`;
}

function isPositiveLine(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function pruneSkippedSyncLines(
  skipped: Record<string, number[]>,
  removed: ReadonlyArray<{ tabId: string; line: number }>
): Record<string, number[]> {
  let next = skipped;
  for (const { tabId, line } of removed) {
    const existing = next[tabId];
    if (!existing || !existing.includes(line)) continue;
    if (next === skipped) next = { ...skipped };
    const filtered = existing.filter((item) => item !== line);
    if (filtered.length > 0) {
      next[tabId] = filtered;
    } else {
      delete next[tabId];
    }
  }
  return next;
}

function isBreakpointMode(value: unknown): value is BreakpointMode {
  return value === 'pause' || value === 'conditional' || value === 'logpoint';
}

function sanitizeBreakpoints(
  value: unknown,
  rawOrder: unknown
): Pick<DebuggerState, 'breakpoints' | 'breakpointOrder'> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { breakpoints: {}, breakpointOrder: [] };
  }

  const breakpoints: Record<string, Breakpoint> = {};
  for (const raw of Object.values(value as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const candidate = raw as Partial<Breakpoint>;
    if (typeof candidate.tabId !== 'string' || candidate.tabId.length === 0) continue;
    if (!isPositiveLine(candidate.line)) continue;
    const condition =
      typeof candidate.condition === 'string'
        ? candidate.condition.slice(0, MAX_BREAKPOINT_CONDITION_LENGTH)
        : '';
    const logMessage =
      typeof candidate.logMessage === 'string'
        ? candidate.logMessage.slice(0, MAX_LOGPOINT_MESSAGE_LENGTH)
        : '';
    breakpoints[bpKey(candidate.tabId, candidate.line)] = {
      tabId: candidate.tabId,
      line: candidate.line,
      condition,
      mode: isBreakpointMode(candidate.mode)
        ? candidate.mode
        : condition.trim()
          ? 'conditional'
          : 'pause',
      logMessage,
      enabled: candidate.enabled !== false,
    };
  }

  const order: string[] = [];
  const seen = new Set<string>();
  if (Array.isArray(rawOrder)) {
    for (const key of rawOrder) {
      if (typeof key !== 'string') continue;
      if (!breakpoints[key] || seen.has(key)) continue;
      order.push(key);
      seen.add(key);
    }
  }
  for (const key of Object.keys(breakpoints)) {
    if (seen.has(key)) continue;
    order.push(key);
    seen.add(key);
  }
  while (order.length > MAX_BREAKPOINTS_GLOBAL) {
    const oldest = order.shift();
    if (oldest) delete breakpoints[oldest];
  }

  return { breakpoints, breakpointOrder: order };
}

function sanitizeWatches(value: unknown): WatchExpression[] {
  if (!Array.isArray(value)) return [];
  const watches: WatchExpression[] = [];
  const seenExpressions = new Set<string>();
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const candidate = raw as Partial<WatchExpression>;
    if (typeof candidate.id !== 'string' || candidate.id.length === 0) continue;
    if (typeof candidate.expression !== 'string') continue;
    const expression = candidate.expression.trim().slice(0, MAX_WATCH_EXPRESSION_LENGTH);
    if (!expression || seenExpressions.has(expression)) continue;
    watches.push({ id: candidate.id, expression });
    seenExpressions.add(expression);
    if (watches.length >= MAX_WATCHES) break;
  }
  return watches;
}

const EMPTY_SESSION_STATE = {
  pausedFrame: null,
  previousPause: null,
  lastPause: null,
  pauseVisits: {},
  breakpointHits: {},
} satisfies Partial<DebuggerState>;

function watchValues(results: PausedFrame['watchResults']): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [expression, result] of Object.entries(results)) {
    if (result.value !== undefined && result.error === undefined) values[expression] = result.value;
  }
  return values;
}

let monotonicWatchId = 0;
function nextWatchId(): string {
  monotonicWatchId += 1;
  return `watch-${Date.now()}-${monotonicWatchId}`;
}

export const useDebuggerStore = create<DebuggerState>()(
  persist(
    (set, get) => ({
      breakpoints: {},
      breakpointOrder: [],
      watches: [],
      session: null,
      pausedFrame: null,
      previousPause: null,
      lastPause: null,
      pauseVisits: {},
      breakpointHits: {},
      skippedSyncBreakpoints: {},
      showPauseChanges: true,

      toggleBreakpoint: (tabId, line) => {
        if (typeof tabId !== 'string' || tabId.length === 0 || !isPositiveLine(line)) {
          return;
        }
        set((state) => {
          const key = bpKey(tabId, line);
          if (state.breakpoints[key]) {
            // Remove
            const next = { ...state.breakpoints };
            delete next[key];
            return {
              breakpoints: next,
              breakpointOrder: state.breakpointOrder.filter((k) => k !== key),
              skippedSyncBreakpoints: pruneSkippedSyncLines(state.skippedSyncBreakpoints, [{ tabId, line }]),
            };
          }
          // Add — enforce the global cap with FIFO eviction.
          const breakpoints = { ...state.breakpoints };
          const order = [...state.breakpointOrder];
          const evicted: Array<{ tabId: string; line: number }> = [];
          while (order.length >= MAX_BREAKPOINTS_GLOBAL) {
            const oldest = order.shift();
            if (oldest) {
              const bp = breakpoints[oldest];
              if (bp) evicted.push({ tabId: bp.tabId, line: bp.line });
              delete breakpoints[oldest];
            }
          }
          breakpoints[key] = {
            tabId,
            line,
            condition: '',
            mode: 'pause',
            logMessage: '',
            enabled: true,
          };
          order.push(key);
          return {
            breakpoints,
            breakpointOrder: order,
            skippedSyncBreakpoints: pruneSkippedSyncLines(state.skippedSyncBreakpoints, evicted),
          };
        });
      },

      setBreakpointCondition: (tabId, line, condition) => {
        if (typeof tabId !== 'string' || tabId.length === 0 || !isPositiveLine(line)) {
          return;
        }
        set((state) => {
          const key = bpKey(tabId, line);
          const existing = state.breakpoints[key];
          if (!existing) return state;
          return {
            breakpoints: {
              ...state.breakpoints,
              [key]: {
                ...existing,
                mode: 'conditional',
                condition: condition.slice(0, MAX_BREAKPOINT_CONDITION_LENGTH),
              },
            },
          };
        });
      },

      setBreakpointMode: (tabId, line, mode) => {
        if (
          typeof tabId !== 'string' ||
          tabId.length === 0 ||
          !isPositiveLine(line) ||
          !isBreakpointMode(mode)
        ) {
          return;
        }
        set((state) => {
          const key = bpKey(tabId, line);
          const existing = state.breakpoints[key];
          if (!existing || existing.mode === mode) return state;
          return {
            breakpoints: {
              ...state.breakpoints,
              [key]: { ...existing, mode },
            },
          };
        });
      },

      cycleBreakpointMode: (tabId, line) => {
        const existing = get().breakpoints[bpKey(tabId, line)];
        if (!existing) {
          get().toggleBreakpoint(tabId, line);
          get().setBreakpointMode(tabId, line, 'conditional');
          return;
        }
        get().setBreakpointMode(tabId, line, NEXT_BREAKPOINT_MODE[existing.mode]);
      },

      setBreakpointLogMessage: (tabId, line, message) => {
        if (typeof tabId !== 'string' || tabId.length === 0 || !isPositiveLine(line)) {
          return;
        }
        set((state) => {
          const key = bpKey(tabId, line);
          const existing = state.breakpoints[key];
          if (!existing) return state;
          return {
            breakpoints: {
              ...state.breakpoints,
              [key]: {
                ...existing,
                mode: 'logpoint',
                logMessage: message.slice(0, MAX_LOGPOINT_MESSAGE_LENGTH),
              },
            },
          };
        });
      },

      setBreakpointEnabled: (tabId, line, enabled) => {
        if (typeof tabId !== 'string' || tabId.length === 0 || !isPositiveLine(line)) {
          return;
        }
        set((state) => {
          const key = bpKey(tabId, line);
          const existing = state.breakpoints[key];
          if (!existing) return state;
          return {
            breakpoints: {
              ...state.breakpoints,
              [key]: { ...existing, enabled },
            },
          };
        });
      },

      clearAllBreakpoints: (tabId) => {
        if (!tabId) {
          set({ breakpoints: {}, breakpointOrder: [], skippedSyncBreakpoints: {} });
          return;
        }
        set((state) => {
          const next: Record<string, Breakpoint> = {};
          let changed = false;
          for (const [key, bp] of Object.entries(state.breakpoints)) {
            if (bp.tabId === tabId) {
              changed = true;
              continue;
            }
            next[key] = bp;
          }
          const hadSkipped = tabId in state.skippedSyncBreakpoints;
          if (!changed && !hadSkipped) return state;
          const nextSkipped = hadSkipped ? { ...state.skippedSyncBreakpoints } : state.skippedSyncBreakpoints;
          if (hadSkipped) delete nextSkipped[tabId];
          return {
            breakpoints: next,
            breakpointOrder: state.breakpointOrder.filter((key) => key in next),
            skippedSyncBreakpoints: nextSkipped,
          };
        });
      },

      setAllBreakpointsEnabled: (enabled, tabId) => {
        set((state) => {
          const next: Record<string, Breakpoint> = {};
          let changed = false;
          for (const [key, bp] of Object.entries(state.breakpoints)) {
            if ((tabId && bp.tabId !== tabId) || bp.enabled === enabled) {
              next[key] = bp;
              continue;
            }
            next[key] = { ...bp, enabled };
            changed = true;
          }
          if (!changed) return state;
          return { breakpoints: next };
        });
      },

      breakpointsForTab: (tabId) => {
        const all = get().breakpoints;
        const out: Breakpoint[] = [];
        for (const bp of Object.values(all)) {
          if (bp.tabId === tabId) out.push(bp);
        }
        return out;
      },

      attachSession: (session) => {
        set({ session, ...EMPTY_SESSION_STATE });
      },

      detachSession: () => {
        set((state) => {
          const session = state.session;
          if (!session?.nonPromotedLines?.length) {
            return { session: null, ...EMPTY_SESSION_STATE };
          }
          const nonPromotedSet = new Set(session.nonPromotedLines.filter(isPositiveLine));
          const persisted = new Set<number>();
          for (const bp of Object.values(state.breakpoints)) {
            if (bp.tabId === session.tabId && nonPromotedSet.has(bp.line)) {
              persisted.add(bp.line);
            }
          }
          const normalized = [...persisted].sort((a, b) => a - b);
          const nextSkipped = { ...state.skippedSyncBreakpoints };
          if (normalized.length > 0) {
            nextSkipped[session.tabId] = normalized;
          } else {
            delete nextSkipped[session.tabId];
          }
          return {
            session: null,
            ...EMPTY_SESSION_STATE,
            skippedSyncBreakpoints: nextSkipped,
          };
        });
      },

      setSkippedSyncBreakpoints: (tabId, lines) => {
        if (typeof tabId !== 'string' || tabId.length === 0) return;
        const normalized = [...new Set(lines.filter(isPositiveLine))].sort((a, b) => a - b);
        set((state) => {
          const prev = state.skippedSyncBreakpoints[tabId];
          if (normalized.length === 0) {
            if (!prev) return state;
            const next = { ...state.skippedSyncBreakpoints };
            delete next[tabId];
            return { skippedSyncBreakpoints: next };
          }
          if (prev && prev.length === normalized.length && prev.every((v, i) => v === normalized[i])) {
            return state;
          }
          return {
            skippedSyncBreakpoints: {
              ...state.skippedSyncBreakpoints,
              [tabId]: normalized,
            },
          };
        });
      },

      setPausedFrame: (frame) => {
        if (!frame) {
          set({ pausedFrame: null });
          return;
        }
        set((state) => {
          const snapshot: PauseSnapshot = {
            tabId: frame.tabId,
            line: frame.line,
            locals: frame.locals,
            watches: watchValues(frame.watchResults),
            depth: pauseDepth(frame.callStack),
            frame: frame.callStack[0]?.functionName ?? '',
          };
          // A refresh of the pause on screen (a watch sync) keeps the pause it is compared with.
          const current = state.pausedFrame;
          if (current && current.tabId === frame.tabId && current.line === frame.line) {
            return { pausedFrame: frame, lastPause: snapshot };
          }
          const key = bpKey(frame.tabId, frame.line);
          return {
            pausedFrame: frame,
            previousPause: state.lastPause?.tabId === frame.tabId ? state.lastPause : null,
            lastPause: snapshot,
            pauseVisits: { ...state.pauseVisits, [key]: (state.pauseVisits[key] ?? 0) + 1 },
            ...(frame.reason === 'user-breakpoint'
              ? { breakpointHits: { ...state.breakpointHits, [key]: (state.breakpointHits[key] ?? 0) + 1 } }
              : {}),
          };
        });
      },

      addWatch: (expression) => {
        set((state) => {
          if (state.watches.length >= MAX_WATCHES) return state;
          const trimmed = expression.trim().slice(0, MAX_WATCH_EXPRESSION_LENGTH);
          if (!trimmed) return state;
          // Dedupe — same expression doesn't add twice.
          if (state.watches.some((w) => w.expression === trimmed)) return state;
          return {
            watches: [...state.watches, { id: nextWatchId(), expression: trimmed }],
          };
        });
      },

      removeWatch: (id) => {
        set((state) => ({
          watches: state.watches.filter((w) => w.id !== id),
        }));
      },

      updateWatchResults: (results) => {
        set((state) => {
          if (!state.pausedFrame) return state;
          return {
            pausedFrame: { ...state.pausedFrame, watchResults: results },
            ...(state.lastPause ? { lastPause: { ...state.lastPause, watches: watchValues(results) } } : {}),
          };
        });
      },

      setShowPauseChanges: (show) => {
        set({ showPauseChanges: show });
      },
    }),
    {
      name: DEBUGGER_STORAGE_KEY,
      version: 2,
      migrate: createMigrate(DEBUGGER_STORAGE_KEY),
      storage: createSafeJSONStorage(),
      // Only persist breakpoints + watches. Session +
      // pausedFrame are transient (rebooting the renderer always
      // detaches; a stale paused frame would be incoherent).
      partialize: (state) => ({
        breakpoints: state.breakpoints,
        breakpointOrder: state.breakpointOrder,
        watches: state.watches,
      }),
      merge: (persisted, current) => {
        if (!persisted || typeof persisted !== 'object') return current;
        const candidate = persisted as Partial<DebuggerState>;
        const { breakpoints, breakpointOrder } = sanitizeBreakpoints(
          candidate.breakpoints,
          candidate.breakpointOrder
        );
        const watches = sanitizeWatches(candidate.watches);
        return {
          ...current,
          breakpoints,
          breakpointOrder,
          watches,
        };
      },
    }
  )
);
