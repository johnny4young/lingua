import { createHash, randomUUID } from 'node:crypto';
import { access, chmod, constants, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createReadStream } from 'node:fs';
import { MAX_BUNDLE_ENTRY_BYTES } from '../../../shared/projectBundleLimits';
import { type DocumentWriteResult, withDocumentWriteLock } from '../../../shared/documentWrite';
import {
  DEFAULT_RENAME_RETRY_DELAYS_MS,
  renameWithRetry,
  type RenameWithRetryOptions,
} from '../../renameWithRetry';

interface WriteAtomicDocumentOptions
  extends Pick<RenameWithRetryOptions<never>, 'delaysMs' | 'renameFn' | 'sleepFn'> {
  diskHashFn?: (file: string) => Promise<string | null>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function diskHash(file: string): Promise<string | null> {
  try {
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of createReadStream(file)) {
      bytes += chunk.length;
      if (bytes > MAX_BUNDLE_ENTRY_BYTES) throw new Error('Existing document exceeds its size limit.');
      hash.update(chunk);
    }
    return hash.digest('hex');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Caller owns capability validation, including a fresh validation before rename. */
export async function writeAtomicDocument(
  file: string,
  content: string,
  expectedHash: string | null,
  revalidate: () => Promise<string>,
  newFileMode = 0o600,
  options?: WriteAtomicDocumentOptions
): Promise<DocumentWriteResult> {
  return withDocumentWriteLock(file, async () => {
    const delaysMs = options?.delaysMs ?? DEFAULT_RENAME_RETRY_DELAYS_MS;
    const sleepFn = options?.sleepFn ?? defaultSleep;
    const readHash = options?.diskHashFn ?? diskHash;

    let consumedDelays = 0;
    let actualHash: string | null;
    while (true) {
      try {
        actualHash = await readHash(file);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'EBUSY') {
          if (consumedDelays < delaysMs.length) {
            await sleepFn(delaysMs[consumedDelays]!);
            consumedDelays += 1;
            continue;
          }
          return { status: 'locked', code: 'EBUSY' };
        }
        throw error;
      }
    }
    if (actualHash !== expectedHash) return { status: 'conflict', actualHash };

    const temporary = path.join(path.dirname(file), `.lingua-document-${randomUUID()}.tmp`);
    const existingMode = expectedHash === null ? null : (await stat(file)).mode & 0o777;
    // A rename only needs the folder, so check that the file itself is writable.
    if (existingMode !== null) await access(file, constants.W_OK);
    try {
      await writeFile(temporary, content, { encoding: 'utf8', flag: 'wx', mode: existingMode ?? newFileMode });
      // The umask applies to new files only; an existing one keeps its exact mode.
      if (existingMode !== null) await chmod(temporary, existingMode);

      const result = await renameWithRetry<{ status: 'conflict'; actualHash: string | null }>(
        temporary,
        file,
        {
          delaysMs: delaysMs.slice(consumedDelays),
          ...(options?.renameFn ? { renameFn: options.renameFn } : {}),
          ...(options?.sleepFn ? { sleepFn: options.sleepFn } : {}),
          beforeAttempt: async () => {
            const destination = await revalidate();
            if (destination !== file) throw new Error('Document destination changed.');
            let beforeCommit: string | null;
            try {
              beforeCommit = await readHash(file);
            } catch (error) {
              if ((error as NodeJS.ErrnoException)?.code === 'EBUSY') {
                return { retry: error as NodeJS.ErrnoException & { code: 'EBUSY' } };
              }
              throw error;
            }
            if (beforeCommit !== expectedHash) {
              return { abort: { status: 'conflict' as const, actualHash: beforeCommit } };
            }
          },
        }
      );

      if (!result.ok) {
        if (result.aborted) return result.value;
        if (result.locked) return { status: 'locked', code: result.code };
        throw result.error;
      }
      return { status: 'saved', hash: createHash('sha256').update(content).digest('hex') };
    } finally {
      await unlink(temporary).catch(() => {});
    }
  });
}
