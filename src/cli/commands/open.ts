// SPDX-License-Identifier: MIT
/**
 * `lingua open <path>`: hand a local file, directory, or Run Capsule off to
 * Lingua Desktop via the `lingua://` deep-link contract.
 */

import { execFile } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import path from 'node:path';

import { redactSecretsFromOutput } from '../../shared/ai/explainError';
import {
  buildLinguaOpenDeepLink,
  type LinguaOpenDeepLinkKind,
} from '../../shared/deepLinks';
import { REDACTION_VERSION } from '../../shared/redaction';
import {
  MAX_CAPSULE_BYTES,
  parseRunCapsule,
  summarizeRunCapsule,
} from '../../shared/runCapsule';
import type { CliColorMode } from '../commandModel';
import { CLI_EXIT_CODES, type CliExitCode } from '../exit-codes';
import type { CliIo } from '../io';
import {
  buildEvidenceEnvelope,
  neutralizeControlCharacters,
  renderCliNotice,
  renderCliSuccess,
  styleCliText,
} from '../presentation';
import { buildCliHostPathScrubber } from './run';

const LAUNCH_TIMEOUT_MS = 10_000;
const LABEL = 'lingua open';
const APPROVAL_NOTE =
  'Desktop opens only files or projects already approved in Lingua Desktop.';

export interface OpenCommandArgs {
  targetPath: string;
  dryRun: boolean;
  json: boolean;
  quiet: boolean;
  color?: CliColorMode;
}

export interface OpenCommandDeps {
  openUrl?: (url: string) => Promise<void>;
  platform?: NodeJS.Platform;
}

type OpenTargetKind = 'file' | 'capsule' | 'project';
type OpenAction = 'open' | 'capsule' | 'project';

interface OpenCapsuleInfo {
  readonly id: string;
  readonly summary: string;
}

class OpenLauncherError extends Error {
  readonly reason: 'unsupported-platform' | 'desktop-unavailable' | 'open-failed';
  readonly exitCode: CliExitCode;

  constructor(
    reason: 'unsupported-platform' | 'desktop-unavailable' | 'open-failed',
    message: string,
    exitCode: CliExitCode,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = 'OpenLauncherError';
    this.reason = reason;
    this.exitCode = exitCode;
  }
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function execLauncher(command: string, args: ReadonlyArray<string>, windowsHide = false): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      { timeout: LAUNCH_TIMEOUT_MS, encoding: 'utf8', windowsHide },
      (error, _stdout, stderr) => {
        if (!error) {
          resolve();
          return;
        }
        const code = errorCode(error);
        if (code === 'ENOENT') {
          reject(
            new OpenLauncherError(
              'desktop-unavailable',
              `Could not find "${command}" to open the lingua:// link. ${APPROVAL_NOTE}`,
              CLI_EXIT_CODES.unsupportedCapability,
              { cause: error }
            )
          );
          return;
        }
        const stderrText = typeof stderr === 'string' ? stderr.trim() : '';
        const detail = stderrText ? `${error.message}: ${stderrText}` : error.message;
        reject(
          new OpenLauncherError(
            'open-failed',
            `Failed to launch Lingua Desktop (${detail}). ${APPROVAL_NOTE}`,
            CLI_EXIT_CODES.runtimeError,
            { cause: error }
          )
        );
      }
    );
  });
}

async function launchDeepLinkUrl(url: string, platform: NodeJS.Platform): Promise<void> {
  if (!url.startsWith('lingua://') || /[\0\r\n]/u.test(url)) {
    throw new OpenLauncherError(
      'open-failed',
      'Refused to launch an invalid lingua:// deep link.',
      CLI_EXIT_CODES.runtimeError
    );
  }
  if (platform === 'darwin') {
    await execLauncher('open', [url]);
    return;
  }
  if (platform === 'linux') {
    await execLauncher('xdg-open', [url]);
    return;
  }
  if (platform === 'win32') {
    await execLauncher('rundll32.exe', ['url.dll,FileProtocolHandler', url], true);
    return;
  }
  throw new OpenLauncherError(
    'unsupported-platform',
    `Opening lingua:// links is not supported on platform "${platform}".`,
    CLI_EXIT_CODES.unsupportedCapability
  );
}

