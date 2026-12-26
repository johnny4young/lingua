import { computeBytesHash, computeContentHash } from '../../shared/contentHash';
import type { RelativePath, RootId } from '../../shared/fs/brandedIds';
import { decodeUtf8Bytes } from '../../shared/utf8';

/**
 * Reads a file's decoded UTF-8 text and invalid UTF-8 replacement count from
 * one snapshot, deferring SHA-256 hashing until the caller needs it.
 */
export async function readDiskTextSnapshot(
  rootId: RootId,
  relativePath: RelativePath
): Promise<{ content: string; lossyUtf8Count: number; computeHash: () => Promise<string> }> {
  if (typeof window !== 'undefined' && typeof window.lingua?.fs?.readBytes === 'function') {
    try {
      const raw: unknown = await window.lingua.fs.readBytes(rootId, relativePath);
      if (ArrayBuffer.isView(raw)) {
        const view =
          raw instanceof Uint8Array
            ? raw
            : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
        const { text, lossyCount } = decodeUtf8Bytes(view);
        return {
          content: text,
          lossyUtf8Count: lossyCount,
          computeHash: () => computeBytesHash(view),
        };
      }
    } catch {
      // Fall back to fs.read so partial fs overrides still resolve synthetic roots.
    }
  }
  const content = await window.lingua.fs.read(rootId, relativePath);
  return {
    content,
    lossyUtf8Count: 0,
    computeHash: () => computeContentHash(content),
  };
}

/**
 * Reads a file's decoded UTF-8 text, raw on-disk byte SHA-256, and invalid
 * UTF-8 replacement count from one snapshot when `fs.readBytes` is available.
 */
export async function readTextAndDiskHash(
  rootId: RootId,
  relativePath: RelativePath
): Promise<{ content: string; diskHash: string; lossyUtf8Count: number }> {
  const snapshot = await readDiskTextSnapshot(rootId, relativePath);
  return {
    content: snapshot.content,
    diskHash: await snapshot.computeHash(),
    lossyUtf8Count: snapshot.lossyUtf8Count,
  };
}
