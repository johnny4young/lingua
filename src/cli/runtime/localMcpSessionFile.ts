import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  parseLocalMcpSessionDescriptor,
  type LocalMcpSessionDescriptor,
} from '../../shared/localMcpSession';

const MAX_SESSION_FILE_BYTES = 16_384;

export function resolveLocalMcpSessionPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.LINGUA_LOCAL_MCP_SESSION_FILE;
  if (typeof override === 'string' && override.trim().length > 0) {
    return path.resolve(override.trim());
  }
  return path.join(os.homedir(), '.lingua', 'local-mcp-session.json');
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code !== 'ESRCH';
  }
}

export async function writeLocalMcpSessionFile(
  descriptor: LocalMcpSessionDescriptor,
  filePath: string = resolveLocalMcpSessionPath()
): Promise<boolean> {
  const parsed = parseLocalMcpSessionDescriptor(descriptor);
  if (!parsed) return false;
  const dir = path.dirname(filePath);
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    try {
      const existing = await lstat(filePath);
      if (existing.isSymbolicLink() || !existing.isFile()) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
    await writeFile(tmpPath, `${JSON.stringify(parsed)}\n`, { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      await chmod(tmpPath, 0o600);
    }
    await rename(tmpPath, filePath);
    return true;
  } catch {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    return false;
  }
}

export async function removeLocalMcpSessionFile(
  expectedToken?: string,
  filePath: string = resolveLocalMcpSessionPath()
): Promise<void> {
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink() || !info.isFile()) return;
    if (expectedToken !== undefined && info.size <= MAX_SESSION_FILE_BYTES) {
      const raw = await readFile(filePath, 'utf8').catch(() => null);
      if (raw !== null) {
        try {
          const parsed = parseLocalMcpSessionDescriptor(JSON.parse(raw));
          if (parsed && parsed.token !== expectedToken) return;
        } catch {
          // Corrupt session file; safe to remove.
        }
      }
    }
    await rm(filePath, { force: true });
  } catch {
    // Missing or inaccessible file is already cleared.
  }
}

export async function readLocalMcpSessionFile(
  filePath: string = resolveLocalMcpSessionPath()
): Promise<LocalMcpSessionDescriptor | null> {
  let info;
  try {
    info = await lstat(filePath);
  } catch {
    return null;
  }
  if (info.isSymbolicLink() || !info.isFile()) return null;
  if (info.size <= 0 || info.size > MAX_SESSION_FILE_BYTES) return null;
  if (process.platform !== 'win32') {
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    if (uid !== undefined && info.uid !== uid) return null;
    if ((info.mode & 0o077) !== 0) return null;
  }
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch {
    return null;
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const descriptor = parseLocalMcpSessionDescriptor(json);
  if (!descriptor || !isPidAlive(descriptor.pid)) return null;
  return descriptor;
}
