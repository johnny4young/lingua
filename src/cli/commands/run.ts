// SPDX-License-Identifier: MIT
/** `lingua run <file-or-directory>` command. */

import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { redactSecretsFromOutput } from '../../shared/ai/explainError';
import { createHostPathScrubber, type HostPathMapping } from '../../shared/hostPaths';
import { isJavaScriptFamily } from '../../shared/languageFamilies';
import { REDACTION_VERSION } from '../../shared/redaction';
import {
  MAX_CAPSULE_BYTES,
  buildRunCapsule,
  sanitizeRunCapsule,
  utf8ByteLength,
  type RunCapsuleRedactableInput,
} from '../../shared/runCapsule';
import { CLI_EXIT_CODES, type CliExitCode } from '../exit-codes';
import type { CliIo } from '../io';
import { emitCliFailure, renderCliNotice } from '../presentation';
import type { CliColorMode } from '../commandModel';
import { CliEnvironmentError, buildCliRuntimeEnvironment } from '../runtime/environment';
import { clampCliRunTimeout, executeCliPlan, type CliExecutionResult } from '../runtime/execution';
import { CLI_SOURCE_EXTENSIONS, ExecutionTargetError, resolveExecutionTarget } from '../runtime/targets';

export interface RunTargetArgs {
  target: string;
  stdinPath?: string;
  timeoutMs?: number;
  saveCapsulePath?: string;
  cliVersion?: string;
  env: ReadonlyArray<{ key: string; value: string }>;
  programArgs: ReadonlyArray<string>;
  json: boolean;
  quiet: boolean;
  color?: CliColorMode;
}

function safeHomedir(): string | undefined {
  try {
    return os.homedir();
  } catch {
    return undefined;
  }
}

/** Build a host-path scrubber covering provided dirs, tmpdir, homedir, and realpath variants. */
export async function buildCliHostPathScrubber(
  workspaceDirs: ReadonlyArray<string | undefined>
): Promise<{ scrub(text: string): string }> {
  const mappings: HostPathMapping[] = [];
  const addDir = async (dir: string | undefined, token: string) => {
    if (!dir) return;
    mappings.push({ from: dir, to: token });
    try {
      const resolved = await realpath(dir);
      if (resolved !== dir) mappings.push({ from: resolved, to: token });
    } catch {
      // Directory may not exist; raw path mapping still applies.
    }
  };
  for (const dir of workspaceDirs) await addDir(dir, '<workspace>');
  await addDir(os.tmpdir(), '<tmp>');
  await addDir(safeHomedir(), '<home>');
  return createHostPathScrubber(mappings, {
    caseInsensitive: process.platform === 'win32' || process.platform === 'darwin',
  });
}

function languageForFile(filePath: string): string | null {
  const extension = path.extname(filePath).toLowerCase();
  return (
    Object.keys(CLI_SOURCE_EXTENSIONS).find(key =>
      CLI_SOURCE_EXTENSIONS[key]!.includes(extension)
    ) ?? null
  );
}

