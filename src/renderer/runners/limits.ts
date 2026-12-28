/**
 * Shared resource limits + truncation helpers for the
 * JavaScript / TypeScript / Python runners.
 *
 * The runner stack used to rely on a `setTimeout` scheduled INSIDE the
 * worker as the only line of defense against runaway code. A
 * CPU-bound `while (true) {}` body never yields the worker's event
 * loop, so the timer never fires and the UI hangs until the user
 * clicks Stop.
 *
 * The kill timer lives on the parent renderer thread (the only
 * thread still responsive when the worker is wedged) and adds these
 * caps so a non-infinite-but-busy run cannot flood the IPC channel,
 * the console panel, or the result panel.
 *
 * Caps are intentionally per-run and per-payload, not per-second:
 * we drop late entries past the budget rather than throttle, which
 * keeps the implementation deterministic and easy to reason about.
 */
import { truncateUtf8WithMarker } from '../../shared/utf8';
import {
  defaultRuntimeTimeoutPreset,
  isRuntimeTimeoutPreset,
  isRuntimeTimeoutSupportedLanguage,
  presetToMs,
  type RuntimeTimeoutPreset,
} from '../../shared/runtimeTimeoutPresets';
import type { ConsoleOutput, ExecutionError, ExecutionResult } from '../types/execution';
import { progressIdOf } from '../../shared/richOutput';
import { buildProgressPayload } from '../../shared/richDisplay';
import { MAX_CONSOLE_ENTRIES, MAX_MAGIC_COMMENT_ENTRIES } from '../../shared/runnerLimits';

export { MAX_CONSOLE_ENTRIES, MAX_MAGIC_COMMENT_ENTRIES };

/** Aggregate cap on stderr text bytes (UTF-16 code units). */
export const MAX_STDERR_BYTES = 256 * 1024;

/** Cap on serialized result + magic-comment payloads. */
export const MAX_RESULT_BYTES = 64 * 1024;

/**
 * Translation lookup the renderer modules already use. Tests and
 * fixtures pass a stub directly so the helpers stay decoupled from
 * the i18n runtime.
 */
export type TranslateFn = (key: string, options?: Record<string, unknown>) => string;

/**
 * Append `output` to `entries` unless the per-stream cap has already
 * been reached. The first dropped entry is replaced with a
 * synthetic console entry carrying the localized truncation notice
 * so the user sees exactly when output was clipped; further drops
 * are silent. Returns the updated `dropped` counter so callers can
 * report a final tally if desired.
 *
 * The notice copy is intentionally count-agnostic: at the moment we
 * push it, zero further entries have been dropped (this IS the
 * first drop). Streaming an updated count later would mean
 * mutating an already-rendered console entry, which the renderer
 * does not support, so the marker stays a binary signal.
 */
export function appendCappedConsole(
  entries: ConsoleOutput[],
  output: ConsoleOutput,
  dropped: number,
  t: TranslateFn
): number {
  if (entries.length < MAX_CONSOLE_ENTRIES) {
    entries.push(output);
    return dropped;
  }
  if (dropped === 0) {
    entries[MAX_CONSOLE_ENTRIES - 1] = {
      ...(output.captureOrder !== undefined ? { captureOrder: output.captureOrder } : {}),
      type: 'warn',
      args: [t('runner.truncated.console')],
    };
  }
  return dropped + 1;
}

/**
 * Replace `stderr` once its aggregate byte length passes
 * `MAX_STDERR_BYTES` with a single localized truncation marker.
 * Mutates the array in place and returns whether a truncation
 * happened so callers can avoid further appends.
 */
export function capStderrIfOverflowing(
  stderr: ConsoleOutput[],
  t: TranslateFn
): boolean {
  let total = 0;
  for (const entry of stderr) {
    for (const arg of entry.args) total += arg.length;
    if (total > MAX_STDERR_BYTES) break;
  }
  if (total <= MAX_STDERR_BYTES) return false;
  const captureOrder = stderr.at(-1)?.captureOrder;
  stderr.length = 0;
  stderr.push({ type: 'error', args: [t('runner.truncated.stderr')],
    ...(captureOrder !== undefined ? { captureOrder } : {}),
  });
  return true;
}

/** Per-run cap bookkeeping for a runner that streams output live. */
export interface ConsoleCapState {
  droppedStdout: number;
  droppedStderr: number;
  stderrByteTruncated: boolean;
}

export function createConsoleCapState(): ConsoleCapState {
  return { droppedStdout: 0, droppedStderr: 0, stderrByteTruncated: false };
}

