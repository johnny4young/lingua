import { createHash, randomUUID } from 'node:crypto';
import { access, chmod, constants, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createReadStream } from 'node:fs';
import { MAX_BUNDLE_ENTRY_BYTES } from '../../../shared/projectBundleLimits';
import { type DocumentWriteResult, withDocumentWriteLock } from '../../../shared/documentWrite';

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
  newFileMode = 0o600
): Promise<DocumentWriteResult> {
  return withDocumentWriteLock(file, async () => {
    const actualHash = await diskHash(file);
    if (actualHash !== expectedHash) return { status: 'conflict', actualHash };
    const temporary = path.join(path.dirname(file), `.lingua-document-${randomUUID()}.tmp`);
    const existingMode = expectedHash === null ? null : (await stat(file)).mode & 0o777;
    // A rename only needs the folder, so check that the file itself is writable.
    if (existingMode !== null) await access(file, constants.W_OK);
    try {
      await writeFile(temporary, content, { encoding: 'utf8', flag: 'wx', mode: existingMode ?? newFileMode });
      // The umask applies to new files only; an existing one keeps its exact mode.
      if (existingMode !== null) await chmod(temporary, existingMode);
      const destination = await revalidate();
      if (destination !== file) throw new Error('Document destination changed.');
      const beforeCommit = await diskHash(file);
      if (beforeCommit !== expectedHash) return { status: 'conflict', actualHash: beforeCommit };
      await rename(temporary, file);
      return { status: 'saved', hash: createHash('sha256').update(content).digest('hex') };
    } finally {
      await unlink(temporary).catch(() => {});
    }
  });
}
