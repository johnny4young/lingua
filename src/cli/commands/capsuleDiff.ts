// SPDX-License-Identifier: MIT
/**
 * `lingua capsule diff <baseline> [<candidate> | --target <file>]`:
 * bounded, redacted unified diff between two Run Capsules or between a
 * baseline Run Capsule and a fresh execution of a local source file.
 */

import { redactSecretsFromOutput } from '../../shared/ai/explainError';
import { computeLineDiff, type LineDiffHunk, type StreamLineDiff } from '../../shared/lineDiff';
import { REDACTION_VERSION } from '../../shared/redaction';
import { MAX_CAPSULE_BYTES, computeContentHash, type RunCapsuleV1 } from '../../shared/runCapsule';
import { truncateUtf8, utf8ByteLength } from '../../shared/utf8';
import type { CliColorMode } from '../commandModel';
import { CLI_EXIT_CODES, type CliExitCode } from '../exit-codes';
import type { CliIo } from '../io';
import {
  buildEvidenceEnvelope,
  neutralizeControlCharacters,
  renderCliNotice,
  renderCliSuccess,
} from '../presentation';
import { clampCliRunTimeout, executeCliPlan } from '../runtime/execution';
import { RegressionTargetError, readRegressionTarget } from '../runtime/regressionTargets';
import { resolveCapsuleSource } from '../runtime/targets';
import { loadCapsule, prepareLoadedCapsuleExecution } from './capsule';
import { capsuleVerificationGate, strictCapsuleVerdict } from './capsuleVerify';
import { buildCliHostPathScrubber, emitPreflightError } from './run';

export const DEFAULT_CAPSULE_DIFF_MAX_BYTES = 16_384;
export const MIN_CAPSULE_DIFF_MAX_BYTES = 256;
export const MAX_CAPSULE_DIFF_MAX_BYTES = 1_048_576;

export interface DiffCapsuleArgs {
  baselinePath: string;
  candidatePath?: string;
  targetPath?: string;
  rootDirectory?: string;
  maxBytes?: number;
  timeoutMs?: number;
  env: ReadonlyArray<{ key: string; value: string }>;
  json: boolean;
  quiet: boolean;
  color?: CliColorMode;
}

interface ScannedStreamDiff {
  readonly matches: boolean;
  readonly firstDiffLine: number | null;
  readonly baselineLines: number;
  readonly candidateLines: number;
  readonly hunks: LineDiffHunk[];
  readonly omittedHunks: number;
  readonly truncated: boolean;
  readonly usedBytes: number;
}

type DiffVerdict = 'same' | 'changed' | 'inconclusive';

const label = 'lingua capsule diff';

function clampMaxBytes(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_CAPSULE_DIFF_MAX_BYTES;
  return Math.min(MAX_CAPSULE_DIFF_MAX_BYTES, Math.max(MIN_CAPSULE_DIFF_MAX_BYTES, Math.floor(value)));
}

function emptyDiff(matches: boolean): StreamLineDiff {
  return { matches, firstDiffLine: null, baselineLines: 0, candidateLines: 0, hunks: [] };
}

function packStreamDiff(diff: StreamLineDiff, maxBytes: number): ScannedStreamDiff {
  if (diff.matches) {
    return {
      matches: true,
      firstDiffLine: null,
      baselineLines: diff.baselineLines,
      candidateLines: diff.candidateLines,
      hunks: [],
      omittedHunks: 0,
      truncated: false,
      usedBytes: 0,
    };
  }
  const hunks: LineDiffHunk[] = [];
  let usedBytes = 0;
  let omittedHunks = 0;
  let truncated = false;
  for (let i = 0; i < diff.hunks.length; i += 1) {
    const hunk = diff.hunks[i]!;
    const sep = hunks.length > 0 ? 1 : 0;
    const size = utf8ByteLength(JSON.stringify(hunk)) + sep;
    if (usedBytes + size <= maxBytes) {
      hunks.push(hunk);
      usedBytes += size;
      continue;
    }
    // Slice lines within the first oversized hunk so callers still get diverging context.
    if (hunks.length === 0) {
      const keptLines: string[] = [];
      for (const line of hunk.lines) {
        const candidateHunk: LineDiffHunk = { ...hunk, lines: [...keptLines, line] };
        const candidateSize = utf8ByteLength(JSON.stringify(candidateHunk));
        if (candidateSize <= maxBytes) {
          keptLines.push(line);
        } else {
          break;
        }
      }
      if (keptLines.length === 0 && hunk.lines.length > 0) {
        const budgetForLine = Math.max(
          0,
          maxBytes - utf8ByteLength(JSON.stringify({ ...hunk, lines: [] })) - 8
        );
        if (budgetForLine > 0) {
          keptLines.push(`${truncateUtf8(hunk.lines[0]!, budgetForLine)}…`);
        }
      }
      if (keptLines.length > 0) {
        const clipped: LineDiffHunk = { ...hunk, lines: keptLines };
        const clippedSize = utf8ByteLength(JSON.stringify(clipped));
        if (clippedSize <= maxBytes) {
          hunks.push(clipped);
          usedBytes += clippedSize;
          omittedHunks = diff.hunks.length - i - 1;
          truncated = true;
          break;
        }
      }
    }
    omittedHunks = diff.hunks.length - i;
    truncated = true;
    break;
  }
  return {
    matches: false,
    firstDiffLine: diff.firstDiffLine,
    baselineLines: diff.baselineLines,
    candidateLines: diff.candidateLines,
    hunks,
    omittedHunks,
    truncated,
    usedBytes,
  };
}

