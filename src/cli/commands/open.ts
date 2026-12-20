// SPDX-License-Identifier: MIT
/**
 * `lingua open <path>`: hand a local file, directory, or Run Capsule off to
 * Lingua Desktop via the `lingua://` deep-link contract.
 */

import { execFile, spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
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
const WIN32_MAX_DEEP_LINK_URL_LENGTH = 2_048;
const LABEL = 'lingua open';
const APPROVAL_NOTE =
  'Desktop opens only files or projects already approved in Lingua Desktop.';
const LINGUA_URL_IN_TEXT_RE = /lingua:\/\/\S+/giu;

/** Replace raw deep-link URLs (which carry percent-encoded host paths) before logging. */
export function sanitizeLauncherDetail(text: string, action: OpenAction): string {
  return text.replace(LINGUA_URL_IN_TEXT_RE, `lingua://${action}`);
}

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

type OpenLauncherReason =
  | 'unsupported-platform'
  | 'desktop-unavailable'
  | 'invalid-target'
  | 'open-failed';

class OpenLauncherError extends Error {
  readonly reason: OpenLauncherReason;
  readonly exitCode: CliExitCode;

  constructor(
    reason: OpenLauncherReason,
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

function execLauncher(
  command: string,
  args: ReadonlyArray<string>,
  action: OpenAction,
  options?: { windowsHide?: boolean; env?: NodeJS.ProcessEnv }
): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      {
        timeout: LAUNCH_TIMEOUT_MS,
        encoding: 'utf8',
        windowsHide: options?.windowsHide ?? false,
        ...(options?.env ? { env: options.env } : {}),
      },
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
              `Could not find "${command}" to open the lingua://${action} link. ${APPROVAL_NOTE}`,
              CLI_EXIT_CODES.unsupportedCapability,
              { cause: error }
            )
          );
          return;
        }
        const statusParts: string[] = [];
        if (error.killed) statusParts.push('timed out');
        if (typeof error.code === 'number') statusParts.push(`exit ${error.code}`);
        else if (typeof code === 'string' && code.length > 0) statusParts.push(`code ${code}`);
        if (error.signal) statusParts.push(`signal ${error.signal}`);
        const status = statusParts.length > 0 ? statusParts.join(', ') : 'non-zero exit';
        const stderrText =
          typeof stderr === 'string' ? sanitizeLauncherDetail(stderr.trim(), action) : '';
        const detail = stderrText ? `${command} ${status}: ${stderrText}` : `${command} ${status}`;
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

function spawnDetachedLauncher(command: string, args: ReadonlyArray<string>, action: OpenAction): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const child = spawn(command, [...args], {
      detached: true,
      stdio: 'ignore',
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      reject(
        new OpenLauncherError(
          'open-failed',
          `Failed to launch Lingua Desktop (${command} timed out). ${APPROVAL_NOTE}`,
          CLI_EXIT_CODES.runtimeError
        )
      );
    }, LAUNCH_TIMEOUT_MS);
    timer.unref?.();

    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.unref();
      cb();
    };

    child.once('error', error => {
      const code = errorCode(error);
      if (code === 'ENOENT') {
        finish(() =>
          reject(
            new OpenLauncherError(
              'desktop-unavailable',
              `Could not find "${command}" to open the lingua://${action} link. ${APPROVAL_NOTE}`,
              CLI_EXIT_CODES.unsupportedCapability,
              { cause: error }
            )
          )
        );
        return;
      }
      finish(() =>
        reject(
          new OpenLauncherError(
            'open-failed',
            `Failed to launch Lingua Desktop (${command} failed${code ? `: ${code}` : ''}). ${APPROVAL_NOTE}`,
            CLI_EXIT_CODES.runtimeError,
            { cause: error }
          )
        )
      );
    });

    child.once('exit', (exitCode, signal) => {
      if (exitCode === 0) {
        finish(resolve);
        return;
      }
      const status = signal ? `signal ${signal}` : `exit ${exitCode ?? 'unknown'}`;
      finish(() =>
        reject(
          new OpenLauncherError(
            'open-failed',
            `Failed to launch Lingua Desktop (${command} ${status}). ${APPROVAL_NOTE}`,
            CLI_EXIT_CODES.runtimeError
          )
        )
      );
    });
  });
}

