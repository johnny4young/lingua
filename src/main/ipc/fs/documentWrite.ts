import { createHash, randomUUID } from 'node:crypto';
import { access, chmod, constants, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createReadStream } from 'node:fs';
import { MAX_BUNDLE_ENTRY_BYTES } from '../../../shared/projectBundleLimits';
import { type DocumentWriteResult, withDocumentWriteLock } from '../../../shared/documentWrite';
import {
  createBusyRetryBudget,
  renameWithRetry,
  retryOnBusy,
  type RenameWithRetryOptions,
} from '../../renameWithRetry';

interface WriteAtomicDocumentOptions extends Pick<
  RenameWithRetryOptions<never>,
  'delaysMs' | 'renameFn' | 'sleepFn'
> {
  diskHashFn?: (file: string) => Promise<string | null>;
}

async function assertDestination(file: string, revalidate: () => Promise<string>): Promise<void> {
  if ((await revalidate()) !== file) throw new Error('Document destination changed.');
}

async function assertWritableIfExists(file: string): Promise<void> {
  try {
    await access(file, constants.W_OK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw error;
  }
}

async function diskHash(file: string): Promise<string | null> {
  try {
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of createReadStream(file)) {
      bytes += chunk.length;
      if (bytes > MAX_BUNDLE_ENTRY_BYTES)
        throw new Error('Existing document exceeds its size limit.');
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
    const budget = createBusyRetryBudget(options?.delaysMs, options?.sleepFn);
    const readHash = options?.diskHashFn ?? diskHash;

    const initial = await retryOnBusy(budget, async () => {
      await assertDestination(file, revalidate);
      return readHash(file);
    });
    if (!initial.ok) return { status: 'locked', code: 'EBUSY' };
    if (initial.value !== expectedHash) return { status: 'conflict', actualHash: initial.value };

    const temporary = path.join(path.dirname(file), `.lingua-document-${randomUUID()}.tmp`);
    const existingMode = expectedHash === null ? null : (await stat(file)).mode & 0o777;
    // A rename only needs the folder, so check that the file itself is writable.
    await assertWritableIfExists(file);
    try {
      await writeFile(temporary, content, {
        encoding: 'utf8',
        flag: 'wx',
        mode: existingMode ?? newFileMode,
      });
      // The umask applies to new files only; an existing one keeps its exact mode.
      if (existingMode !== null) await chmod(temporary, existingMode);

      const result = await renameWithRetry<{ status: 'conflict'; actualHash: string | null }>(
        temporary,
        file,
        {
          delaysMs: budget.delaysMs.slice(budget.consumed),
          ...(options?.renameFn ? { renameFn: options.renameFn } : {}),
          ...(options?.sleepFn ? { sleepFn: options.sleepFn } : {}),
          beforeAttempt: async () => {
            await assertDestination(file, revalidate);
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
            await assertWritableIfExists(file);
          },
        }
      );

      if (!result.ok) {
        if (result.aborted) return result.value;
        if (result.locked) {
          if (result.code === 'EPERM' || result.code === 'EACCES') {
            await assertWritableIfExists(file);
          }
          return { status: 'locked', code: result.code };
        }
        throw result.error;
      }
      return { status: 'saved', hash: createHash('sha256').update(content).digest('hex') };
    } finally {
      await unlink(temporary).catch(() => {});
    }
  });
}