function scrubAndRedact(
  value: string,
  scrubber: { scrub(text: string): string }
): { text: string; count: number } {
  const scrubbed = scrubber.scrub(value);
  const redacted = redactSecretsFromOutput(scrubbed);
  return {
    text: neutralizeControlCharacters(redacted.code),
    count: redacted.redactedCount,
  };
}

function emitOpenFailure(
  args: OpenCommandArgs,
  io: CliIo,
  reason: string,
  rawDetail: string,
  scrubber: { scrub(text: string): string },
  exitCode: CliExitCode
): CliExitCode {
  const detail = scrubAndRedact(rawDetail, scrubber);
  if (args.json) {
    const payload = buildEvidenceEnvelope({
      kind: 'open',
      ok: false,
      status: 'error',
      redaction: { version: REDACTION_VERSION, count: detail.count },
      truncated: false,
      untrusted: [],
      data: {
        command: 'open',
        reason,
        detail: detail.text,
      },
    });
    io.writeStdout(`${JSON.stringify(payload)}\n`);
    return exitCode;
  }
  if (!args.quiet) {
    const labelText = styleCliText(io, args.color, 'stderr', 'bold', LABEL);
    const markerText = styleCliText(io, args.color, 'stderr', 'red', `error[${reason}]`);
    io.writeStderr(`${labelText}: ${markerText}: ${detail.text}\n`);
  }
  return exitCode;
}

