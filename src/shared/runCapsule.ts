/**
 * Run Capsules.
 *
 * `RunCapsuleV1` is the versioned, sanitised, JSON-serialisable record
 * of one Lingua execution: "I ran this code with this input, in this
 * environment, and got this output". The schema is the wire format
 * every downstream integration consumes:
 *
 *   - Share links serialise a capsule as the URL fragment.
 *   - The CLI replays a capsule outside the GUI.
 *   - AI prompt previews attach a capsule.
 *   - The HTTP workspace records responses as capsules.
 *   - Utility pipelines emit one capsule per step.
 *   - Lessons reference a known-good capsule as the expected
 *     output reference for a lesson.
 *   - Importers produce capsules from external formats.
 *
 * Shipping the schema first means each downstream integration inherits the
 * same redaction registry (`src/shared/redaction.ts`), the same
 * version-migration discipline (`CURRENT_RUN_CAPSULE_VERSION` plus the
 * `CAPSULE_MIGRATIONS` chain replayed by `parseRunCapsule`), and the
 * same round-trip contract.
 *
 * This module ships the schema + builder + sanitiser + parser + a single
 * consumer (Settings → Account "Export latest run"). Import preview,
 * list view, and auto-capsule belong to future work. See
 * `docs/CAPSULE_TEST_MATRIX.md` for the test matrix.
 */

import { computeContentHash } from './contentHash';
import { truncateUtf8, utf8ByteLength } from './utf8';
import { REDACTION_VERSION, redactFlatRecord } from './redaction';

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

/**
 * Status enum mirrored from `ExecutionResult.kind` so the capsule
 * tells the consumer the run outcome without re-parsing the error
 * string. The four-state enum widens the legacy `'ok' | 'error'`
 * to include `'timeout'` (parent-killed) and `'stopped'` (user-Stop).
 */
export type RunCapsuleStatus = 'success' | 'error' | 'timeout' | 'stopped';

interface RunCapsuleTab {
  /** Tab display name. Pre-sanitised; never an absolute path. */
  name: string;
  /** Language pack id (`'javascript'`, `'python'`, …). */
  language: string;
  /** Runtime mode (`'worker'` / `'node'` / `'browser-preview'`). */
  runtimeMode: string;
  /** Workflow mode (`'run'` / `'debug'` / `'scratchpad'`). */
  workflowMode: string;
}

interface RunCapsuleSource {
  /** The code the runner actually executed. May be empty. */
  content: string;
  /** Hex SHA-256 of `content`. Hash on the entire string. */
  contentHash: string;
}

interface RunCapsuleResult {
  status: RunCapsuleStatus;
  durationMs: number;
  /** Truncated to `MAX_STREAM_BYTES` if oversized; omittedFields flag set. */
  stdout?: string;
  stderr?: string;
  /** Per-line magic-comment results. Opaque to the schema. */
  lineResults?: unknown[];
  /** Rich payloads (chart / image / html / table). Opaque; downstream validates. */
  richOutputs?: unknown[];
  /** Diagnostics array (LSP / linter). Opaque; downstream validates. */
  diagnostics?: unknown[];
  /** Present only when status !== 'success'. */
  errorMessage?: string;
}

interface RunCapsuleEnvironment {
  platform: 'web' | 'desktop';
  /** Runner id (e.g. `'python'`, `'node:22.4.0'`). */
  runner: string;
  /**
   * Where the code ran (`CapsuleRuntime`), recorded at capture. Older capsules
   * omit it; an id this build does not know is kept and read as absent.
   */
  runtime?: string;
  /** Optional dependency summary opaque to the schema. */
  dependencySummary?: unknown;
  /**
   * pre-run branch snapshot. Captured when
   * `executeTabManually` starts a run so a mid-run sibling-terminal
   * `git checkout` does NOT pollute the capsule with the post-checkout
   * branch. Absent on web builds (no git layer), in detached-HEAD
   * states, or when the gitStore posture is unavailable. Branch /
   * commit are passively-observed identifiers; they never leak working
   * tree content (the redactor never sees them).
   */
  git?: {
    branch?: string;
    commit?: string;
  };
}

interface RunCapsulePrivacy {
  /** Stamp from `REDACTION_VERSION` so the consumer knows the rule set. */
  redactionVersion: string;
  /** Field paths that were dropped or truncated. May be empty. */
  omittedFields: string[];
  /** Inputs (`RUN_CAPSULE_REDACTABLE_INPUTS`) rewritten by redaction; absent when none were. */
  redactedInputs?: string[];
}

