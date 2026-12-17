import { chmod, lstat, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  readLocalMcpSessionFile,
  removeLocalMcpSessionFile,
  resolveLocalMcpSessionPath,
  writeLocalMcpSessionFile,
} from '../../src/cli/runtime/localMcpSessionFile';
import type { LocalMcpSessionDescriptor } from '../../src/shared/localMcpSession';

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(path.join(os.tmpdir(), 'lingua-mcp-session-test-'));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

const validDescriptor: LocalMcpSessionDescriptor = {
  version: 1,
  pid: process.pid,
  endpoint: 'http://127.0.0.1:43127/mcp',
  token: 'abcdefghijklmnopqrstuvwxyz012345',
  projectName: 'demo-app',
  startedAt: '2026-12-17T12:00:00.000Z',
  sharesWorkbench: true,
};

describe('local MCP session descriptor file', () => {
  it('resolves LINGUA_LOCAL_MCP_SESSION_FILE override cleanly', () => {
    const custom = path.join(tempDir, 'nested', 'session.json');
    expect(resolveLocalMcpSessionPath({ LINGUA_LOCAL_MCP_SESSION_FILE: custom })).toBe(custom);
    expect(resolveLocalMcpSessionPath({})).toBe(
      path.join(os.homedir(), '.lingua', 'local-mcp-session.json')
    );
  });

  it('writes atomically with 0600 mode, reads back when PID is alive, and unlinks only matching token', async () => {
    const sessionPath = path.join(tempDir, 'sub', 'session.json');
    await expect(writeLocalMcpSessionFile(validDescriptor, sessionPath)).resolves.toBe(true);
    const info = await lstat(sessionPath);
    if (process.platform !== 'win32') {
      expect(info.mode & 0o777).toBe(0o600);
    }
    await expect(readLocalMcpSessionFile(sessionPath)).resolves.toEqual(validDescriptor);

    await removeLocalMcpSessionFile('wrong-token-no-match', sessionPath);
    expect(await readFile(sessionPath, 'utf8')).toContain(validDescriptor.token);

    await removeLocalMcpSessionFile(validDescriptor.token, sessionPath);
    await expect(readLocalMcpSessionFile(sessionPath)).resolves.toBeNull();
  });

  it('refuses symlinks, permissive file modes, non-loopback endpoints, and dead PIDs', async () => {
    const sessionPath = path.join(tempDir, 'session.json');
    const targetPath = path.join(tempDir, 'target.json');
    await writeFile(targetPath, JSON.stringify(validDescriptor), 'utf8');
    await symlink(targetPath, sessionPath);

    await expect(readLocalMcpSessionFile(sessionPath)).resolves.toBeNull();
    await expect(writeLocalMcpSessionFile(validDescriptor, sessionPath)).resolves.toBe(false);

    await rm(sessionPath);
    await writeFile(sessionPath, JSON.stringify(validDescriptor), 'utf8');
    if (process.platform !== 'win32') {
      await chmod(sessionPath, 0o644);
      await expect(readLocalMcpSessionFile(sessionPath)).resolves.toBeNull();
      await chmod(sessionPath, 0o600);
    }

    await writeFile(
      sessionPath,
      JSON.stringify({ ...validDescriptor, endpoint: 'http://192.168.1.50:43127/mcp' }),
      { mode: 0o600 }
    );
    await expect(readLocalMcpSessionFile(sessionPath)).resolves.toBeNull();

    await writeFile(
      sessionPath,
      JSON.stringify({ ...validDescriptor, pid: 999_999_999 }),
      { mode: 0o600 }
    );
    await expect(readLocalMcpSessionFile(sessionPath)).resolves.toBeNull();
  });
});
