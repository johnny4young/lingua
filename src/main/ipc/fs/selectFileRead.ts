import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { RelativePath, RootId } from '../../../shared/fs/brandedIds';
import { decodeUtf8Bytes } from '../../../shared/utf8';
import { resolveCapabilityPath, revokeRoot } from '../projectCapabilities';
import { rememberApprovedFile } from './fsApprovals';
import { CapabilityError } from './fsShared';

/** Read, decode, and hash a freshly minted single-file picker capability. */
export async function readSelectedFilePayload(
  chosenPath: string,
  minted: { rootId: RootId; rootPath: string; fileRelativePath: RelativePath }
) {
  const { rootId, rootPath, fileRelativePath } = minted;
  const resolution = await resolveCapabilityPath(rootId, fileRelativePath, 'read');
  if (!resolution.ok) {
    revokeRoot(rootId);
    throw new CapabilityError(resolution.error);
  }
  let rawBytes: Buffer;
  try {
    rawBytes = await readFile(resolution.absolutePath);
  } catch (error) {
    revokeRoot(rootId);
    throw error;
  }
  await rememberApprovedFile(chosenPath);
  const { text, lossyCount } = decodeUtf8Bytes(rawBytes);
  return {
    canceled: false,
    rootId,
    rootPath,
    fileRelativePath,
    content: text,
    diskHash: createHash('sha256').update(rawBytes).digest('hex'),
    fileName: fileRelativePath,
    ...(lossyCount > 0 ? { lossyUtf8Count: lossyCount } : {}),
  } as const;
}