async function launchDeepLinkUrl(
  url: string,
  platform: NodeJS.Platform,
  action: OpenAction
): Promise<void> {
  if (!url.startsWith('lingua://') || /[\0\r\n]/u.test(url)) {
    throw new OpenLauncherError(
      'open-failed',
      'Refused to launch an invalid lingua:// deep link.',
      CLI_EXIT_CODES.runtimeError
    );
  }
  if (platform === 'win32' && url.length > WIN32_MAX_DEEP_LINK_URL_LENGTH) {
    throw new OpenLauncherError(
      'invalid-target',
      `Deep-link URL exceeds the Windows ${WIN32_MAX_DEEP_LINK_URL_LENGTH}-character limit.`,
      CLI_EXIT_CODES.userInputError
    );
  }
  if (platform === 'darwin') {
    await execLauncher('open', [url], action);
    return;
  }
  if (platform === 'linux') {
    // Avoid execFile hanging on inherited stdio pipes when xdg-open starts Electron cold.
    await spawnDetachedLauncher('xdg-open', [url], action);
    return;
  }
  if (platform === 'win32') {
    // Pass the URL via env so PowerShell never parses characters in the target path.
    await execLauncher(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', 'Start-Process -FilePath $env:LINGUA_OPEN_URL -ErrorAction Stop'],
      action,
      { windowsHide: true, env: { ...process.env, LINGUA_OPEN_URL: url } }
    );
    return;
  }
  throw new OpenLauncherError(
    'unsupported-platform',
    `Opening lingua:// links is not supported on platform "${platform}".`,
    CLI_EXIT_CODES.unsupportedCapability
  );
}

async function readBoundedRegularFile(filePath: string, maxBytes: number): Promise<Uint8Array | null> {
  const handle = await open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0 || info.size > maxBytes) return null;
    const buffer = Buffer.alloc(maxBytes + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset <= 0 || offset > maxBytes) return null;
    return buffer.subarray(0, offset);
  } finally {
    await handle.close().catch(() => undefined);
  }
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
      untrusted: ['detail'],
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
  const rawTarget = args.targetPath;
  const baseScrubber = await buildCliHostPathScrubber([process.cwd()]);
  if (rawTarget.trim().length === 0) {
    return emitOpenFailure(
      args,
      io,
      'missing-target',
      'lingua open requires a non-empty file or directory path.',
      baseScrubber,
      CLI_EXIT_CODES.userInputError
    );
  }

  const resolved = path.resolve(rawTarget);
  let initialStat;
  try {
    initialStat = await lstat(resolved);
  } catch (error) {
    const code = errorCode(error);
    const reason = code === 'ENOENT' ? 'target-not-found' : 'target-unreadable';
    const detail =
      code === 'ENOENT'
        ? `Target was not found: ${rawTarget}`
        : `Could not inspect target "${rawTarget}": ${errorMessage(error)}`;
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
      `Could not resolve target "${rawTarget}": ${errorMessage(error)}`,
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
      const bytes = await readBoundedRegularFile(canonicalPath, MAX_CAPSULE_BYTES);
      if (bytes !== null) {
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
      }
    } catch {
      // Non-UTF-8, symlink race, or unreadable JSON falls back to opening as a regular file.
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
        await launchDeepLinkUrl(deepLinkUrl, platform, action);
      }
      launched = true;
    } catch (error) {
      if (error instanceof OpenLauncherError) {
        return emitOpenFailure(
          args,
          io,
          error.reason,
          sanitizeLauncherDetail(error.message, action),
          scrubber,
          error.exitCode
        );
      }
      return emitOpenFailure(
        args,
        io,
        'open-failed',
        `Failed to launch Lingua Desktop (${sanitizeLauncherDetail(errorMessage(error), action)}). ${APPROVAL_NOTE}`,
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
      untrusted: ['target', ...(capsule ? ['capsule.id', 'capsule.summary'] : [])],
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