function formatHunksText(streamName: 'stdout' | 'stderr', stream: ScannedStreamDiff): string[] {
  if (stream.matches) return [];
  const lines = [`--- baseline.${streamName}`, `+++ candidate.${streamName}`];
  if (stream.firstDiffLine !== null) {
    lines.push(`# first differing line: ${stream.firstDiffLine}`);
  }
  for (const hunk of stream.hunks) {
    lines.push(
      `@@ -${hunk.baselineStart},${hunk.baselineCount} +${hunk.candidateStart},${hunk.candidateCount} @@`
    );
    for (const line of hunk.lines) lines.push(neutralizeControlCharacters(line));
  }
  if (stream.omittedHunks > 0) {
    lines.push(`... (${stream.omittedHunks} hunk(s) omitted by --max-bytes)`);
  }
  return lines;
}

function streamOmittedInCapsule(capsule: RunCapsuleV1, stream: 'stdout' | 'stderr'): boolean {
  const key = `result.${stream}`;
  return capsule.privacy.omittedFields.some(field => field === key || field.startsWith(`${key}.`));
}

function emitDiffResult(
  args: DiffCapsuleArgs,
  io: CliIo,
  payload: {
    mode: 'capsule-pair' | 'target';
    verdict: DiffVerdict;
    baseline: { capsuleId: string; status: string; sourceHash: string };
    candidate: { capsuleId?: string; target?: string; status: string; sourceHash: string; runtime?: string };
    comparison: { status: boolean; stdout: boolean; stderr: boolean; matches: boolean };
    stdoutDiff: StreamLineDiff;
    stderrDiff: StreamLineDiff;
    redactionCount: number;
    extraTruncatedFields?: readonly string[];
    /** Capsule streams that were omitted or truncated when recorded, distinct from diff budget truncation. */
    incompleteFields?: readonly string[];
    exitCodeOverride?: CliExitCode;
    reason?: string;
    detail?: string;
  }
): CliExitCode {
  const maxBytes = clampMaxBytes(args.maxBytes);
  // Reserve up to 25% of the budget for stderr when both streams differ.
  const bothDiffer = !payload.stdoutDiff.matches && !payload.stderrDiff.matches;
  const stdoutCap = bothDiffer ? Math.floor(maxBytes * 0.75) : maxBytes;
  const stdoutPack = packStreamDiff(payload.stdoutDiff, stdoutCap);
  const stderrRemaining = Math.max(0, maxBytes - stdoutPack.usedBytes);
  const stderrPack = packStreamDiff(payload.stderrDiff, stderrRemaining);
  const usedBytes = stdoutPack.usedBytes + stderrPack.usedBytes;
  const truncatedFields = [
    ...(payload.extraTruncatedFields ?? []),
    ...(stdoutPack.truncated ? ['diff.stdout'] : []),
    ...(stderrPack.truncated ? ['diff.stderr'] : []),
  ];
  const truncated = truncatedFields.length > 0;
  const untrusted = [
    ...(!payload.stdoutDiff.matches ? ['diff.stdout'] : []),
    ...(!payload.stderrDiff.matches ? ['diff.stderr'] : []),
    ...(payload.detail ? ['detail'] : []),
  ];

  const sourceMatches = payload.baseline.sourceHash === payload.candidate.sourceHash;
  const envelope = buildEvidenceEnvelope({
    kind: 'capsule-diff',
    ok: payload.verdict === 'same',
    status: payload.verdict,
    redaction: { version: REDACTION_VERSION, count: payload.redactionCount },
    truncated,
    truncatedFields,
    untrusted,
    budget: { maxBytes, usedBytes, truncated },
    data: {
      mode: payload.mode,
      baseline: payload.baseline,
      candidate: payload.candidate,
      comparison: payload.comparison,
      source: {
        matches: sourceMatches,
        baselineHash: payload.baseline.sourceHash,
        candidateHash: payload.candidate.sourceHash,
      },
      diff: {
        stdout: {
          matches: stdoutPack.matches,
          firstDiffLine: stdoutPack.firstDiffLine,
          baselineLines: stdoutPack.baselineLines,
          candidateLines: stdoutPack.candidateLines,
          hunks: stdoutPack.hunks,
          omittedHunks: stdoutPack.omittedHunks,
        },
        stderr: {
          matches: stderrPack.matches,
          firstDiffLine: stderrPack.firstDiffLine,
          baselineLines: stderrPack.baselineLines,
          candidateLines: stderrPack.candidateLines,
          hunks: stderrPack.hunks,
          omittedHunks: stderrPack.omittedHunks,
        },
      },
      ...(payload.incompleteFields && payload.incompleteFields.length > 0
        ? { incompleteFields: [...payload.incompleteFields] }
        : {}),
      ...(payload.reason ? { reason: payload.reason } : {}),
      ...(payload.detail ? { detail: payload.detail } : {}),
    },
  });

  if (args.json) {
    io.writeStdout(`${JSON.stringify(envelope)}\n`);
  } else if (!args.quiet) {
    const header =
      `${label}: ${payload.verdict} ` +
      `(status=${payload.comparison.status}, stdout=${payload.comparison.stdout}, stderr=${payload.comparison.stderr}, sourceSame=${sourceMatches})`;
    if (payload.verdict === 'same') {
      io.writeStdout(`${renderCliSuccess(io, args.color, header)}\n`);
    } else {
      io.writeStdout(`${header}\n`);
      const body = [
        ...formatHunksText('stdout', stdoutPack),
        ...formatHunksText('stderr', stderrPack),
      ];
      if (body.length > 0) io.writeStdout(`${body.join('\n')}\n`);
      if (payload.detail) {
        io.writeStderr(
          `${renderCliNotice(io, args.color, neutralizeControlCharacters(payload.detail), 'warning')}\n`
        );
      }
      if (truncated) {
        io.writeStderr(
          `${renderCliNotice(io, args.color, `${label}: diff truncated at ${maxBytes} bytes (${truncatedFields.join(', ')})`, 'warning')}\n`
        );
      }
    }
  }

  if (payload.exitCodeOverride !== undefined) return payload.exitCodeOverride;
  if (payload.verdict === 'same') return CLI_EXIT_CODES.ok;
  if (payload.verdict === 'changed') return CLI_EXIT_CODES.verificationFailed;
  return CLI_EXIT_CODES.verificationInconclusive;
}