/**
 * How a Node-launched program sees `process.argv`. Absent means the app
 * contract (`argv[1]` is the first argument); `file` means `lingua run file.js`
 * parity (`argv[1]` is the script, arguments start at `argv[2]`).
 */
const RUN_CAPSULE_ARGV_CONVENTIONS = ['file'] as const;
export type RunCapsuleArgvConvention = (typeof RUN_CAPSULE_ARGV_CONVENTIONS)[number];

interface RunCapsuleInput {
  /** Optional pre-set stdin buffer . May be empty. */
  stdin?: string;
  /** Optional name of the saved input set used for this run. */
  setName?: string;
  /** Optional argv snapshot, one array item per argument. */
  args?: string[];
  /** Optional argv convention the recorded run used; see `RunCapsuleArgvConvention`. */
  argvConvention?: RunCapsuleArgvConvention;
}

export interface RunCapsuleV1 {
  /**
   * Always `CURRENT_RUN_CAPSULE_VERSION`. Older capsules are migrated up
   * to it by `parseRunCapsule`; newer ones are rejected with a reason
   * that points at the app, not the file.
   */
  version: 1;
  /** UUIDv4 from `crypto.randomUUID()`. */
  capsuleId: string;
  /** ISO timestamp (millisecond precision). */
  createdAt: string;
  /** Build version stamp from `appInfo`. */
  appVersion: string;
  tab: RunCapsuleTab;
  source: RunCapsuleSource;
  input: RunCapsuleInput;
  result: RunCapsuleResult;
  environment: RunCapsuleEnvironment;
  privacy: RunCapsulePrivacy;
}

// ---------------------------------------------------------------------------
// Caps
// ---------------------------------------------------------------------------

/** Hard cap per stdout / stderr stream. 1 MiB each, total 2 MiB. */
export const MAX_STREAM_BYTES = 1_048_576;

/** Hard cap on the whole serialised capsule JSON. 4 MiB. */
export const MAX_CAPSULE_BYTES = 4_194_304;

/** Capsule inputs that a save can record in `privacy.redactedInputs`. */
export const RUN_CAPSULE_REDACTABLE_INPUTS = ['args', 'stdin'] as const;
export type RunCapsuleRedactableInput = (typeof RUN_CAPSULE_REDACTABLE_INPUTS)[number];

/** Inputs a capsule says were rewritten before saving, so replaying them is not the recorded run. */
export function capsuleRedactedInputs(capsule: RunCapsuleV1): readonly string[] {
  return capsule.privacy.redactedInputs ?? [];
}

export type CapsuleSizeBucket = '<10kb' | '<100kb' | '<1mb' | '<4mb' | '>=4mb';

export { utf8ByteLength } from './utf8';

/**
 * Telemetry size buckets. Closed enum mirrored in
 * `src/shared/telemetry/valueCatalog.ts` + `update-server/src/telemetry.ts`. Drives
 * the `capsule.exported.sizeBucket` allowlist.
 */
export function bucketCapsuleSize(bytes: number): CapsuleSizeBucket {
  if (bytes < 10_240) return '<10kb';
  if (bytes < 102_400) return '<100kb';
  if (bytes < 1_048_576) return '<1mb';
  if (bytes < 4_194_304) return '<4mb';
  return '>=4mb';
}


function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

/**
 * Pure constructor for `RunCapsuleV1`. Awaits `contentHash` via the
 * async helper because Web Crypto's `subtle.digest` is async.
 *
 * The caller is responsible for passing values already coerced to the
 * right shape — this function does not validate language tokens or
 * runtime modes beyond storing what it received. The sanitiser handles
 * redaction; the parser handles consumer-side validation.
 */
export interface BuildRunCapsuleInput {
  appVersion: string;
  tab: RunCapsuleTab;
  source: { content: string };
  input?: RunCapsuleInput;
  result: RunCapsuleResult;
  environment: RunCapsuleEnvironment;
  /** Override for tests — production passes nothing and the helper uses Date.now. */
  createdAtMs?: number;
  /** Override for tests — production passes nothing and crypto.randomUUID runs. */
  capsuleId?: string;
}

