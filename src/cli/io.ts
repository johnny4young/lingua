/**
 * IO seams.
 *
 * Thin wrappers around `fs/promises`, `process.stdin`, and the two
 * write streams. The CLI commands depend on the `CliIo` interface
 * (not directly on `process`) so unit tests can swap in fakes
 * without spawning a real subprocess.
 *
 * `readStdin()` resolves when stdin closes. It returns `null` when
 * stdin is a TTY and no data has been piped — the caller turns that
 * into a usage error rather than hanging forever waiting on input.
 */

import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, readFile, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';

/** Default ceiling on piped stdin reads so an unbounded stream cannot exhaust memory. */
export const MAX_CLI_STDIN_BYTES = 16 * 1024 * 1024;

export interface ReadStdinOptions {
  signal?: AbortSignal;
  maxBytes?: number;
  idleTimeoutMs?: number;
}

export interface BoundedReadableStream extends AsyncIterable<Buffer | Uint8Array | string> {
  destroy?: () => void;
}

/**
 * Read a stream with a hard byte ceiling and an optional inactivity timer
 * that resets on each received chunk so slow active pipes can finish.
 */
export async function readStreamBounded(
  stream: BoundedReadableStream,
  options?: ReadStdinOptions
): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const maxBytes = options?.maxBytes ?? MAX_CLI_STDIN_BYTES;
  const idleTimeoutMs = options?.idleTimeoutMs;
  const signal = options?.signal;
  let timedOut = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  const release = () => {
    stream.destroy?.();
  };
  const armIdleTimer = () => {
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    if (idleTimeoutMs === undefined) return;
    idleTimer = setTimeout(() => {
      timedOut = true;
      release();
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };

  if (signal?.aborted) {
    release();
    throw new Error('stdin read aborted');
  }
  signal?.addEventListener('abort', release, { once: true });
  armIdleTimer();

  try {
    for await (const chunk of stream) {
      armIdleTimer();
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        release();
        throw new Error(`stdin exceeded ${maxBytes} byte limit`);
      }
      chunks.push(buf);
    }
    if (timedOut) {
      throw new Error(`stdin timed out after ${idleTimeoutMs} ms of inactivity`);
    }
    if (signal?.aborted) {
      throw new Error('stdin read aborted');
    }
  } catch (err) {
    if (timedOut) {
      throw new Error(`stdin timed out after ${idleTimeoutMs} ms of inactivity`, { cause: err });
    }
    if (signal?.aborted) {
      throw new Error('stdin read aborted', { cause: err });
    }
    throw err;
  } finally {
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    signal?.removeEventListener('abort', release);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export interface CliIo {
  /** Print to stdout. No trailing newline added — caller controls it. */
  writeStdout(text: string): void;
  /** Print to stderr. No trailing newline added — caller controls it. */
  writeStderr(text: string): void;
  /** Read the full contents of a file as UTF-8. */
  readFile(path: string): Promise<string>;
  /** Read a file's exact bytes, for callers that must reject invalid UTF-8. */
  readFileBytes(path: string): Promise<Uint8Array>;
  /** Atomically replace a file with UTF-8 content (`0600`), refusing symlinks and non-regular files. */
  writeFile(path: string, content: string): Promise<void>;
  /** Canonical absolute path with every symlink resolved. */
  realPath(path: string): Promise<string>;
  /**
   * Read stdin to completion. Returns `null` when stdin is a TTY
   * (i.e. no data is being piped) so the CLI can refuse to hang on
   * an interactive shell. Returns `''` when stdin is piped but
   * empty. Aborting `signal` stops reading and releases stdin.
   */
  readStdin(options?: ReadStdinOptions): Promise<string | null>;
  /** Whether stdout can render ANSI colors safely. */
  stdoutSupportsColor: boolean;
  /** Whether stderr can render ANSI colors safely. */
  stderrSupportsColor: boolean;
  /** Read one process environment value without exposing a mutable env object. */
  getEnvironmentValue(name: string): string | undefined;
  /**
   * Ask one yes/no question. Returns `null` when either side is not attached
   * to a TTY so commands never hang in CI or a pipe.
   */
  confirm(message: string, defaultAnswer: boolean): Promise<boolean | null>;
}

export function createDefaultIo(): CliIo {
  return {
    stdoutSupportsColor:
      process.stdout.isTTY === true &&
      (typeof process.stdout.hasColors !== 'function' || process.stdout.hasColors()),
    stderrSupportsColor:
      process.stderr.isTTY === true &&
      (typeof process.stderr.hasColors !== 'function' || process.stderr.hasColors()),
    getEnvironmentValue(name) {
      return process.env[name];
    },
    async confirm(message, defaultAnswer) {
      if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
        return null;
      }
      const choices = defaultAnswer ? 'Y/n' : 'y/N';
      const readline = createInterface({ input: process.stdin, output: process.stdout });
      try {
        const answer = (await readline.question(`${message} [${choices}] `)).trim().toLowerCase();
        if (answer.length === 0) return defaultAnswer;
        return answer === 'y' || answer === 'yes';
      } finally {
        readline.close();
      }
    },
    writeStdout(text) {
      process.stdout.write(text);
    },
    writeStderr(text) {
      process.stderr.write(text);
    },
    async readFile(path) {
      return readFile(path, 'utf8');
    },
    async readFileBytes(path) {
      return readFile(path);
    },
    async writeFile(targetPath, content) {
      try {
        const existing = await lstat(targetPath);
        if (!existing.isFile()) {
          const err = new Error(`Refusing to overwrite non-regular file: ${targetPath}`) as NodeJS.ErrnoException;
          err.code = existing.isSymbolicLink() ? 'ELOOP' : 'EISDIR';
          throw err;
        }
      } catch (error) {
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) {
          throw error;
        }
      }
      // Write a private sibling and rename over the destination so readers never see a partial file.
      const tempPath = join(
        dirname(targetPath),
        `.${basename(targetPath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
      );
      const handle = await open(
        tempPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0),
        0o600
      );
      let renamed = false;
      try {
        try {
          if (process.platform !== 'win32') {
            await handle.chmod(0o600);
          }
          await handle.writeFile(content, 'utf8');
          await handle.sync();
        } finally {
          await handle.close();
        }
        await rename(tempPath, targetPath);
        renamed = true;
      } finally {
        if (!renamed) await rm(tempPath, { force: true }).catch(() => {});
      }
    },
    async realPath(path) {
      return realpath(path);
    },
    async readStdin(options) {
      if (process.stdin.isTTY) {
        return null;
      }
      return readStreamBounded(process.stdin, options);
    },
  };
}