export async function runOpenCommand(
  args: OpenCommandArgs,
  io: CliIo,
  deps: OpenCommandDeps = {}
): Promise<CliExitCode> {
  const trimmedTarget = args.targetPath.trim();
  const baseScrubber = await buildCliHostPathScrubber([process.cwd()]);
  if (trimmedTarget.length === 0) {
    return emitOpenFailure(
      args,
      io,
      'missing-target',
      'lingua open requires a non-empty file or directory path.',
      baseScrubber,
      CLI_EXIT_CODES.userInputError
    );
  }

  const resolved = path.resolve(trimmedTarget);
  let initialStat;
  try {
    initialStat = await lstat(resolved);
  } catch (error) {
    const code = errorCode(error);
    const reason = code === 'ENOENT' ? 'target-not-found' : 'target-unreadable';
    const detail =
      code === 'ENOENT'
        ? `Target was not found: ${trimmedTarget}`
        : `Could not inspect target "${trimmedTarget}": ${errorMessage(error)}`;
    return emitOpenFailure(args, io, reason, detail, baseScrubber, CLI_EXIT_CODES.userInputError);
  }

  if (initialStat.isSymbolicLink()) {
    return emitOpenFailure(
      args,
      io,
      'symlink-not-allowed',
      'lingua open refuses symbolic links.',
      baseScrubber,
      CLI_EXIT_CODES.userInputError
    );
  }
  if (!initialStat.isFile() && !initialStat.isDirectory()) {
    return emitOpenFailure(
      args,
      io,
      'unsupported-target',
      'lingua open accepts a regular file or directory.',
      baseScrubber,
      CLI_EXIT_CODES.userInputError
    );
  }

  let canonicalPath: string;
  try {
    canonicalPath = await io.realPath(resolved);
  } catch (error) {
    return emitOpenFailure(
      args,
      io,
      'target-unreadable',
      `Could not resolve target "${trimmedTarget}": ${errorMessage(error)}`,
      baseScrubber,
      CLI_EXIT_CODES.userInputError
    );
  }

  let canonicalStat;
  try {
    canonicalStat = await lstat(canonicalPath);
  } catch (error) {
    return emitOpenFailure(
      args,
      io,
      'target-unreadable',
      `Could not inspect resolved target: ${errorMessage(error)}`,
      baseScrubber,
      CLI_EXIT_CODES.userInputError
    );
  }
  if (canonicalStat.isSymbolicLink() || (!canonicalStat.isFile() && !canonicalStat.isDirectory())) {
    return emitOpenFailure(
      args,
      io,
      canonicalStat.isSymbolicLink() ? 'symlink-not-allowed' : 'unsupported-target',
      'lingua open accepts a regular file or directory.',
      baseScrubber,
      CLI_EXIT_CODES.userInputError
    );
  }

  const rootDir = canonicalStat.isDirectory() ? canonicalPath : path.dirname(canonicalPath);
  const scrubber = await buildCliHostPathScrubber([rootDir, process.cwd()]);

  let targetKind: OpenTargetKind = canonicalStat.isDirectory() ? 'project' : 'file';
  let deepLinkKind: LinguaOpenDeepLinkKind = canonicalStat.isDirectory() ? 'open-project' : 'open-file';
  let action: OpenAction = canonicalStat.isDirectory() ? 'project' : 'open';
  let capsule: OpenCapsuleInfo | undefined;
  let redactionCount = 0;

  if (
    canonicalStat.isFile() &&
    path.extname(canonicalPath).toLowerCase() === '.json' &&
    canonicalStat.size > 0 &&
    canonicalStat.size <= MAX_CAPSULE_BYTES
  ) {
    try {
      const bytes = await io.readFileBytes(canonicalPath);
      const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      const parsed = parseRunCapsule(raw);
      if (parsed.ok) {
        const cleanId = scrubAndRedact(parsed.value.capsuleId, scrubber);
        const cleanSummary = scrubAndRedact(summarizeRunCapsule(parsed.value), scrubber);
        redactionCount += cleanId.count + cleanSummary.count;
        targetKind = 'capsule';
        deepLinkKind = 'open-capsule';
        action = 'capsule';
        capsule = {
          id: cleanId.text,
          summary: cleanSummary.text,
        };
      }
    } catch {
      // Non-UTF-8 or unreadable JSON falls back to opening as a regular file.
    }
  }

  let deepLinkUrl: string;
  try {
    deepLinkUrl = buildLinguaOpenDeepLink(deepLinkKind, canonicalPath);
  } catch (error) {
    return emitOpenFailure(
      args,
      io,
      'invalid-target',
      `Could not build deep link for target: ${errorMessage(error)}`,
      scrubber,
      CLI_EXIT_CODES.userInputError
    );
  }

  let launched = false;
  if (!args.dryRun) {
    const platform = deps.platform ?? process.platform;
    try {
      if (deps.openUrl) {
        if (!deepLinkUrl.startsWith('lingua://') || /[\0\r\n]/u.test(deepLinkUrl)) {
          throw new OpenLauncherError(
            'open-failed',
            'Refused to launch an invalid lingua:// deep link.',
            CLI_EXIT_CODES.runtimeError
          );
        }
        await deps.openUrl(deepLinkUrl);
      } else {
        await launchDeepLinkUrl(deepLinkUrl, platform);
      }
      launched = true;
    } catch (error) {
      if (error instanceof OpenLauncherError) {
        return emitOpenFailure(args, io, error.reason, error.message, scrubber, error.exitCode);
      }
      return emitOpenFailure(
        args,
        io,
        'open-failed',
        `Failed to launch Lingua Desktop (${errorMessage(error)}). ${APPROVAL_NOTE}`,
        scrubber,
        CLI_EXIT_CODES.runtimeError
      );
    }
  }

  const scrubbedTarget = scrubAndRedact(canonicalPath, scrubber);
  redactionCount += scrubbedTarget.count;

  if (args.json) {
    const payload = buildEvidenceEnvelope({
      kind: 'open',
      ok: true,
      status: args.dryRun ? 'dry-run' : 'launched',
      redaction: { version: REDACTION_VERSION, count: redactionCount },
      truncated: false,
      untrusted: ['target', ...(capsule ? ['capsule.summary'] : [])],
      data: {
        command: 'open',
        targetKind,
        target: scrubbedTarget.text,
        scheme: 'lingua',
        action,
        dryRun: args.dryRun,
        launched,
        ...(capsule ? { capsule } : {}),
      },
    });
    io.writeStdout(`${JSON.stringify(payload)}\n`);
    return CLI_EXIT_CODES.ok;
  }

  if (!args.quiet) {
    const verb = args.dryRun ? 'would open' : 'opened';
    const message = `${LABEL}: ${verb} ${targetKind} ${scrubbedTarget.text} (lingua://${action})`;
    io.writeStdout(
      `${args.dryRun ? renderCliNotice(io, args.color, message) : renderCliSuccess(io, args.color, message)}\n`
    );
    io.writeStderr(`${renderCliNotice(io, args.color, `${LABEL}: ${APPROVAL_NOTE}`)}\n`);
  }
  return CLI_EXIT_CODES.ok;
}