/**
 * Re-checks a progress payload from a worker, which user code can reach: it is
 * rebuilt with its caps, and one whose bar does not belong to this run loses
 * its payload, so it can never redraw another run's row.
 */
export function sanitizeProgressOutput(output: ConsoleOutput, runId: string): ConsoleOutput {
  const raw = output.payload?.[0] as { kind?: unknown; id?: unknown; label?: unknown; value?: unknown; text?: unknown } | undefined;
  if (raw?.kind !== 'progress') return output;
  if (typeof raw.id !== 'string' || !raw.id.startsWith(`${runId}:`)) return { type: output.type, args: output.args, ...(output.line ? { line: output.line } : {}) };
  return { ...output, payload: [buildProgressPayload(raw.id, raw.label, raw.value, raw.text)] };
}

/**
 * A progress update replaces its bar's earlier output, keeping that output's
 * capture order, instead of adding a row; returns the stored output, or null
 * when `output` is not an update of a bar already in `entries`.
 */
export function replaceProgressOutput(entries: ConsoleOutput[], output: ConsoleOutput): ConsoleOutput | null {
  const id = progressIdOf(output.payload);
  if (id === null) return null;
  const at = entries.findIndex(entry => progressIdOf(entry.payload) === id);
  if (at < 0) return null;
  const stored = { ...output, captureOrder: entries[at]!.captureOrder };
  entries[at] = stored;
  return stored;
}

/**
 * Append `output` to its stream under the per-run caps and return what the
 * live console should receive: the entry when kept, the truncation marker the
 * first time a cap trips, and null once the stream is capped. Streaming only
 * that keeps the live console bounded by the same caps as the final result.
 */
export function appendCappedOutput(
  collected: { stdout: ConsoleOutput[]; stderr: ConsoleOutput[] },
  state: ConsoleCapState,
  output: ConsoleOutput,
  toStderr: boolean,
  t: TranslateFn
): ConsoleOutput | null {
  if (!toStderr) {
    const before = state.droppedStdout;
    state.droppedStdout = appendCappedConsole(collected.stdout, output, before, t);
    return liveEntry(collected.stdout, output, before, state.droppedStdout);
  }
  if (state.stderrByteTruncated) return null;
  const before = state.droppedStderr;
  state.droppedStderr = appendCappedConsole(collected.stderr, output, before, t);
  state.stderrByteTruncated = capStderrIfOverflowing(collected.stderr, t);
  if (state.stderrByteTruncated) return collected.stderr[0] ?? null;
  return liveEntry(collected.stderr, output, before, state.droppedStderr);
}

function liveEntry(
  entries: ConsoleOutput[],
  output: ConsoleOutput,
  droppedBefore: number,
  droppedAfter: number
): ConsoleOutput | null {
  if (droppedAfter === droppedBefore) return output;
  return droppedBefore === 0 ? (entries[MAX_CONSOLE_ENTRIES - 1] ?? null) : null;
}

/**
 * Truncate a serialized result / magic-comment value to fit in
 * `MAX_RESULT_BYTES`. Used by both workers' `serialize()` step.
 * Returns the input unchanged when it already fits.
 */
export function truncateSerialized(value: string, marker: string): string {
  // Reserve room for the marker so the suffix is always visible even on
  // edge-case-tight budgets. Both sides count UTF-8 bytes: this cap is what
  // bounds the payload crossing the worker boundary, and slicing by UTF-16
  // units let CJK or emoji results through at three to four times the cap.
  return truncateUtf8WithMarker(value, MAX_RESULT_BYTES, marker);
}

/** Max 32-bit signed delay accepted by setTimeout before Chromium/Node clamp to 1ms. */
const MAX_SETTIMEOUT_MS = 2_147_483_647;

export interface ResolvedRunnerTimeout {
  timeoutMs: number;
  timeoutPreset: RuntimeTimeoutPreset | 'override';
}

/**
 * Resolve a runner deadline from an explicit finite non-negative override or
 * the per-language Settings preset, normalizing unknown values to the default.
 */
export function resolveRunnerTimeout(
  language: string,
  contextTimeout: number | undefined,
  presetByLanguage: Readonly<Record<string, RuntimeTimeoutPreset | undefined>> | undefined
): ResolvedRunnerTimeout {
  if (
    typeof contextTimeout === 'number' &&
    Number.isFinite(contextTimeout) &&
    contextTimeout >= 0
  ) {
    return {
      timeoutMs: Math.min(contextTimeout === 0 ? 0 : contextTimeout, MAX_SETTIMEOUT_MS),
      timeoutPreset: 'override',
    };
  }
  const configured =
    presetByLanguage !== null &&
    typeof presetByLanguage === 'object' &&
    Object.hasOwn(presetByLanguage, language)
      ? presetByLanguage[language]
      : undefined;
  const effectivePreset = isRuntimeTimeoutPreset(configured)
    ? configured
    : defaultRuntimeTimeoutPreset(language);
  return {
    timeoutMs: presetToMs(effectivePreset),
    timeoutPreset: effectivePreset,
  };
}

