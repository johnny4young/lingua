import type { LiveLoopSpan, LiveRunBinding, LiveRunLoop } from '../../shared/liveRun';
import { readPreview } from './js-worker-live-preview';

/** What instrumented code writes in place; see liveInstrument.ts. `pass` and `value` belong to the innermost loop. */
export interface JsWorkerLiveState {
  line: number;
  pass: number;
  value: unknown;
  depth: number;
  /** The first threshold of a loop that is never opened, by id. */
  strides: number[];
  /** The innermost open loop calls in every pass, so probes in loops call in too. */
  slow: boolean;
}

export interface ActiveLoop {
  id: number;
  line: number;
  end: number;
  name: string | undefined;
  total: number | undefined;
  /** The pass and loop variable when an inner loop opened or the last post; the innermost loop's live in the state. */
  pass: number;
  value: unknown;
  /** The run-wide number given to the pass `numberedPass`. */
  ordinal: number;
  numberedPass: number;
}

export function sizeOf(value: unknown): number | undefined {
  if (typeof value === 'string' || Array.isArray(value) || ArrayBuffer.isView(value)) {
    return (value as { length: number }).length;
  }
  if (value instanceof Set || value instanceof Map) return value.size;
  return undefined;
}

export function liveLoopOf(entry: ActiveLoop): LiveRunLoop {
  const { pass } = entry;
  const text = entry.name !== undefined && pass > 0 ? readPreview(() => entry.value) : undefined;
  const binding: LiveRunBinding | undefined = text === undefined ? undefined : { name: entry.name!, value: text };
  return {
    line: entry.line,
    ...(entry.end > 0 ? { end: entry.end } : {}),
    pass,
    ...(entry.total !== undefined ? { total: entry.total } : {}),
    ...(binding ? { binding } : {}),
  };
}

/** Entries are reused, so every field is set again. */
export function resetLoop(entry: ActiveLoop, id: number, span: LiveLoopSpan | undefined, name: unknown, pass = 0, value?: unknown): ActiveLoop {
  entry.id = id;
  entry.line = span?.line ?? 0;
  entry.end = span?.end ?? 0;
  entry.name = typeof name === 'string' ? name : undefined;
  entry.total = undefined;
  entry.pass = pass;
  entry.value = value;
  entry.ordinal = 0;
  entry.numberedPass = -1;
  return entry;
}
