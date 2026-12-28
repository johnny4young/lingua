/** Exact stream verification, not a security or hermetic-reproduction claim. */
import { capsuleRuntimeOf, type CapsuleRuntime } from './capsuleRuntime';
import { MAX_STREAM_BYTES, type RunCapsuleV1 } from './runCapsule';
import { MAX_NATIVE_STDERR_BYTES } from './runnerLimits';
import { utf8ByteLength } from './utf8';

export const CLI_OUTPUT_TRUNCATION_MARKER = '\n[output truncated by Lingua CLI]\n';
/** Largest stream the CLI captures unclipped. */
export const CLI_OUTPUT_PAYLOAD_BYTES =
  MAX_NATIVE_STDERR_BYTES - utf8ByteLength(CLI_OUTPUT_TRUNCATION_MARKER);

export type CapsuleVerdict = 'pass' | 'fail' | 'inconclusive';
export interface CapsuleComparison {
  matches: boolean;
  status: boolean;
  stdout: boolean;
  stderr: boolean;
}

export interface CapsuleWasmTarget {
  readonly language: 'javascript' | 'typescript' | 'python';
  readonly runtime: 'web-worker' | 'pyodide';
}

export interface CapsuleWasmActualOutput {
  readonly status: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly lineResults?: readonly unknown[];
  readonly richOutputs?: readonly unknown[];
  readonly truncated?: boolean;
}

export interface CapsuleWasmComparison extends CapsuleComparison {
  readonly verdict: CapsuleVerdict;
  readonly lineResults: boolean;
  readonly richOutputs: boolean;
  readonly reason?: string;
}

const COMPARABLE_RICH_OUTPUT_KINDS = new Set([
  'primitive',
  'function',
  'object',
  'array',
  'error',
  'map',
  'set',
  'date',
  'promise',
  'table',
  'rawText',
]);

function capsuleVerificationBlocker(
  capsule: RunCapsuleV1,
  maxStreamBytes = MAX_STREAM_BYTES,
  allowStructuredOutputs = false
): string | null {
  if (capsule.result.status !== 'success') return 'unsupported-baseline-status';
  if (
    capsule.privacy.omittedFields.some((field) =>
      /^(source|input)(\.|$)|^result\.(stdout|stderr|lineResults|richOutputs)(\.|$)/.test(field)
    )
  )
    return 'incomplete-baseline';
  if (
    !allowStructuredOutputs &&
    (capsule.result.lineResults?.length || capsule.result.richOutputs?.length)
  )
    return 'unsupported-baseline-output';
  if (
    utf8ByteLength(capsule.result.stdout ?? '') > maxStreamBytes ||
    utf8ByteLength(capsule.result.stderr ?? '') > maxStreamBytes
  )
    return 'incomplete-baseline';
  return null;
}

/** Runtimes whose engine differs from the CLI's host interpreter or compiler. */
const WASM_ENGINES: ReadonlySet<CapsuleRuntime> = new Set(['pyodide', 'ruby-wasm', 'go-wasm']);

/** Recordings whose app engine differs from the CLI's host interpreter or compiler. */
function capsuleEngineDivergence(capsule: RunCapsuleV1): string | null {
  const runtime = capsuleRuntimeOf(capsule);
  const recorded = capsule.environment.runtime;
  const { language } = capsule.tab;
  // A runtime id from a newer build may name another engine, so strict verification fails closed.
  const unknown = recorded !== undefined && recorded !== runtime;
  const divergent =
    unknown || (runtime ? WASM_ENGINES.has(runtime) : language === 'python' || language === 'go');
  return divergent ? 'engine-divergent-baseline' : null;
}

export function compareCapsuleStreams(
  capsule: RunCapsuleV1,
  actual: { status: string; stdout: string; stderr: string }
): CapsuleComparison {
  const status = capsule.result.status === actual.status;
  const stdout = (capsule.result.stdout ?? '') === actual.stdout;
  const stderr = (capsule.result.stderr ?? '') === actual.stderr;
  return { matches: status && stdout && stderr, status, stdout, stderr };
}

/**
 * Why the CLI can never pass this recording, checked before anything executes.
 * Engine divergence comes first: no baseline shape could make it comparable.
 */
export function capsuleStrictVerificationRefusal(capsule: RunCapsuleV1): string | null {
  return (
    capsuleEngineDivergence(capsule) ??
    capsuleVerificationBlocker(capsule, CLI_OUTPUT_PAYLOAD_BYTES) ??
    (capsule.tab.runtimeMode === 'browser-preview' ? 'unsupported-runtime-mode' : null)
  );
}

/**
 * Resolves the isolated renderer WASM/Worker sandbox target for a capsule.
 * Fails closed on unknown future `environment.runtime` values and host-native runtimes.
 */