export async function runTargetCommand(args: RunTargetArgs, io: CliIo): Promise<CliExitCode> {
  // Waiting for piped stdin gets its own --timeout window; the program's clock starts after it.
  const timeoutMs = clampCliRunTimeout(args.timeoutMs);
  let saveCapsuleTarget: { absoluteTarget: string; language: string; sourceContent: string } | undefined;
  if (args.saveCapsulePath !== undefined) {
    if (args.saveCapsulePath.trim().length === 0) {
      return emitPreflightError(
        args,
        io,
        'capsule-write-refused',
        '--save-capsule requires a non-empty file path.',
        CLI_EXIT_CODES.userInputError
      );
    }
    const absoluteTarget = path.resolve(args.target);
    let targetStat;
    try {
      targetStat = await stat(absoluteTarget);
    } catch (error) {
      return emitPreflightError(
        args,
        io,
        'target-not-found',
        `Target was not found: ${args.target} (${errorMessage(error)})`,
        CLI_EXIT_CODES.userInputError
      );
    }
    if (!targetStat.isFile()) {
      return emitPreflightError(
        args,
        io,
        'save-capsule-requires-file',
        '--save-capsule requires a single source file target, not a directory.',
        CLI_EXIT_CODES.userInputError
      );
    }
    const language = languageForFile(absoluteTarget);
    if (!language) {
      return emitPreflightError(
        args,
        io,
        'unsupported-language',
        `--save-capsule does not support file extension "${path.extname(absoluteTarget)}".`,
        CLI_EXIT_CODES.unsupportedCapability
      );
    }
    try {
      const existing = await lstat(args.saveCapsulePath);
      if (!existing.isFile()) {
        return emitPreflightError(
          args,
          io,
          'capsule-write-refused',
          `Refusing to overwrite non-regular file: ${args.saveCapsulePath}`,
          CLI_EXIT_CODES.userInputError
        );
      }
      // Same inode covers the same path, a symlinked target, and hard links to the source.
      if (
        path.resolve(args.saveCapsulePath) === absoluteTarget ||
        (existing.ino !== 0 && existing.dev === targetStat.dev && existing.ino === targetStat.ino)
      ) {
        return emitPreflightError(
          args,
          io,
          'capsule-write-refused',
          `Refusing to overwrite the source file being run: ${args.saveCapsulePath}`,
          CLI_EXIT_CODES.userInputError
        );
      }
    } catch (error) {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) {
        return emitPreflightError(
          args,
          io,
          'capsule-write-refused',
          `Could not inspect --save-capsule destination ${args.saveCapsulePath}: ${errorMessage(error)}`,
          CLI_EXIT_CODES.userInputError
        );
      }
    }
    if (targetStat.size > MAX_CAPSULE_BYTES) {
      return emitPreflightError(
        args,
        io,
        'capsule-source-too-large',
        `Source file exceeds the ${MAX_CAPSULE_BYTES}-byte Run Capsule limit.`,
        CLI_EXIT_CODES.userInputError
      );
    }
    let sourceContent: string;
    try {
      const bytes = await readFile(absoluteTarget);
      if (bytes.byteLength > MAX_CAPSULE_BYTES) {
        return emitPreflightError(
          args,
          io,
          'capsule-source-too-large',
          `Source file exceeds the ${MAX_CAPSULE_BYTES}-byte Run Capsule limit.`,
          CLI_EXIT_CODES.userInputError
        );
      }
      sourceContent = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (error) {
      return emitPreflightError(
        args,
        io,
        'target-read-failed',
        `Could not read UTF-8 source file ${args.target}: ${errorMessage(error)}`,
        CLI_EXIT_CODES.userInputError
      );
    }
    saveCapsuleTarget = { absoluteTarget, language, sourceContent };
  }

  let stdin: string | undefined;
  if (args.stdinPath) {
    try {
      stdin = await io.readFile(args.stdinPath);
    } catch (error) {
      return emitPreflightError(
        args,
        io,
        'stdin-read-failed',
        `Could not read --stdin ${args.stdinPath}: ${errorMessage(error)}`,
        CLI_EXIT_CODES.userInputError
      );
    }
  } else {
    try {
      const piped = await readStdinWithin(io, timeoutMs);
      if (piped === STDIN_TIMED_OUT) {
        return emitPreflightError(
          args,
          io,
          'timeout',
          `Run timed out after ${timeoutMs}ms while waiting for piped stdin to close.`,
          CLI_EXIT_CODES.runtimeError
        );
      }
      stdin = piped ?? undefined;
    } catch (error) {
      return emitPreflightError(
        args,
        io,
        'stdin-read-failed',
        `Could not read stdin: ${errorMessage(error)}`,
        CLI_EXIT_CODES.userInputError
      );
    }
  }

  let env: NodeJS.ProcessEnv;
  try {
    env = buildCliRuntimeEnvironment(args.env);
  } catch (error) {
    const reason =
      error instanceof CliEnvironmentError ? error.reason : 'environment-resolution-failed';
    return emitPreflightError(args, io, reason, errorMessage(error), CLI_EXIT_CODES.userInputError);
  }

  let plan;
  try {
    plan = await resolveExecutionTarget(args.target, args.programArgs, env);
  } catch (error) {
    if (error instanceof ExecutionTargetError) {
      const unsupported = [
        'unsupported-file-type',
        'unsupported-language',
        'unsupported-runtime-mode',
      ].includes(error.reason);
      return emitPreflightError(
        args,
        io,
        error.reason,
        error.message,
        unsupported ? CLI_EXIT_CODES.unsupportedCapability : CLI_EXIT_CODES.userInputError
      );
    }
    return emitPreflightError(
      args,
      io,
      'target-resolution-failed',
      errorMessage(error),
      CLI_EXIT_CODES.internal
    );
  }

  const result = await executeCliPlan(plan, {
    ...(stdin !== undefined ? { stdin } : {}),
    timeoutMs,
    env,
    ...(!args.json ? { onStdout: io.writeStdout, onStderr: io.writeStderr } : {}),
  });

  const extra: Record<string, unknown> = {};
  let saveError: string | undefined;
  const launchFailed =
    result.reason === 'missing-runtime' ||
    result.reason === 'spawn-failed' ||
    result.reason === 'prepare-failed';
  if (saveCapsuleTarget && args.saveCapsulePath !== undefined && launchFailed) {
    const detail = `No capsule was saved because the run did not start (${result.reason}).`;
    extra.saveCapsuleSkipped = { reason: 'launch-failed', detail };
    if (!args.json && !args.quiet) {
      io.writeStderr(`${renderCliNotice(io, args.color, `lingua run: ${detail}`, 'warning')}\n`);
    }
  } else if (saveCapsuleTarget && args.saveCapsulePath !== undefined) {
    const scrubber = await buildCliHostPathScrubber([
      path.dirname(saveCapsuleTarget.absoluteTarget),
      plan.cwd,
    ]);
    const scrubbedStdout = redactSecretsFromOutput(scrubber.scrub(result.stdout));
    const scrubbedStderr = redactSecretsFromOutput(scrubber.scrub(result.stderr));
    const scrubbedDetail =
      result.status !== 'success' && result.detail
        ? redactSecretsFromOutput(scrubber.scrub(result.detail))
        : undefined;
    const scrubbedStdin =
      stdin !== undefined ? redactSecretsFromOutput(scrubber.scrub(stdin)) : undefined;
    const scrubbedArgs = args.programArgs.map(arg => redactSecretsFromOutput(scrubber.scrub(arg)));
    const redactionCount =
      scrubbedStdout.redactedCount +
      scrubbedStderr.redactedCount +
      (scrubbedDetail?.redactedCount ?? 0) +
      (scrubbedStdin?.redactedCount ?? 0) +
      scrubbedArgs.reduce((sum, entry) => sum + entry.redactedCount, 0);

    const built = await buildRunCapsule({
      appVersion: args.cliVersion ?? '0.0.0-dev',
      tab: {
        name: path.basename(saveCapsuleTarget.absoluteTarget),
        language: saveCapsuleTarget.language,
        runtimeMode: isJavaScriptFamily(saveCapsuleTarget.language) ? 'node' : 'local',
        workflowMode: 'run',
      },
      source: { content: saveCapsuleTarget.sourceContent },
      input: {
        ...(scrubbedStdin !== undefined ? { stdin: scrubbedStdin.code } : {}),
        ...(scrubbedArgs.length > 0 ? { args: scrubbedArgs.map(entry => entry.code) } : {}),
        ...(isJavaScriptFamily(saveCapsuleTarget.language) ? { argvConvention: 'file' as const } : {}),
      },
      result: {
        status: result.status,
        durationMs: result.durationMs,
        stdout: scrubbedStdout.code,
        stderr: scrubbedStderr.code,
        ...(scrubbedDetail ? { errorMessage: scrubbedDetail.code } : {}),
      },
      environment: {
        platform: 'desktop',
        runner: result.runtime,
        runtime: isJavaScriptFamily(saveCapsuleTarget.language) ? 'node' : 'local-process',
      },
    });
    const truncatedOmitted = [
      ...(result.truncated?.stdout ? ['result.stdout'] : []),
      ...(result.truncated?.stderr ? ['result.stderr'] : []),
    ];
    const redactedInputs: RunCapsuleRedactableInput[] = [
      ...(scrubbedArgs.some((entry, index) => entry.code !== args.programArgs[index]) ? ['args' as const] : []),
      ...(scrubbedStdin !== undefined && scrubbedStdin.code !== stdin ? ['stdin' as const] : []),
    ];
    const capsule = sanitizeRunCapsule({
      ...built,
      privacy: {
        ...built.privacy,
        // input.* omissions make older verifiers fail closed too.
        omittedFields: [
          ...new Set([
            ...built.privacy.omittedFields,
            ...truncatedOmitted,
            ...redactedInputs.map(name => `input.${name}`),
          ]),
        ],
        ...(redactedInputs.length > 0 ? { redactedInputs } : {}),
      },
    });
    const serialized = `${JSON.stringify(capsule, null, 2)}\n`;
    if (utf8ByteLength(serialized) > MAX_CAPSULE_BYTES) {
      saveError = `Serialized Run Capsule exceeds the ${MAX_CAPSULE_BYTES}-byte limit.`;
    } else {
      try {
        await io.writeFile(args.saveCapsulePath, serialized);
      } catch (error) {
        saveError = `Could not write --save-capsule ${args.saveCapsulePath}: ${errorMessage(error)}`;
      }
    }
    if (saveError !== undefined) {
      extra.saveCapsuleError = { reason: 'capsule-write-failed', detail: saveError };
      // A failed save fails the command even when the program itself succeeded.
      if (result.status === 'success') {
        Object.assign(extra, { ok: false, reason: 'capsule-write-failed', detail: saveError });
      }
    } else {
      extra.savedCapsule = {
        path: args.saveCapsulePath,
        capsuleId: capsule.capsuleId,
        redaction: { version: REDACTION_VERSION, count: redactionCount },
        ...(redactedInputs.length > 0 ? { redactedInputs } : {}),
      };
      if (!args.json && !args.quiet) {
        io.writeStderr(
          `${renderCliNotice(
            io,
            args.color,
            `lingua run: saved capsule ${args.saveCapsulePath} (${capsule.capsuleId}, redactions=${redactionCount}${
            redactedInputs.length > 0 ? `, redacted inputs=${redactedInputs.join(',')}` : ''
          })`,
            'success'
          )}\n`
        );
      }
    }
  }

  emitExecution(args, io, result, extra, 'lingua run', !args.json);
  if (saveError !== undefined) {
    if (!args.json) {
      emitCliFailure(io, args, { label: 'lingua run', reason: 'capsule-write-failed', detail: saveError });
    }
    return CLI_EXIT_CODES.runtimeError;
  }
  if (result.status === 'success') return CLI_EXIT_CODES.ok;
  if (result.reason === 'missing-runtime') return CLI_EXIT_CODES.unsupportedCapability;
  return CLI_EXIT_CODES.runtimeError;
}

