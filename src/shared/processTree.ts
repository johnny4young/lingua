/**
 * Process-tree termination helpers shared by Electron main native runners,
 * project terminals, and the headless CLI.
 *
 * POSIX: signals the process group (`-pid`, requiring `detached: true` on
 * spawn) and falls back to the direct process if the group is gone.
 * Windows: uses `taskkill /pid <pid> /T /F` so descendants are not orphaned.
 */

import { execFile } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

export type ProcessSignal = 'SIGTERM' | 'SIGKILL';

/** Spawn options fragment that makes the child a POSIX process-group leader. */
export function detachedSpawnOptions(platform: NodeJS.Platform = process.platform): {
  detached: boolean;
} {
  return { detached: platform !== 'win32' };
}

/**
 * Best-effort terminate a PID and its process tree. Used by PTY sessions and
 * subprocess runners alike; never throws when the target has already exited.
 */
export function killPidTree(
  pid: number | undefined,
  signal: ProcessSignal,
  fallbackKill?: () => void,
  platform: NodeJS.Platform = process.platform
): void {
  const tryFallback = () => {
    try {
      fallbackKill?.();
    } catch {
      // Already exited.
    }
  };

  if (platform === 'win32') {
    if (typeof pid === 'number' && pid > 0) {
      try {
        execFile('taskkill', ['/pid', String(pid), '/T', '/F'], error => {
          if (error) tryFallback();
        });
        return;
      } catch {
        // taskkill unavailable — fall through to direct kill.
      }
    }
    tryFallback();
    return;
  }

  if (typeof pid === 'number' && pid > 0) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Group already gone or not a leader — fall back to direct kill.
    }
  }
  tryFallback();
}

/**
 * Windows: `taskkill /T /F` the tree, then run `after` whatever taskkill
 * reported, for handles (such as a conpty) that only close from their owner.
 */
export function taskkillTreeThen(pid: number, after: () => void): void {
  const runAfter = () => {
    try {
      after();
    } catch {
      // Already closed.
    }
  };
  try {
    execFile('taskkill', ['/pid', String(pid), '/T', '/F'], () => runAfter());
  } catch {
    runAfter();
  }
}

/**
 * Best-effort terminate a ChildProcess and everything it spawned.
 * On Windows an already-exited child is left untouched so recycled PIDs are
 * never targeted.
 */
export function killProcessTree(
  child: Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode' | 'kill'>,
  signal: ProcessSignal,
  platform: NodeJS.Platform = process.platform
): void {
  if (
    platform === 'win32' &&
    (typeof child.exitCode === 'number' || typeof child.signalCode === 'string')
  ) {
    return;
  }
  killPidTree(child.pid, signal, () => {
    child.kill(signal);
  }, platform);
}
