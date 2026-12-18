import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, lstat, mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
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
  } catch {
    return false;
  }
}

async function readBoundedRegularFile(
  filePath: string,
  checkPermissions: boolean
): Promise<string | null> {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle;
  try {
    handle = await open(filePath, flags);
  } catch {
    return null;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return null;
    if (info.size <= 0 || info.size > MAX_SESSION_FILE_BYTES) return null;
    if (checkPermissions && process.platform !== 'win32') {
      const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
      if (uid !== undefined && info.uid !== uid) return null;
      if ((info.mode & 0o077) !== 0) return null;
    }
    const buf = Buffer.alloc(MAX_SESSION_FILE_BYTES + 1);
    let total = 0;
    while (total < buf.length) {
      const { bytesRead } = await handle.read(buf, total, buf.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total === 0 || total > MAX_SESSION_FILE_BYTES) return null;
    return buf.subarray(0, total).toString('utf8');
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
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
    const dirInfo = await lstat(dir);
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return false;
    try {
      const existing = await lstat(filePath);
      if (existing.isSymbolicLink() || !existing.isFile()) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
    await writeFile(tmpPath, `${JSON.stringify(parsed)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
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
    if (expectedToken !== undefined) {
      const raw = await readBoundedRegularFile(filePath, false);
      if (raw === null) return;
      try {
        const parsed = parseLocalMcpSessionDescriptor(JSON.parse(raw));
        if (parsed && parsed.token !== expectedToken) return;
      } catch {
        // Corrupt session file; safe to remove.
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
  const raw = await readBoundedRegularFile(filePath, true);
  if (raw === null) return null;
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