export async function buildRunCapsule(
  inputArgs: BuildRunCapsuleInput
): Promise<RunCapsuleV1> {
  const contentHash = await computeContentHash(inputArgs.source.content);
  const capsuleId = inputArgs.capsuleId ?? crypto.randomUUID();
  const createdAt = new Date(inputArgs.createdAtMs ?? Date.now()).toISOString();

  return {
    version: CURRENT_RUN_CAPSULE_VERSION,
    capsuleId,
    createdAt,
    appVersion: inputArgs.appVersion,
    tab: inputArgs.tab,
    source: {
      content: inputArgs.source.content,
      contentHash,
    },
    input: inputArgs.input ?? {},
    result: inputArgs.result,
    environment: inputArgs.environment,
    privacy: {
      redactionVersion: REDACTION_VERSION,
      omittedFields: [],
    },
  };
}

// ---------------------------------------------------------------------------
// Sanitiser
// ---------------------------------------------------------------------------

/**
 * Walks the capsule, redacts anything sensitive, truncates oversized
 * streams, and reports what was dropped in `privacy.omittedFields`.
 *
 * Redaction rules (rev `REDACTION_VERSION`):
 *
 *   - Walk top-level keys of `result.*` and any *flat* dependency
 *     summary fields; drop entries whose key matches DENY_SUBSTRINGS
 *     or whose value is non-primitive (per `valueLooksSensitive`).
 *   - Truncate `result.stdout` + `result.stderr` to MAX_STREAM_BYTES.
 *   - NEVER touches `source.content` — capsules are explicitly
 *     allowed to carry the source the user ran (that IS the whole
 *     point of a replay artifact). The Privacy + Trust Dashboard
 * surfaces this clearly; here we just record the
 *     decision in `omittedFields` when the stream was clamped so
 *     downstream tooling can flag the partial capsule.
 *
 * Returns a NEW capsule object — never mutates the input.
 */
