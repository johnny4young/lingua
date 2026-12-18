import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { isSea } from 'node:sea';
import { CLI_TOP_LEVEL_COMMANDS, type CliColorMode } from '../commandModel';
import { CLI_EXIT_CODES, type CliExitCode } from '../exit-codes';
import type { CliIo } from '../io';
import { readLocalMcpSessionFile, resolveLocalMcpSessionPath } from '../runtime/localMcpSessionFile';
import { findExecutableOnPath } from '../runtime/targets';
import { resolvePythonInterpreter } from '../../shared/python/interpreter';

const PROBE_TIMEOUT_MS = 1_500;

interface RuntimeCapabilityEntry {
  readonly available: boolean;
  readonly version?: string;
}

function runVersionProbe(executable: string, args: readonly string[]): Promise<string | undefined> {
  return new Promise(resolve => {
    execFile(
      executable,
      [...args],
      { timeout: PROBE_TIMEOUT_MS, encoding: 'utf8', windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          resolve(undefined);
          return;
        }
        const combined = `${stdout ?? ''}\n${stderr ?? ''}`.trim();
        const firstLine = combined.split(/\r?\n/u).find(line => line.trim().length > 0)?.trim();
        resolve(firstLine);
      }
    );
  });
}

async function probeExecutableRuntime(
  executable: string,
  versionArgs: readonly string[]
): Promise<RuntimeCapabilityEntry> {
  const found = await findExecutableOnPath(executable);
  if (!found) return { available: false };
  const version = await runVersionProbe(found, versionArgs);
  return version ? { available: true, version } : { available: false };
}

async function verifyExplicitExecutable(commandPath: string): Promise<string | null> {
  try {
    const info = await stat(commandPath);
    if (!info.isFile()) return null;
    if (process.platform !== 'win32') {
      await access(commandPath, fsConstants.X_OK);
    }
    return commandPath;
  } catch {
    return null;
  }
}

async function probePythonRuntime(): Promise<RuntimeCapabilityEntry> {
  const resolved = await resolvePythonInterpreter(
    { startDirectory: process.cwd(), platform: process.platform, env: process.env, walkUp: true, respectPythonEnv: true },
    async candidate => {
      if (candidate.source === 'path') {
        return await findExecutableOnPath(candidate.command);
      }
      if (!candidate.command.includes('/') && !candidate.command.includes('\\')) {
        return await findExecutableOnPath(candidate.command);
      }
      return await verifyExplicitExecutable(candidate.command);
    }
  );
  if (!resolved) return { available: false };
  const version = await runVersionProbe(resolved, ['--version']);
  return version ? { available: true, version } : { available: false };
}

async function probeNodeRuntime(): Promise<RuntimeCapabilityEntry> {
  if (!isSea()) {
    return { available: true, version: process.version };
  }
  return probeExecutableRuntime('node', ['--version']);
}

export interface CapabilitiesOptions {
  readonly json: boolean;
  readonly quiet: boolean;
  readonly color: CliColorMode;
  readonly cliVersion: string;
  readonly sessionFile?: string;
}

export async function runCapabilitiesCommand(
  options: CapabilitiesOptions,
  io: CliIo
): Promise<CliExitCode> {
  const sessionPath = options.sessionFile ?? resolveLocalMcpSessionPath();
  const [node, python, go, rustc, cargo, ruby, lua, session] = await Promise.all([
    probeNodeRuntime(),
    probePythonRuntime(),
    probeExecutableRuntime('go', ['version']),
    probeExecutableRuntime('rustc', ['--version']),
    probeExecutableRuntime('cargo', ['--version']),
    probeExecutableRuntime('ruby', ['--version']),
    probeExecutableRuntime('lua', ['-v']),
    readLocalMcpSessionFile(sessionPath),
  ]);

  const desktopMcp = session
    ? {
        available: true,
        projectName: session.projectName,
        sharesWorkbench: session.sharesWorkbench,
      }
    : { available: false };

  const payload = {
    schemaVersion: 1 as const,
    cliVersion: options.cliVersion,
    platform: process.platform,
    arch: process.arch,
    commands: [...CLI_TOP_LEVEL_COMMANDS],
    runtimes: { node, python, go, rustc, cargo, ruby, lua },
    desktopMcp,
  };

  if (options.json) {
    io.writeStdout(`${JSON.stringify(payload)}\n`);
    return CLI_EXIT_CODES.ok;
  }

  if (options.quiet) {
    return CLI_EXIT_CODES.ok;
  }

  const lines = [
    `lingua ${payload.cliVersion} (${payload.platform}/${payload.arch})`,
    `Commands: ${payload.commands.join(', ')}`,
    'Runtimes:',
    ...Object.entries(payload.runtimes).map(
      ([name, info]) => `  - ${name}: ${info.available ? info.version ?? 'available' : 'not found'}`
    ),
    `Desktop MCP: ${
      desktopMcp.available
        ? `running for ${desktopMcp.projectName}${desktopMcp.sharesWorkbench ? ' (workbench shared)' : ''}`
        : 'stopped'
    }`,
  ];
  io.writeStdout(`${lines.join('\n')}\n`);
  return CLI_EXIT_CODES.ok;
}