export function emitExecution(
  args: Pick<RunTargetArgs, 'json' | 'quiet' | 'color'>,
  io: CliIo,
  result: CliExecutionResult,
  extra: Record<string, unknown> = {},
  label = 'lingua run',
  streamsAlreadyEmitted = false
): void {
  if (args.json) {
    const failure =
      result.status === 'success'
        ? {}
        : {
            reason: result.reason ?? result.status,
            detail: result.detail ?? `Run failed with status ${result.status}.`,
            ...(result.recovery ? { recovery: result.recovery } : {}),
          };
    io.writeStdout(
      `${JSON.stringify({ ok: result.status === 'success', ...extra, ...failure, run: result })}\n`
    );
    return;
  }
  if (!streamsAlreadyEmitted && result.stdout) io.writeStdout(result.stdout);
  if (!streamsAlreadyEmitted && result.stderr) io.writeStderr(result.stderr);
  if (result.status !== 'success' && !args.quiet) {
    const detail = result.detail ?? `Run failed with status ${result.status}.`;
    emitCliFailure(io, args, {
      label,
      reason: result.reason ?? result.status,
      detail,
    });
  }
}

export function emitPreflightError(
  args: Pick<RunTargetArgs, 'json' | 'quiet' | 'color'>,
  io: CliIo,
  reason: string,
  detail: string,
  exitCode: CliExitCode,
  extra: Record<string, unknown> = {},
  label = 'lingua run'
): CliExitCode {
  emitCliFailure(io, args, { label, reason, detail, extra });
  return exitCode;
}

const STDIN_TIMED_OUT = Symbol('stdin-timed-out');

async function readStdinWithin(
  io: CliIo,
  timeoutMs: number
): Promise<string | null | typeof STDIN_TIMED_OUT> {
  const controller = new AbortController();
  const reading = io.readStdin({ signal: controller.signal });
  // The aborted read may still reject after the race settles.
  reading.catch(() => {});
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<typeof STDIN_TIMED_OUT>(resolve => {
    timer = setTimeout(() => {
      resolve(STDIN_TIMED_OUT);
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([reading, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