async function verifyCapsuleHash(capsule: RunCapsuleV1): Promise<boolean> {
  return (await computeContentHash(capsule.source.content)) === capsule.source.contentHash;
}

function scrubStream(
  text: string,
  scrubber: { scrub(value: string): string }
): { text: string; redactions: number } {
  const result = redactSecretsFromOutput(scrubber.scrub(text));
  return { text: result.code, redactions: result.redactedCount };
}

export async function runDiffCapsuleCommand(
  args: DiffCapsuleArgs,
  io: CliIo
): Promise<CliExitCode> {
  const preflight = {
    schemaVersion: 1 as const,
    kind: 'capsule-diff',
    status: 'inconclusive',
    command: 'capsule-diff',
    verdict: 'inconclusive',
  };
  const hasCandidate = args.candidatePath !== undefined;
  const hasTarget = args.targetPath !== undefined;
  if (hasCandidate === hasTarget) {
    return emitPreflightError(
      args,
      io,
      'invalid-arguments',
      'Expected either <candidate> capsule or --target <file>, not both or neither.',
      CLI_EXIT_CODES.userInputError,
      preflight,
      label
    );
  }

  const baseLoaded = await loadCapsule(args.baselinePath, io);
  if (!baseLoaded.ok) {
    return emitPreflightError(
      args,
      io,
      baseLoaded.reason,
      baseLoaded.detail ?? 'Baseline capsule validation failed.',
      CLI_EXIT_CODES.userInputError,
      preflight,
      label
    );
  }
  const baseline = baseLoaded.value;

  if (!hasTarget) {
    if (!(await verifyCapsuleHash(baseline))) {
      return emitPreflightError(
        args,
        io,
        'content-hash-mismatch',
        'Baseline capsule source content does not match its recorded SHA-256 hash.',
        CLI_EXIT_CODES.userInputError,
        { ...preflight, capsuleId: baseline.capsuleId },
        label
      );
    }
    const candLoaded = await loadCapsule(args.candidatePath!, io);
    if (!candLoaded.ok) {
      return emitPreflightError(
        args,
        io,
        candLoaded.reason,
        candLoaded.detail ?? 'Candidate capsule validation failed.',
        CLI_EXIT_CODES.userInputError,
        preflight,
        label
      );
    }
    const candidate = candLoaded.value;
    if (!(await verifyCapsuleHash(candidate))) {
      return emitPreflightError(
        args,
        io,
        'content-hash-mismatch',
        'Candidate capsule source content does not match its recorded SHA-256 hash.',
        CLI_EXIT_CODES.userInputError,
        { ...preflight, capsuleId: candidate.capsuleId },
        label
      );
    }

    const scrubber = await buildCliHostPathScrubber([process.cwd(), args.rootDirectory]);
    // Redact full streams before line diffing so multi-line PEM secrets never leak across hunk boundaries.
    const baseOut = scrubStream(baseline.result.stdout ?? '', scrubber);
    const candOut = scrubStream(candidate.result.stdout ?? '', scrubber);
    const baseErr = scrubStream(baseline.result.stderr ?? '', scrubber);
    const candErr = scrubStream(candidate.result.stderr ?? '', scrubber);
    const redactionCount = baseOut.redactions + candOut.redactions + baseErr.redactions + candErr.redactions;

    const incompleteFields = [
      ...(streamOmittedInCapsule(baseline, 'stdout') ? ['baseline.stdout'] : []),
      ...(streamOmittedInCapsule(baseline, 'stderr') ? ['baseline.stderr'] : []),
      ...(streamOmittedInCapsule(candidate, 'stdout') ? ['candidate.stdout'] : []),
      ...(streamOmittedInCapsule(candidate, 'stderr') ? ['candidate.stderr'] : []),
    ];
    const statusNonDeterministic =
      baseline.result.status === 'timeout' ||
      baseline.result.status === 'stopped' ||
      candidate.result.status === 'timeout' ||
      candidate.result.status === 'stopped';
    const statusMatch = baseline.result.status === candidate.result.status;
    // Compare the scrubbed streams, like --target mode, so host-path or secret-only differences match.
    const errorMessageMatch =
      statusMatch && baseline.result.status !== 'success'
        ? scrubStream(baseline.result.errorMessage ?? '', scrubber).text ===
          scrubStream(candidate.result.errorMessage ?? '', scrubber).text
        : true;
    const stdoutMatch = baseOut.text === candOut.text;
    const stderrMatch = baseErr.text === candErr.text;
    const matches = statusMatch && errorMessageMatch && stdoutMatch && stderrMatch;
    const inconclusive = incompleteFields.length > 0 || statusNonDeterministic;
    const verdict: DiffVerdict = inconclusive ? 'inconclusive' : matches ? 'same' : 'changed';

    return emitDiffResult(args, io, {
      mode: 'capsule-pair',
      verdict,
      baseline: {
        capsuleId: baseline.capsuleId,
        status: baseline.result.status,
        sourceHash: baseline.source.contentHash,
      },
      candidate: {
        capsuleId: candidate.capsuleId,
        status: candidate.result.status,
        sourceHash: candidate.source.contentHash,
      },
      comparison: { matches, status: statusMatch, stdout: stdoutMatch, stderr: stderrMatch },
      stdoutDiff: computeLineDiff(baseOut.text, candOut.text),
      stderrDiff: computeLineDiff(baseErr.text, candErr.text),
      redactionCount,
      incompleteFields,
      ...(inconclusive
        ? {
            reason: statusNonDeterministic ? 'non-deterministic-status' : 'incomplete-baseline',
            detail: statusNonDeterministic
              ? 'One or both capsules ended in timeout or stopped status.'
              : 'One or both capsules omitted or truncated stdout/stderr.',
          }
        : {}),
    });
  }

  let candidateSourceHash = '';
  const prepared = await prepareLoadedCapsuleExecution(
    baseline,
    {
      filePath: args.baselinePath,
      timeoutMs: args.timeoutMs,
      env: args.env,
      json: args.json,
      quiet: args.quiet,
      color: args.color,
    },
    io,
    label,
    preflight,
    {
      gate: capsuleVerificationGate,
      resolvePlan: async (recorded, env) => {
        const source = await readRegressionTarget(
          args.rootDirectory ?? process.cwd(),
          args.targetPath!,
          recorded.tab.language,
          MAX_CAPSULE_BYTES
        );
        candidateSourceHash = await computeContentHash(source);
        return resolveCapsuleSource(
          {
            language: recorded.tab.language,
            runtimeMode: recorded.tab.runtimeMode,
            source,
            capsuleId: recorded.capsuleId,
            argvConvention: recorded.input.argvConvention,
          },
          recorded.input.args ?? [],
          env
        );
      },
      classifyResolveError: error =>
        error instanceof RegressionTargetError
          ? {
              reason: 'invalid-regression-target',
              detail: error.message,
              exitCode: CLI_EXIT_CODES.userInputError,
            }
          : null,
    }
  );
  if (!prepared.ok) return prepared.exitCode;

  const result = await executeCliPlan(prepared.plan, {
    ...(baseline.input.stdin !== undefined ? { stdin: baseline.input.stdin } : {}),
    timeoutMs: clampCliRunTimeout(args.timeoutMs),
    env: prepared.env,
  });

  const scrubber = await buildCliHostPathScrubber([
    process.cwd(),
    args.rootDirectory,
    prepared.plan.cwd,
  ]);
  const launchFailed =
    result.reason === 'missing-runtime' ||
    result.reason === 'spawn-failed' ||
    result.reason === 'prepare-failed';

  // Redact full streams before diffing and comparing so baselines from `run --save-capsule` match cleanly.
  const baseOut = scrubStream(baseline.result.stdout ?? '', scrubber);
  const baseErr = scrubStream(baseline.result.stderr ?? '', scrubber);
  const candOut = scrubStream(result.stdout, scrubber);
  const candErr = scrubStream(result.stderr, scrubber);
  const scrubbedTarget = scrubber.scrub(args.targetPath!);
  const detailScrubbed = result.detail ? scrubStream(result.detail, scrubber) : undefined;
  const maxBytes = clampMaxBytes(args.maxBytes);
  const boundedDetail =
    detailScrubbed && utf8ByteLength(detailScrubbed.text) > maxBytes
      ? `${truncateUtf8(detailScrubbed.text, maxBytes)}…`
      : detailScrubbed?.text;
  const detailTruncated = Boolean(detailScrubbed && boundedDetail !== detailScrubbed.text);
  const redactionCount =
    baseOut.redactions +
    baseErr.redactions +
    candOut.redactions +
    candErr.redactions +
    (detailScrubbed?.redactions ?? 0);

  const normalizedRun = { ...result, stdout: candOut.text, stderr: candErr.text };
  const normalizedBaseline: RunCapsuleV1 = {
    ...baseline,
    result: { ...baseline.result, stdout: baseOut.text, stderr: baseErr.text },
  };
  const { comparison, verdict } = strictCapsuleVerdict(normalizedBaseline, normalizedRun);
  const mappedVerdict: DiffVerdict =
    verdict === 'pass' ? 'same' : verdict === 'fail' ? 'changed' : 'inconclusive';
  const exitCodeOverride: CliExitCode | undefined =
    verdict === 'pass'
      ? undefined
      : result.reason === 'missing-runtime'
        ? CLI_EXIT_CODES.unsupportedCapability
        : result.status === 'timeout' ||
            result.status === 'stopped' ||
            result.reason === 'spawn-failed' ||
            result.reason === 'prepare-failed'
          ? CLI_EXIT_CODES.runtimeError
          : undefined;
  const extraTruncatedFields = [
    ...(result.truncated?.stdout ? ['candidate.stdout'] : []),
    ...(result.truncated?.stderr ? ['candidate.stderr'] : []),
    ...(detailTruncated ? ['detail'] : []),
  ];

  return emitDiffResult(args, io, {
    mode: 'target',
    verdict: mappedVerdict,
    baseline: {
      capsuleId: baseline.capsuleId,
      status: baseline.result.status,
      sourceHash: baseline.source.contentHash,
    },
    candidate: {
      target: scrubbedTarget,
      status: result.status,
      sourceHash: candidateSourceHash,
      runtime: result.runtime,
    },
    comparison,
    stdoutDiff: launchFailed ? emptyDiff(false) : computeLineDiff(baseOut.text, candOut.text),
    stderrDiff: launchFailed ? emptyDiff(false) : computeLineDiff(baseErr.text, candErr.text),
    redactionCount,
    extraTruncatedFields,
    ...(exitCodeOverride !== undefined ? { exitCodeOverride } : {}),
    ...(result.reason ? { reason: result.reason } : {}),
    ...(boundedDetail ? { detail: boundedDetail } : {}),
  });
}
