import type {
  DebuggerBreakpointPayload,
  DebuggerControlMessage,
} from '../runtime/debuggerWorkerBridge';
import type { LiveLoopSpan } from '../../shared/liveRun';
import type { NetworkDecisionMessage, NetworkRunPolicy } from '../../shared/networkPolicy';

export interface JsWorkerExecuteMessage {
  type: 'execute';
  runId: string;
  code: string;
  resultTruncationMarker?: string;
  debug?: boolean;
  /** Record run: post a `timeline` of every step before `done`. */
  record?: boolean;
  breakpoints?: DebuggerBreakpointPayload[];
  watches?: string[];
  /** Character-accurate maps, newest transform first. */
  sourceMaps?: string[];
  sourceLineCount?: number;
  /**
   * False disables console-origin stack capture
   * so the worker does not attach `line` / `payload.origin` metadata
   * when the Settings master toggle is off.
   */
  sourceMappingEnabled?: boolean;
  /**
   * pre-set stdin buffer for `prompt()` /
   * `readline()`. Newline-delimited. Empty / undefined leaves the
   * native worker behavior in place (worker has no `prompt`, so
   * calls throw `ReferenceError`).
   */
  stdin?: string;
  /** Read past the end of `stdin` stops the run with a `stdin-request` reply. */
  askStdin?: boolean;
  /**
   * When `true`, capture the post-execute global
   * scope and emit a `'scope-snapshot'` reply before `done`. The
   * runner sets this when the user has the variable inspector
   * toggle on for the active tab (or wants the data eagerly
   * available so the toggle lights up); skipping the capture keeps
   * the hot path cheap when the inspector is off.
   */
  captureScope?: boolean;
  /**
   * Recursion depth for the scope walker.
   * Defaults to `DEFAULT_SCOPE_DEPTH` (1). `MAX_SCOPE_DEPTH` (4)
   * is the runner-side cap.
   */
  scopeDepth?: number;
  /**
   * Language id stamped on the snapshot. Lets the
   * shared JS worker emit `'typescript'` when invoked by the TS
   * runner.
   */
  scopeLanguage?: string;
  /**
   * When `true`, post the structured return value on the `'result'` reply
   * (`structured` field) in place of the display string, so the notebook
   * runner round-trips `{ stdout, stderr, sessionDelta }` losslessly
   * instead of parsing the truncated display string. Snapshotted via
   * `safeJsWorkerStructuredResult`, which shares each value
   * whole or leaves it out.
   */
  captureStructuredResult?: boolean;
  /** Values the source reads as `__lingua_inputs`; structured clone keeps their types. */
  structuredInputs?: Readonly<Record<string, unknown>>;
  /** Network policy for this run; absent means unrestricted. */
  network?: NetworkRunPolicy;
  /** Post `live-line` snapshots; the source carries live probes and `loops[id]` is each loop's header and body end. */
  live?: { loops: LiveLoopSpan[] };
}

/**
 * Every message the JS/TS worker can receive. `execute` starts
 * a run; the debugger-control variants (`resume` / `step` /
 * `set-breakpoints`) reuse the SAME union the sender posts
 * (`DebuggerControlMessage` from `debuggerWorkerBridge`). Asserted once
 * at the message boundary so the handler narrows by `type` with no
 * per-branch casts, and an exhaustiveness `never` check flags any new
 * inbound variant that lacks a handler.
 */
export type JsWorkerInboundMessage =
  | JsWorkerExecuteMessage
  | DebuggerControlMessage
  | NetworkDecisionMessage;
