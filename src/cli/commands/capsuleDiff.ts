// SPDX-License-Identifier: MIT
/**
 * `lingua capsule diff <baseline> [<candidate> | --target <file>]`:
 * bounded, redacted unified diff between two Run Capsules or between a
 * baseline Run Capsule and a fresh execution of a local source file.
 */

import os from 'node:os';

import { redactSecretsFromOutput } from '../../shared/ai/explainError';
import { MAX_REGRESSION_SUITE_BYTES } from '../../shared/capsuleRegressionSuite';
import { createHostPathScrubber } from '../../shared/hostPaths';
import { computeLineDiff, type LineDiffHunk, type StreamLineDiff } from '../../shared/lineDiff';
import { REDACTION_VERSION } from '../../shared/redaction';
import { computeContentHash, type RunCapsuleV1 } from '../../shared/runCapsule';
import { utf8ByteLength } from '../../shared/utf8';
import type { CliColorMode } from '../commandModel';
import { CLI_EXIT_CODES, type CliExitCode } from '../exit-codes';
import type { CliIo } from '../io';
import {
  buildEvidenceEnvelope,
  neutralizeControlCharacters,
  renderCliNotice,
  renderCliSuccess,
} from '../presentation';
import { DEFAULT_CLI_RUN_TIMEOUT_MS, executeCliPlan } from '../runtime/execution';
import { RegressionTargetError, readRegressionTarget } from '../runtime/regressionTargets';
import { resolveCapsuleSource } from '../runtime/targets';
import { loadCapsule, prepareLoadedCapsuleExecution } from './capsule';
import { capsuleVerificationGate, strictCapsuleVerdict } from './capsuleVerify';
import { emitPreflightError } from './run';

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
  readonly redactions: number;
}

type DiffVerdict = 'same' | 'changed' | 'inconclusive';

const label = 'lingua capsule diff';

function scrubHunk(
  hunk: LineDiffHunk,
  scrubber: { scrub(text: string): string }
): { hunk: LineDiffHunk; redactions: number; bytes: number } {
  let redactions = 0;
  const lines = hunk.lines.map(line => {
    const prefix = line.slice(0, 2);
    const body = line.slice(2);
    const redacted = redactSecretsFromOutput(scrubber.scrub(body));
    redactions += redacted.redactedCount;
    return `${prefix}${redacted.code}`;
  });
  const scrubbed: LineDiffHunk = { ...hunk, lines };
  return { hunk: scrubbed, redactions, bytes: utf8ByteLength(JSON.stringify(scrubbed)) };
}