/**
 * Countdown for a run, resolved the way its runner does. Undefined when neither
 * an override nor a Settings preset bounds the language.
 */
export function resolveRunDeadlineMs(
  language: string,
  overrideMs: number | undefined,
  presetByLanguage: Readonly<Record<string, RuntimeTimeoutPreset | undefined>> | undefined
): number | undefined {
  if (overrideMs === undefined && !isRuntimeTimeoutSupportedLanguage(language)) return undefined;
  return resolveRunnerTimeout(language, overrideMs, presetByLanguage).timeoutMs;
}

/**
 * Build the canonical "execution timed out" result the parent
 * runners resolve with when the kill timer fires. Centralizing the
 * shape here keeps the JS / TS / Python paths in lockstep and lets
 * tests assert the exact contract.
 */
export function runnerTimeoutResult(
  timeoutMs: number,
  t: TranslateFn,
  collected: { stdout: ConsoleOutput[]; stderr: ConsoleOutput[] },
  timeoutPreset?: RuntimeTimeoutPreset | 'override'
): ExecutionResult {
  const seconds = Math.max(1, Math.round(timeoutMs / 1000));
  // Point users at the Settings field they
  // need so the timed-out message becomes actionable. The hint copy
  // is appended only when the run did NOT come from an explicit
  // caller override; for one-shot extended runs and magic-comment
  // overrides the Settings field is not the place to adjust.
  const baseMessage = t('runner.timeout.message', { seconds });
  const message =
    timeoutPreset === 'override'
      ? baseMessage
      : `${baseMessage} ${t('runtime.timeout.hint.openSettings')}`;
  const error: ExecutionError = { message };
  return {
    stdout: collected.stdout,
    stderr: collected.stderr,
    result: undefined,
    executionTime: timeoutMs,
    error,
    // Explicit kind + preset + duration so the
    // renderer's <RunStatusPill> renders the right variant + tooltip
    // without string-matching on `error.message`.
    kind: 'timeout',
    timeoutPreset,
    timeoutMs,
  };
}

/**
 * Build the canonical user-cancelled result used when `stop()`
 * terminates an in-flight worker. It is intentionally distinct from
 * success and timeout so manual Stop clicks do not record successful
 * history entries or paint the tab green.
 */
export function runnerStoppedResult(
  t: TranslateFn,
  collected: { stdout: ConsoleOutput[]; stderr: ConsoleOutput[] }
): ExecutionResult {
  return {
    stdout: collected.stdout,
    stderr: collected.stderr,
    result: undefined,
    executionTime: 0,
    cancelled: true,
    error: {
      message: t('runner.stopped.message'),
    },
    // Explicit `'stopped'` kind so the renderer
    // can render the dedicated <RunStatusPill> variant instead of
    // re-deriving stop vs. timeout vs. error from `error.message`.
    kind: 'stopped',
  };
}

/** Build the canonical error result when the isolated JS/TS runner hits its heap cap. */
export function runnerOutOfMemoryResult(
  t: TranslateFn,
  collected: { stdout: ConsoleOutput[]; stderr: ConsoleOutput[] },
  meta?: { timeoutPreset?: RuntimeTimeoutPreset | 'override'; timeoutMs?: number }
): ExecutionResult {
  return {
    stdout: collected.stdout,
    stderr: collected.stderr,
    result: undefined,
    executionTime: 0,
    error: { message: t('runner.outOfMemory.message') },
    kind: 'error',
    timeoutPreset: meta?.timeoutPreset,
    timeoutMs: meta?.timeoutMs,
  };
}

/** Build the canonical error result when the isolated JS/TS runner stops unexpectedly. */
export function runnerProcessCrashedResult(
  t: TranslateFn,
  collected: { stdout: ConsoleOutput[]; stderr: ConsoleOutput[] },
  meta?: { timeoutPreset?: RuntimeTimeoutPreset | 'override'; timeoutMs?: number }
): ExecutionResult {
  return {
    stdout: collected.stdout,
    stderr: collected.stderr,
    result: undefined,
    executionTime: 0,
    error: { message: t('runner.processCrashed.message') },
    kind: 'error',
    timeoutPreset: meta?.timeoutPreset,
    timeoutMs: meta?.timeoutMs,
  };
}
