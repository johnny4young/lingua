/** Exact stream verification, not a security or hermetic-reproduction claim. */
import { capsuleRuntimeOf, type CapsuleRuntime } from './capsuleRuntime';
import { MAX_STREAM_BYTES, capsuleRedactedInputs, type RunCapsuleV1 } from './runCapsule';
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
function capsuleVerificationBlocker(
  capsule: RunCapsuleV1,
  maxStreamBytes = MAX_STREAM_BYTES
): string | null {
  if (capsule.result.status !== 'success') return 'unsupported-baseline-status';
  if (
    capsule.privacy.omittedFields.some(field =>
      /^(source|input)(\.|$)|^result\.(stdout|stderr|lineResults|richOutputs)(\.|$)/.test(field)
    )
  )
    return 'incomplete-baseline';
  if (capsule.result.lineResults?.length || capsule.result.richOutputs?.length)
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
  const divergent = unknown || (runtime ? WASM_ENGINES.has(runtime) : language === 'python' || language === 'go');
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
    // Checked before the blocker, which also sees the matching input.* omissions older readers rely on.
    (capsuleRedactedInputs(capsule).length > 0 ? 'redacted-inputs' : null) ??
    capsuleVerificationBlocker(capsule, CLI_OUTPUT_PAYLOAD_BYTES) ??
    (capsule.tab.runtimeMode === 'browser-preview' ? 'unsupported-runtime-mode' : null)
  );
}