export function sandboxTargetForCapsule(capsule: RunCapsuleV1): CapsuleWasmTarget | null {
  if (capsule.tab.runtimeMode === 'browser-preview') return null;
  const runtime = capsuleRuntimeOf(capsule);
  const recorded = capsule.environment.runtime;
  if (recorded !== undefined && recorded !== runtime) return null;
  const { language } = capsule.tab;
  if (language === 'javascript' || language === 'typescript') {
    return runtime === 'web-worker' ? { language, runtime: 'web-worker' } : null;
  }
  if (language === 'python') {
    return runtime === 'pyodide' ? { language: 'python', runtime: 'pyodide' } : null;
  }
  return null;
}

/**
 * Pre-execution gate for isolated renderer WASM/Worker capsule verification.
 * Accepts real Lingua-recorded capsules with `lineResults` and `richOutputs`.
 */
export function capsuleWasmVerificationRefusal(capsule: RunCapsuleV1): string | null {
  if (capsule.tab.runtimeMode === 'browser-preview') return 'unsupported-runtime-mode';
  if (!sandboxTargetForCapsule(capsule)) return 'unsupported-sandbox-runtime';
  const blocker = capsuleVerificationBlocker(capsule, MAX_STREAM_BYTES, true);
  if (blocker) return blocker;
  if ((capsule.input.args?.length ?? 0) > 0) return 'unsupported-sandbox-input';
  return null;
}

function canonicalizeJson(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  const out: Record<string, unknown> = {};
  for (const [key, v] of entries) out[key] = canonicalizeJson(v);
  return out;
}

function jsonNormalized(value: unknown): unknown {
  try {
    return canonicalizeJson(JSON.parse(JSON.stringify(value)));
  } catch {
    return null;
  }
}

function normalizeLineResults(
  entries: readonly unknown[] | undefined,
  ignoreLineNumbers: boolean
): string {
  const list = entries ?? [];
  const normalized = list.map((item) => {
    const clean = jsonNormalized(item);
    if (ignoreLineNumbers && clean && typeof clean === 'object' && !Array.isArray(clean)) {
      const rest = { ...(clean as Record<string, unknown>) };
      delete rest.line;
      return rest;
    }
    return clean;
  });
  return JSON.stringify(normalized);
}

function normalizeRichOutputs(
  entries: readonly unknown[] | undefined,
  ignoreLineNumbers: boolean
): string {
  const list = entries ?? [];
  const normalized = list.map((item) => {
    const clean = jsonNormalized(item);
    if (ignoreLineNumbers && clean && typeof clean === 'object' && !Array.isArray(clean)) {
      const rest = { ...(clean as Record<string, unknown>) };
      delete rest.origin;
      return rest;
    }
    return clean;
  });
  return JSON.stringify(normalized);
}

function isComparableRichOutput(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const kind = (entry as { kind?: unknown }).kind;
  return typeof kind === 'string' && COMPARABLE_RICH_OUTPUT_KINDS.has(kind);
}

/**
 * Compares sandboxed WASM/Worker capsule execution output against a baseline capsule.
 * Normalizes both sides through JSON; ignores `line` numbers on `targetPath` checks.
 */
export function compareCapsuleWasmOutput(
  capsule: RunCapsuleV1,
  actual: CapsuleWasmActualOutput,
  options: { readonly ignoreLineNumbers: boolean }
): CapsuleWasmComparison {
  const streams = compareCapsuleStreams(capsule, actual);
  if (actual.status === 'timeout' || actual.status === 'stopped') {
    return {
      ...streams,
      verdict: 'inconclusive',
      lineResults: false,
      richOutputs: false,
      reason: actual.status === 'timeout' ? 'execution-timeout' : 'execution-stopped',
    };
  }

  const expectedRich = capsule.result.richOutputs ?? [];
  const actualRich = actual.richOutputs ?? [];
  if (
    expectedRich.some((item) => !isComparableRichOutput(item)) ||
    actualRich.some((item) => !isComparableRichOutput(item))
  ) {
    return {
      ...streams,
      verdict: 'inconclusive',
      lineResults: false,
      richOutputs: false,
      reason: 'non-comparable-rich-output',
    };
  }

  const truncated = actual.truncated === true;
  const lineResults =
    normalizeLineResults(capsule.result.lineResults, options.ignoreLineNumbers) ===
    normalizeLineResults(actual.lineResults, options.ignoreLineNumbers);
  const richOutputs =
    normalizeRichOutputs(expectedRich, options.ignoreLineNumbers) ===
    normalizeRichOutputs(actualRich, options.ignoreLineNumbers);
  const matches = !truncated && streams.matches && lineResults && richOutputs;

  return {
    ...streams,
    matches,
    lineResults,
    richOutputs,
    verdict: matches ? 'pass' : 'fail',
    ...(matches
      ? {}
      : {
          reason: !streams.status && actual.status === 'error' ? 'execution-error' : 'output-drift',
        }),
  };
}