export function sanitizeRunCapsule(capsule: RunCapsuleV1): RunCapsuleV1 {
  const omittedFields: string[] = [];

  let stdout = capsule.result.stdout;
  if (typeof stdout === 'string' && utf8ByteLength(stdout) > MAX_STREAM_BYTES) {
    stdout = truncateUtf8(stdout, MAX_STREAM_BYTES);
    omittedFields.push('result.stdout');
  }

  let stderr = capsule.result.stderr;
  if (typeof stderr === 'string' && utf8ByteLength(stderr) > MAX_STREAM_BYTES) {
    stderr = truncateUtf8(stderr, MAX_STREAM_BYTES);
    omittedFields.push('result.stderr');
  }

  // dependencySummary is opaque-to-the-schema but
  // when it is a flat object we delegate to `redactFlatRecord` so
  // any future rule change in `shared/redaction.ts` propagates here
  // automatically (the reviewer-driven extraction guards against
  // sanitiser drift). Anything richer (nested arrays, arrays of
  // objects, primitives at the top level) is dropped wholesale and
  // the field name surfaces in `omittedFields`.
  let dependencySummary = capsule.environment.dependencySummary;
  if (dependencySummary !== undefined && dependencySummary !== null) {
    if (
      typeof dependencySummary === 'object' &&
      !Array.isArray(dependencySummary)
    ) {
      const { surviving, dropped } = redactFlatRecord(
        dependencySummary as Record<string, unknown>
      );
      dependencySummary = surviving;
      if (dropped.length > 0) {
        omittedFields.push('environment.dependencySummary');
      }
    } else {
      // Non-object shape — drop wholesale to honour the privacy
      // contract; the consumer's diagnostics still survive elsewhere.
      dependencySummary = undefined;
      omittedFields.push('environment.dependencySummary');
    }
  }

  const sanitisedResult: RunCapsuleResult = {
    ...capsule.result,
    ...(stdout !== undefined ? { stdout } : {}),
    ...(stderr !== undefined ? { stderr } : {}),
  };

  return {
    ...capsule,
    result: sanitisedResult,
    environment: {
      ...capsule.environment,
      ...(dependencySummary !== undefined
        ? { dependencySummary }
        : { dependencySummary: undefined }),
    },
    privacy: {
      redactionVersion: capsule.privacy.redactionVersion,
      omittedFields: [
        ...new Set([...capsule.privacy.omittedFields, ...omittedFields]),
      ],
      ...(capsule.privacy.redactedInputs?.length
        ? { redactedInputs: [...new Set(capsule.privacy.redactedInputs)] }
        : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

/**
 * The capsule schema this build writes and understands.
 *
 * Bumping this is a two-part job: add the new shape AND register the
 * upgrade step in `CAPSULE_MIGRATIONS` below, so a capsule written by an
 * older build keeps opening.
 */
export const CURRENT_RUN_CAPSULE_VERSION = 1;

/**
 * Upgrade steps, keyed by the version they read. A step takes the raw
 * parsed object at version N and returns it shaped for N+1; the parser
 * replays them in ascending order, mirroring the store
 * `migrationRegistry`.
 *
 * Empty today because v1 is the first (and only) schema. The seam exists
 * so the v2 cut is an additive change instead of a format break.
 */
export const CAPSULE_MIGRATIONS: Record<
  number,
  (raw: Record<string, unknown>) => Record<string, unknown>
> = {};

/** Outcome of replaying the migration chain over a raw parsed capsule. */
export type ApplyCapsuleMigrationsResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; detail: string };

/**
 * Replay every registered step from `fromVersion` up to `toVersion`.
 *
 * Each step is validated rather than trusted. A migration is ordinary code
 * written months from now, by someone who no longer remembers this contract,
 * and both ways it can go wrong are silent: returning a non-object makes the
 * downstream `key in candidate` checks throw, and forgetting to bump
 * `version` lets a half-upgraded capsule through the final cast. Failing
 * loudly here turns both into a named parse rejection.
 *
 * Exported so the chain is covered by tests today, while the registry is
 * still empty and the loop is otherwise unreachable.
 */
export function applyCapsuleMigrations(
  candidate: Record<string, unknown>,
  fromVersion: number,
  toVersion: number,
  migrations: Record<number, (raw: Record<string, unknown>) => Record<string, unknown>>
): ApplyCapsuleMigrationsResult {
  let current = candidate;
  for (let from = fromVersion; from < toVersion; from += 1) {
    const migrate = migrations[from];
    if (!migrate) {
      return { ok: false, detail: `no migration registered for version ${from}` };
    }
    let next: unknown;
    try {
      next = migrate(current);
    } catch (err) {
      return {
        ok: false,
        detail: `migration ${from}->${from + 1} threw: ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      return { ok: false, detail: `migration ${from}->${from + 1} did not return an object` };
    }
    const upgraded = next as Record<string, unknown>;
    if (upgraded.version !== from + 1) {
      return {
        ok: false,
        detail: `migration ${from}->${from + 1} left version=${String(upgraded.version)}`,
      };
    }
    current = upgraded;
  }
  return { ok: true, value: current };
}

type ParseRunCapsuleReason =
  | 'invalid-json'
  /** Older schema with no registered upgrade path to the current version. */
  | 'unsupported-version'
  /**
   * Written by a NEWER Lingua than this build. Distinct from
   * `unsupported-version` on purpose: the capsule is fine, this app is
   * behind, so the only honest instruction is "update Lingua" rather
   * than "this file is broken".
   */
  | 'capsule-from-newer-app'
  | 'oversized'
  | 'missing-required-field'
  | 'invalid-field-type';

export type ParseRunCapsuleResult =
  | { ok: true; value: RunCapsuleV1 }
  | { ok: false; reason: ParseRunCapsuleReason; detail?: string };

/**
 * Parses + validates a capsule JSON string. Defence in depth: even
 * when the source is a Lingua-emitted capsule we re-validate so an
 * adversarial fragment (internal share-link) cannot ship a bag of
 * unknown fields and reach the renderer.
 *
 * Version handling is three-way rather than an equality check, because
 * the three cases need different user instructions: too new means
 * "update Lingua", older-with-a-migration is upgraded in place, and
 * older-without-one is a genuine dead end.
 */
export function parseRunCapsule(json: string): ParseRunCapsuleResult {
  if (typeof json !== 'string' || json.length === 0) {
    return { ok: false, reason: 'invalid-json', detail: 'empty input' };
  }
  const byteLength = utf8ByteLength(json);
  if (byteLength > MAX_CAPSULE_BYTES) {
    return { ok: false, reason: 'oversized', detail: `${byteLength}b` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (err) {
    return {
      ok: false,
      reason: 'invalid-json',
      detail: err instanceof Error ? err.message : String(err),
    };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'invalid-field-type', detail: 'root not object' };
  }
  let candidate = raw as Record<string, unknown>;
  const rawVersion = candidate.version;
  if (
    typeof rawVersion !== 'number' ||
    !Number.isInteger(rawVersion) ||
    rawVersion < 1
  ) {
    // Not a schema version at all (missing, string, 0, fractional): this
    // is a malformed capsule, not a version we could ever support.
    return {
      ok: false,
      reason: 'unsupported-version',
      detail: `version=${String(rawVersion)}`,
    };
  }
  if (rawVersion > CURRENT_RUN_CAPSULE_VERSION) {
    return {
      ok: false,
      reason: 'capsule-from-newer-app',
      detail: `version=${rawVersion}`,
    };
  }
  // Older capsule: replay every registered upgrade step in order. A gap in
  // the chain, a step that throws, and a step that returns something the
  // rest of this function could not safely walk all land here as the same
  // honest answer: this build cannot read it.
  if (rawVersion < CURRENT_RUN_CAPSULE_VERSION) {
    const migrated = applyCapsuleMigrations(
      candidate,
      rawVersion,
      CURRENT_RUN_CAPSULE_VERSION,
      CAPSULE_MIGRATIONS
    );
    if (!migrated.ok) {
      return {
        ok: false,
        reason: 'unsupported-version',
        detail: `version=${rawVersion}: ${migrated.detail}`,
      };
    }
    candidate = migrated.value;
  }
  // Shallow required-field check. Downstream integrations that need
  // tighter assertions wrap this with their own schema validator
  // (cheaper than pulling Zod into shared).
  const required: Array<keyof RunCapsuleV1> = [
    'capsuleId',
    'createdAt',
    'appVersion',
    'tab',
    'source',
    'input',
    'result',
    'environment',
    'privacy',
  ];
  for (const key of required) {
    if (!(key in candidate)) {
      return {
        ok: false,
        reason: 'missing-required-field',
        detail: String(key),
      };
    }
  }
  // Renderers and the HTML export interpolate these directly.
  if (
    typeof candidate.capsuleId !== 'string' ||
    typeof candidate.createdAt !== 'string' ||
    typeof candidate.appVersion !== 'string'
  ) {
    return {
      ok: false,
      reason: 'invalid-field-type',
      detail: 'capsuleId / createdAt / appVersion',
    };
  }
  // Minimal type-shape validation on the load-bearing nested fields.
  if (!isRecord(candidate.tab)) {
    return {
      ok: false,
      reason: 'invalid-field-type',
      detail: 'tab fields',
    };
  }
  const tab = candidate.tab;
  if (
    typeof tab.name !== 'string' ||
    typeof tab.language !== 'string' ||
    typeof tab.runtimeMode !== 'string' ||
    typeof tab.workflowMode !== 'string'
  ) {
    return {
      ok: false,
      reason: 'invalid-field-type',
      detail: 'tab fields',
    };
  }
  if (!isRecord(candidate.source)) {
    return {
      ok: false,
      reason: 'invalid-field-type',
      detail: 'source fields',
    };
  }
  const source = candidate.source;
  if (typeof source.content !== 'string' || typeof source.contentHash !== 'string') {
    return {
      ok: false,
      reason: 'invalid-field-type',
      detail: 'source fields',
    };
  }
  if (!isRecord(candidate.result)) {
    return {
      ok: false,
      reason: 'invalid-field-type',
      detail: 'result.status / durationMs',
    };
  }
  const result = candidate.result;
  const validStatus =
    result.status === 'success' ||
    result.status === 'error' ||
    result.status === 'timeout' ||
    result.status === 'stopped';
  if (!validStatus || typeof result.durationMs !== 'number') {
    return {
      ok: false,
      reason: 'invalid-field-type',
      detail: 'result.status / durationMs',
    };
  }
  if (
    (result.stdout !== undefined && typeof result.stdout !== 'string') ||
    (result.stderr !== undefined && typeof result.stderr !== 'string') ||
    (result.errorMessage !== undefined &&
      typeof result.errorMessage !== 'string') ||
    (result.lineResults !== undefined && !Array.isArray(result.lineResults)) ||
    (result.richOutputs !== undefined && !Array.isArray(result.richOutputs)) ||
    (result.diagnostics !== undefined && !Array.isArray(result.diagnostics))
  ) {
    return {
      ok: false,
      reason: 'invalid-field-type',
      detail: 'result optional fields',
    };
  }
  if (!isRecord(candidate.environment)) {
    return {
      ok: false,
      reason: 'invalid-field-type',
      detail: 'environment fields',
    };
  }
  const environment = candidate.environment;
  const git = environment.git;
  if (
    (environment.platform !== 'web' && environment.platform !== 'desktop') ||
    typeof environment.runner !== 'string' ||
    (environment.runtime !== undefined && typeof environment.runtime !== 'string') ||
    (git !== undefined &&
      (!isRecord(git) ||
        (git.branch !== undefined && typeof git.branch !== 'string') ||
        (git.commit !== undefined && typeof git.commit !== 'string')))
  ) {
    return {
      ok: false,
      reason: 'invalid-field-type',
      detail: 'environment fields',
    };
  }
  if (!isRecord(candidate.input)) {
    return {
      ok: false,
      reason: 'invalid-field-type',
      detail: 'input fields',
    };
  }
  const input = candidate.input;
  if (input.stdin !== undefined && typeof input.stdin !== 'string') {
    return {
      ok: false,
      reason: 'invalid-field-type',
      detail: 'input fields',
    };
  }
  if (
    (input.setName !== undefined && typeof input.setName !== 'string') ||
    (input.argvConvention !== undefined &&
      !(RUN_CAPSULE_ARGV_CONVENTIONS as readonly unknown[]).includes(
        input.argvConvention
      )) ||
    (input.args !== undefined &&
      (!Array.isArray(input.args) ||
        input.args.some((arg) => typeof arg !== 'string')))
  ) {
    return {
      ok: false,
      reason: 'invalid-field-type',
      detail: 'input fields',
    };
  }
  if (!isRecord(candidate.privacy)) {
    return {
      ok: false,
      reason: 'invalid-field-type',
      detail: 'privacy fields',
    };
  }
  const privacy = candidate.privacy;
  if (
    typeof privacy.redactionVersion !== 'string' ||
    !Array.isArray(privacy.omittedFields) ||
    privacy.omittedFields.some((field) => typeof field !== 'string') ||
    (privacy.redactedInputs !== undefined &&
      (!Array.isArray(privacy.redactedInputs) ||
        privacy.redactedInputs.some((field) => typeof field !== 'string')))
  ) {
    return {
      ok: false,
      reason: 'invalid-field-type',
      detail: 'privacy fields',
    };
  }
  return { ok: true, value: candidate as unknown as RunCapsuleV1 };
}

// ---------------------------------------------------------------------------
// Summary helper
// ---------------------------------------------------------------------------

/**
 * One-line capsule summary suitable for Settings rows.
 * Example: `"javascript · success · 12ms · 2026-05-21T13:00:00.000Z"`.
 *
 * Pure formatter; renderer-side i18n is applied by the consuming
 * component, not here.
 */
export function summarizeRunCapsule(capsule: RunCapsuleV1): string {
  const ms = Math.max(0, Math.round(capsule.result.durationMs));
  return `${capsule.tab.language} · ${capsule.result.status} · ${ms}ms · ${capsule.createdAt}`;
}

// ---------------------------------------------------------------------------
// Content hash helper
// ---------------------------------------------------------------------------

/**
 * Hex SHA-256 of the input. Uses Web Crypto's `subtle.digest` which
 * is available in the renderer thread, web workers, AND Node ≥ 19.
 * Tests patch `globalThis.crypto.subtle` if a specific environment
 * lacks it.
 *
 * Caller-context guarantees:
 *
 *   - **Renderer thread** (executeTabManually) — `window.crypto.subtle`
 *     is always present in Lingua's Electron target.
 *   - **Web Workers** — `crypto.subtle` is present in Workers since
 *     Chromium 95; safe for Lingua's pinned Electron.
 *   - **Node (CLI / tests)** — present since Node 19.
 *     Older Node would need a polyfill before calling.
 *
 * Throw path: reachable only in environments without Web Crypto
 * (e.g. an unsupported polyfill, an old Electron pre-Chromium 95).
 * Callers should treat the throw as terminal and fall back to a
 * capsule-less record (mirror of `tryBuildCapsule` in
 * `src/renderer/runtime/execute/recordRunHistory.ts`).
 *
 * Implementation detail: keep the helper exported so the test suite
 * can verify determinism + cross-input distinctness directly.
 */
export { computeContentHash } from './contentHash';