function packStreamDiff(
  diff: StreamLineDiff,
  maxBytes: number,
  scrubber: { scrub(text: string): string }
): ScannedStreamDiff {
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
      redactions: 0,
    };
  }
  const hunks: LineDiffHunk[] = [];
  let usedBytes = 0;
  let redactions = 0;
  let omittedHunks = 0;
  for (let i = 0; i < diff.hunks.length; i += 1) {
    const scrubbed = scrubHunk(diff.hunks[i]!, scrubber);
    redactions += scrubbed.redactions;
    if (usedBytes + scrubbed.bytes <= maxBytes) {
      hunks.push(scrubbed.hunk);
      usedBytes += scrubbed.bytes;
    } else {
      omittedHunks = diff.hunks.length - i;
      break;
    }
  }
  return {
    matches: false,
    firstDiffLine: diff.firstDiffLine,
    baselineLines: diff.baselineLines,
    candidateLines: diff.candidateLines,
    hunks,
    omittedHunks,
    truncated: omittedHunks > 0,
    usedBytes,
    redactions,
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
    exitCodeOverride?: CliExitCode;
    reason?: string;
    detail?: string;
  }
): CliExitCode {
  const maxBytes = args.maxBytes ?? DEFAULT_CAPSULE_DIFF_MAX_BYTES;
  const scrubber = createHostPathScrubber(
    [
      { from: process.cwd(), to: '<workspace>' },
      { from: os.homedir(), to: '<home>' },
    ],
    { caseInsensitive: process.platform === 'win32' || process.platform === 'darwin' }
  );

  // Reserve up to 25% of the budget for stderr when both streams differ.
  const bothDiffer = !payload.stdoutDiff.matches && !payload.stderrDiff.matches;
  const stdoutCap = bothDiffer ? Math.floor(maxBytes * 0.75) : maxBytes;
  const stdoutPack = packStreamDiff(payload.stdoutDiff, stdoutCap, scrubber);
  const stderrRemaining = Math.max(0, maxBytes - stdoutPack.usedBytes);
  const stderrPack = packStreamDiff(payload.stderrDiff, stderrRemaining, scrubber);
  const usedBytes = stdoutPack.usedBytes + stderrPack.usedBytes;
  const redactionCount = stdoutPack.redactions + stderrPack.redactions;
  const truncatedFields = [
    ...(stdoutPack.truncated ? ['diff.stdout'] : []),
    ...(stderrPack.truncated ? ['diff.stderr'] : []),
  ];
  const truncated = truncatedFields.length > 0;
  const untrusted = [
    ...(!payload.stdoutDiff.matches ? ['diff.stdout'] : []),
    ...(!payload.stderrDiff.matches ? ['diff.stderr'] : []),
  ];

  const sourceMatches = payload.baseline.sourceHash === payload.candidate.sourceHash;
  const envelope = buildEvidenceEnvelope({
    kind: 'capsule-diff',
    ok: payload.verdict === 'same',
    status: payload.verdict,
    redaction: { version: REDACTION_VERSION, count: redactionCount },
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
      if (payload.detail) io.writeStderr(`${renderCliNotice(io, args.color, payload.detail, 'warning')}\n`);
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

export async function runDiffCapsuleCommand(
  args: DiffCapsuleArgs,
  io: CliIo
): Promise<CliExitCode> {
  const preflight = { command: 'capsule-diff', verdict: 'inconclusive' };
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

  if (args.targetPath === undefined) {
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
    const statusMatch = baseline.result.status === candidate.result.status;
    const baseOut = baseline.result.stdout ?? '';
    const candOut = candidate.result.stdout ?? '';
    const baseErr = baseline.result.stderr ?? '';
    const candErr = candidate.result.stderr ?? '';
    const stdoutMatch = baseOut === candOut;
    const stderrMatch = baseErr === candErr;
    const matches = statusMatch && stdoutMatch && stderrMatch;
    return emitDiffResult(args, io, {
      mode: 'capsule-pair',
      verdict: matches ? 'same' : 'changed',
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
      stdoutDiff: computeLineDiff(baseOut, candOut),
      stderrDiff: computeLineDiff(baseErr, candErr),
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
          MAX_REGRESSION_SUITE_BYTES
        );
        candidateSourceHash = await computeContentHash(source);
        return resolveCapsuleSource(
          {
            language: recorded.tab.language,
            runtimeMode: recorded.tab.runtimeMode,
            source,
            capsuleId: recorded.capsuleId,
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
    timeoutMs: args.timeoutMs ?? DEFAULT_CLI_RUN_TIMEOUT_MS,
    env: prepared.env,
  });
  const { comparison, verdict } = strictCapsuleVerdict(baseline, result);
  const mappedVerdict: DiffVerdict =
    verdict === 'pass' ? 'same' : verdict === 'fail' ? 'changed' : 'inconclusive';
  const exitCodeOverride: CliExitCode | undefined =
    result.reason === 'missing-runtime'
      ? CLI_EXIT_CODES.unsupportedCapability
      : result.status === 'timeout' ||
          result.status === 'stopped' ||
          result.reason === 'spawn-failed' ||
          result.reason === 'prepare-failed'
        ? CLI_EXIT_CODES.runtimeError
        : undefined;

  return emitDiffResult(args, io, {
    mode: 'target',
    verdict: mappedVerdict,
    baseline: {
      capsuleId: baseline.capsuleId,
      status: baseline.result.status,
      sourceHash: baseline.source.contentHash,
    },
    candidate: {
      target: args.targetPath,
      status: result.status,
      sourceHash: candidateSourceHash,
      runtime: result.runtime,
    },
    comparison,
    stdoutDiff: computeLineDiff(baseline.result.stdout ?? '', result.stdout),
    stderrDiff: computeLineDiff(baseline.result.stderr ?? '', result.stderr),
    ...(exitCodeOverride !== undefined ? { exitCodeOverride } : {}),
    ...(result.reason ? { reason: result.reason } : {}),
    ...(result.detail ? { detail: result.detail } : {}),
  });
}
