import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCapabilitiesCommand } from '../../../src/cli/commands/capabilities';
import { CLI_EXIT_CODES } from '../../../src/cli/exit-codes';
import type { CliIo } from '../../../src/cli/io';
import { writeLocalMcpSessionFile } from '../../../src/cli/runtime/localMcpSessionFile';

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(path.join(os.tmpdir(), 'lingua-capabilities-test-'));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

function captureIo(): { io: CliIo; stdout: () => string } {
  let out = '';
  return {
    io: {
      stdoutSupportsColor: false,
      stderrSupportsColor: false,
      writeStdout(chunk) {
        out += chunk;
      },
      writeStderr() {},
      readFile: async () => '',
      readFileBytes: async () => new Uint8Array(),
      writeFile: async () => {},
      realPath: async p => p,
      readStdin: async () => '',
      getEnvironmentValue: () => undefined,
      confirm: async () => false,
    },
    stdout: () => out,
  };
}

describe('lingua capabilities command', () => {
  it('emits structured JSON runtimes and Desktop MCP readiness without exposing session tokens or endpoints', async () => {
    const sessionFile = path.join(tempDir, 'session.json');
    const missing = captureIo();
    await expect(
      runCapabilitiesCommand(
        { json: true, quiet: false, color: 'never', cliVersion: '2.6.0-test', sessionFile },
        missing.io
      )
    ).resolves.toBe(CLI_EXIT_CODES.ok);

    const parsedMissing = JSON.parse(missing.stdout()) as {
      schemaVersion: number;
      commands: string[];
      runtimes: Record<string, { available: boolean; version?: string }>;
      desktopMcp: { available: boolean };
    };
    expect(parsedMissing.schemaVersion).toBe(1);
    expect(parsedMissing.commands).toContain('mcp');
    expect(parsedMissing.commands).toContain('capabilities');
    expect(parsedMissing.runtimes.node?.available).toBe(true);
    expect(parsedMissing.desktopMcp).toEqual({ available: false });

    const secretToken = 'super-secret-session-token-123456';
    await writeLocalMcpSessionFile(
      {
        version: 1,
        pid: process.pid,
        endpoint: 'http://127.0.0.1:44444/mcp',
        token: secretToken,
        projectName: 'demo-repo',
        startedAt: '2026-12-17T12:00:00.000Z',
        sharesWorkbench: true,
      },
      sessionFile
    );

    const active = captureIo();
    await expect(
      runCapabilitiesCommand(
        { json: true, quiet: false, color: 'never', cliVersion: '2.6.0-test', sessionFile },
        active.io
      )
    ).resolves.toBe(CLI_EXIT_CODES.ok);

    const rawActive = active.stdout();
    expect(rawActive).not.toContain(secretToken);
    expect(rawActive).not.toContain('44444');
    expect(JSON.parse(rawActive).desktopMcp).toEqual({
      available: true,
      projectName: 'demo-repo',
      sharesWorkbench: true,
    });
  });
});
