/** Canonical raw-byte SHA-256 helper used for disk conflict checks. */
export async function computeBytesHash(bytes: ArrayBuffer | ArrayBufferView): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.digest !== 'function') {
    throw new Error('computeContentHash: Web Crypto unavailable (no globalThis.crypto.subtle)');
  }
  const source: BufferSource = ArrayBuffer.isView(bytes)
    ? bytes.buffer instanceof ArrayBuffer
      ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : Uint8Array.from(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength))
    : bytes instanceof ArrayBuffer
      ? bytes
      : Uint8Array.from(new Uint8Array(bytes));
  const digest = await subtle.digest('SHA-256', source);
  return Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

/** Canonical UTF-8 SHA-256 helper, independent of Capsule parsing/redaction. */
export async function computeContentHash(content: string): Promise<string> {
  return computeBytesHash(new TextEncoder().encode(content));
}
