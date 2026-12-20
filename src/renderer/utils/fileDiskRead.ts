import { computeBytesHash, computeContentHash } from '../../shared/contentHash';
import type { RelativePath, RootId } from '../../shared/fs/brandedIds';

/**
 * Reads a file's decoded UTF-8 text and its raw on-disk byte SHA-256 from one
 * snapshot when `fs.readBytes` is available, so non-UTF-8 files match main's
 * byte-level `writeAtomicDocument` check without a false conflict on first save.
 */
export async function readTextAndDiskHash(
  rootId: RootId,
  relativePath: RelativePath
): Promise<{ content: string; diskHash: string }> {
  if (typeof window !== 'undefined' && typeof window.lingua?.fs?.readBytes === 'function') {
    try {
      const raw: unknown = await window.lingua.fs.readBytes(rootId, relativePath);
      if (ArrayBuffer.isView(raw)) {
        const view =
          raw instanceof Uint8Array
            ? raw
            : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
        return {
          content: new TextDecoder('utf-8', { ignoreBOM: true }).decode(view),
          diskHash: await computeBytesHash(view),
        };
      }
    } catch {
      // Fall back to fs.read so partial fs overrides still resolve synthetic roots.
    }
  }
  const content = await window.lingua.fs.read(rootId, relativePath);
  return {
    content,
    diskHash: await computeContentHash(content),
  };
}
