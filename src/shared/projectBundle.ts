/**
 * Runnable project zip bundles.
 *
 * Pure, isomorphic core for export/import of a multi-file project as a
 * single `.zip`. Runs in BOTH the renderer (web export + import preview)
 * and the Electron main process (authoritative desktop import write), so
 * it must stay free of `node:*` imports and of `window`/DOM globals —
 * only `fflate` (isomorphic) + plain string path math.
 *
 * Security model (the whole reason this module is shared + heavily
 * guarded):
 *   - `validateBundleEntryPath` is the single chokepoint every entry
 *     path passes through on BOTH pack and unpack. It rejects absolute
 *     paths, `..` traversal, Windows drive letters, backslashes, and
 *     leading slashes — the classic zip-slip vectors. Main re-validates
 *     on extract (never trusts a renderer-supplied bundle), and the
 *     write strategy only ever writes REGULAR files at a validated
 *     relative join under the chosen root — it never creates symlinks,
 *     so a symlink entry decodes to an inert regular file that cannot
 *     escape the root (the high-level zip API does not surface unix mode
 *     bits, so this write-strategy neutralization is the symlink
 *     defense rather than mode-bit sniffing).
 *   - Caps bound memory + disk: `unpackBundle` rejects honest oversized
 *     headers before inflating an entry, then feeds compressed input in
 *     bounded chunks and counts the ACTUAL inflated bytes. A header that
 *     lies about `originalSize` therefore stops during inflation instead of
 *     allocating the entire archive first. Pack uses the same caps, but it
 *     keeps names that differ only in case, such as `README.md` with
 *     `readme.md`, and the import refuses those.
 *
 * Binary-safe: entries are carried as `Uint8Array`, so images / fixtures
 * round-trip byte-for-byte when the caller chooses to include them.
 */

import { Inflate, Zip, ZipDeflate, strToU8, zipSync } from 'fflate';
import {
  MAX_BUNDLE_FOLDER_DEPTH,
  ProjectBundleExportError,
  projectBundleExportLimit,
  resolveBundleCaps,
  type BundleCapOverrides,
} from './projectBundleLimits';
import { crc32, readZipDirectory, type ZipEntry } from './zipDirectory';
export {
  BUNDLE_EXPORT_REJECT_REASONS,
  MAX_BUNDLE_ENTRY_BYTES,
  MAX_BUNDLE_FILES,
  ProjectBundleExportError,
  projectBundleExportLimit,
} from './projectBundleLimits';
export type {
  BundleCapOverrides,
  BundleExportRejectReason,
} from './projectBundleLimits';

/** Manifest schema version. Bumped only on a breaking manifest change. */
export const PROJECT_BUNDLE_VERSION = 1 as const;

/**
 * Reserved manifest filename written at the bundle root. On
 * import it is parsed for `entryFile` / `languageHint` and then excluded
 * from the extracted file set so it never lands on disk as project copy.
 */
export const PROJECT_BUNDLE_MANIFEST_NAME = 'lingua-bundle.json';

/**
 * Closed enum of every reason a bundle (or a single entry) is rejected.
 * Mirrored in `update-server/src/telemetry.ts` and surfaced as the
 * `project.bundle_rejected { reason }` telemetry value, so the set is
 * load-bearing for the parity test — keep it sorted + in sync.
 */
export const BUNDLE_REJECT_REASONS = [
  'empty',
  'entry-too-large',
  'malformed-zip',
  'no-files',
  'path-traversal',
  'reserved-name',
  'too-large',
  'too-many-files',
  'zip-bomb',
] as const;

/** Only an export fails for a reserved name. */
export type BundleRejectReason = Exclude<
  (typeof BUNDLE_REJECT_REASONS)[number],
  'reserved-name'
>;

/**
 * The `lingua-bundle.json` manifest. `createdAt` is supplied by
 * the caller (the IPC handler stamps `new Date().toISOString()`) so this
 * module stays deterministic + pure for unit tests. `entryFile` +
 * `languageHint` let a re-import restore the active tab + language
 * instead of dropping loose files (the "re-imported without manual
 * repair" acceptance criterion).
 */
interface ProjectBundleManifestV1 {
  readonly version: typeof PROJECT_BUNDLE_VERSION;
  /** ISO-8601 timestamp, caller-stamped. */
  readonly createdAt: string;
  /** Project-relative path to reopen as the active tab, if known. */
  readonly entryFile?: string;
  /** Language-pack id hint for the entry file, if known. */
  readonly languageHint?: string;
  /** Number of project files (excludes the manifest itself). */
  readonly fileCount: number;
}

/** A single bundle entry: a POSIX-relative path + its raw bytes. */
export interface ProjectBundleFile {
  /** Validated POSIX relative path (no leading slash, no `..`). */
  readonly path: string;
  readonly bytes: Uint8Array;
}

/** One rejected entry, surfaced in the import preview so the user sees what was skipped. */
interface BundleEntryReject {
  readonly path: string;
  readonly reason: BundleRejectReason;
}

/** Caller-supplied manifest hints folded into the written manifest. */
export interface PackBundleManifestInput {
  readonly createdAt: string;
  readonly entryFile?: string;
  readonly languageHint?: string;
}

/**
 * Successful unpack: the validated file set, the parsed manifest (or
 * `null` when absent / unparseable — a bundle without our manifest still
 * imports as loose files), the entries we skipped, and the total
 * uncompressed bytes (for telemetry bucketing).
 */
interface UnpackBundleOk {
  readonly ok: true;
  readonly manifest: ProjectBundleManifestV1 | null;
  readonly files: ProjectBundleFile[];
  readonly rejects: BundleEntryReject[];
  readonly totalBytes: number;
}

/** Whole-bundle rejection — nothing is safe to extract. */
interface UnpackBundleErr {
  readonly ok: false;
  readonly reason: BundleRejectReason;
}

export type UnpackBundleResult = UnpackBundleOk | UnpackBundleErr;

export interface BundlePathOptions {
  /** Extraction writes to a Windows filesystem. */
  windowsTarget?: boolean;
}

interface UnpackPathOptions extends BundlePathOptions {
  /**
   * The Rust shell refuses an archive with an unsafe path; Electron skips the
   * entry. The preview shows what the app that imports will do.
   */
  refuseUnsafePaths?: boolean;
}

/** Git metadata has filesystem aliases on case-insensitive NTFS/HFS volumes. */
function containsRepositoryMetadata(rawPath: string): boolean {
  return rawPath.split(/[\\/]/u).some(segment => {
    const bare = segment
      .replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/gu, '')
      .split(':')[0]!
      .toLowerCase();
    const name = withoutTrailingDotsAndSpaces(bare);
    return name === '.git' || /^git~[0-9]+$/u.test(name);
  });
}

/** `path` is a validated one. A folder entry counts itself. */
function isTooDeep(path: string, isFolder = false): boolean {
  const depth = path.split('/').length - (isFolder ? 0 : 1);
  return depth > MAX_BUNDLE_FOLDER_DEPTH;
}

/** A `$` regex would retry at every space of a long run, in quadratic time. */
function withoutTrailingDotsAndSpaces(name: string): string {
  let end = name.length;
  while (end > 0 && (name[end - 1] === ' ' || name[end - 1] === '.')) end -= 1;
  return name.slice(0, end);
}

/** Windows also reads the superscript digits as port numbers. */
const WINDOWS_DEVICE_NAME =
  /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9\u00b9\u00b2\u00b3]) *(?:\.|$)/i;

/**
 * Names that a Windows volume refuses, renames, or sends to a device or an
 * alternate data stream. `is_windows_only_unsafe` is the same rule in Rust.
 */
function isWindowsOnlyUnsafe(segment: string): boolean {
  return (
    segment.endsWith('.') ||
    segment.endsWith(' ') ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f<>:"|?*]/.test(segment) ||
    WINDOWS_DEVICE_NAME.test(segment)
  );
}

/**
 * Validate + normalize a single archive entry path. Returns the cleaned
 * POSIX relative path, or `null` when the path is unsafe. This is the
 * sole zip-slip chokepoint — both pack and unpack route through it.
 *
 * Rejects: empty, absolute (`/foo`, `C:\foo`, `\\unc`), any `..`
 * segment, backslashes, repository metadata aliases, paths without a file
 * component and, for a Windows destination, names that Windows does not allow.
 */
export function validateBundleEntryPath(
  rawPath: string,
  { windowsTarget = false }: BundlePathOptions = {}
): string | null {
  if (typeof rawPath !== 'string' || rawPath.length === 0) return null;
  // Reject backslashes outright rather than converting them: a path like
  // `a\..\..\b` is a Windows traversal that a POSIX-only normalizer would
  // wave through. Bundles we write only ever use `/`.
  if (rawPath.includes('\\')) return null;
  if (rawPath.includes('\0')) return null;
  if (containsRepositoryMetadata(rawPath)) return null;
  // Drive-letter absolute forms.
  if (/^[a-zA-Z]:/.test(rawPath)) return null;
  // Leading slash = absolute POSIX.
  if (rawPath.startsWith('/')) return null;

  const segments = rawPath.split('/');
  const clean: string[] = [];
  for (const segment of segments) {
    if (segment.length === 0) continue; // collapse `//` and trailing `/`
    if (segment === '.') continue;
    if (segment === '..') return null; // traversal — hard reject
    if (windowsTarget && isWindowsOnlyUnsafe(segment)) return null;
    clean.push(segment);
  }
  if (clean.length === 0) return null; // pure directory / `.` entry
  return clean.join('/');
}

/**
 * Pack a set of files into a `.zip` byte array with a
 * `lingua-bundle.json` manifest at the root. Unsafe paths throw a plain
 * `RangeError`; limits and the reserved manifest name throw
 * `ProjectBundleExportError` with a stable reason. Export is all-or-nothing — no silent file omission.
 */
export function packBundle(
  files: ProjectBundleFile[],
  manifestInput: PackBundleManifestInput,
  opts: BundleCapOverrides = {}
): Uint8Array {
  const caps = resolveBundleCaps(opts);
  // Without a prototype, a file named `__proto__` is an ordinary key.
  const zipInput = Object.create(null) as Record<string, Uint8Array>;
  let fileCount = 0;
  let totalBytes = 0;
  for (const file of files) {
    const safe = validateBundleEntryPath(file.path);
    if (safe === null) {
      throw new RangeError(`Unsafe bundle entry path: ${file.path}`);
    }
    // The import compares names without case, so a variant would clash too.
    if (safe.toLowerCase() === PROJECT_BUNDLE_MANIFEST_NAME) {
      throw new ProjectBundleExportError(
        'reserved-name',
        `Reserved bundle entry path cannot be exported: ${safe}`
      );
    }
    if (Object.hasOwn(zipInput, safe)) {
      throw new RangeError(`Duplicate bundle entry path: ${safe}`);
    }
    const reason = isTooDeep(safe)
      ? 'too-large'
      : projectBundleExportLimit(fileCount, totalBytes, file.bytes.byteLength, caps);
    if (reason) {
      throw new ProjectBundleExportError(
        reason,
        `Bundle export rejected ${safe}: ${reason}`
      );
    }
    zipInput[safe] = file.bytes;
    fileCount += 1;
    totalBytes += file.bytes.byteLength;
  }
  const manifest: ProjectBundleManifestV1 = {
    version: PROJECT_BUNDLE_VERSION,
    createdAt: manifestInput.createdAt,
    ...(manifestInput.entryFile ? { entryFile: manifestInput.entryFile } : {}),
    ...(manifestInput.languageHint
      ? { languageHint: manifestInput.languageHint }
      : {}),
    fileCount,
  };
  const manifestBytes = strToU8(JSON.stringify(manifest, null, 2));
  if (totalBytes + manifestBytes.byteLength > caps.maxUncompressedBytes) {
    throw new ProjectBundleExportError(
      'too-large',
      'Bundle manifest exceeds the uncompressed export budget'
    );
  }
  zipInput[PROJECT_BUNDLE_MANIFEST_NAME] = manifestBytes;
  const zipBytes = Object.hasOwn(zipInput, '__proto__')
    ? zipEntryByEntry(zipInput)
    : zipSync(zipInput, { level: 6 });
  if (zipBytes.byteLength > caps.maxBundleBytes) {
    throw new ProjectBundleExportError(
      'too-large',
      'Compressed bundle exceeds the import budget'
    );
  }
  return zipBytes;
}

/**
 * `zipSync` copies its input to a plain object, which loses `__proto__`. This
 * is not the default because it writes each size after the content, and older
 * importers misread a zip stored inside such an archive.
 */
function zipEntryByEntry(files: Record<string, Uint8Array>): Uint8Array {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const zip = new Zip((error, chunk) => {
    if (error) throw error;
    chunks.push(chunk);
    size += chunk.byteLength;
  });
  for (const [path, bytes] of Object.entries(files)) {
    const entry = new ZipDeflate(path, { level: 6 });
    zip.add(entry);
    entry.push(bytes, true);
  }
  zip.end();
  return concatByteChunks(chunks, size);
}

/**
 * Decode + validate a `.zip` byte array into a safe file set. Never
 * throws: every failure maps to a closed `BundleRejectReason`, either as
 * a whole-bundle `{ ok: false, reason }` or a per-entry `rejects[]` row.
 * Caps (size, count, zip-bomb) are enforced here, BEFORE any byte
 * reaches a writer.
 */
export function unpackBundle(
  zipBytes: Uint8Array,
  opts: BundleCapOverrides & UnpackPathOptions = {}
): UnpackBundleResult {
  const caps = resolveBundleCaps(opts);

  if (!zipBytes || zipBytes.byteLength === 0) {
    return { ok: false, reason: 'empty' };
  }
  if (zipBytes.byteLength > caps.maxBundleBytes) {
    return { ok: false, reason: 'too-large' };
  }
  // Folders are entries too, so they get their own allowance.
  const entries = readZipDirectory(zipBytes, caps.maxFiles * 2 + 128);
  if (entries === null) return { ok: false, reason: 'malformed-zip' };
  if (entries === 'too-many-entries') {
    return { ok: false, reason: 'too-many-files' };
  }

  const files: ProjectBundleFile[] = [];
  const rejects: BundleEntryReject[] = [];
  const accepted: { entry: ZipEntry; path: string }[] = [];
  const fileKeys = new Set<string>();
  const filePaths = new Set<string>();
  const folderPaths = new Set<string>();
  let declaredBytes = 0;
  let archiveFileCount = 0;
  for (const entry of entries) {
    // Reject metadata before extraction, even a directory-only ZIP entry.
    if (containsRepositoryMetadata(entry.name)) {
      return { ok: false, reason: 'path-traversal' };
    }
    const safe = validateBundleEntryPath(entry.name, opts);
    const isFolder = entry.name.endsWith('/');
    // `./` names no path, so there is nothing to refuse.
    if (safe === null && opts.refuseUnsafePaths && !/^(?:\.?\/)+$/.test(entry.name)) {
      return { ok: false, reason: 'path-traversal' };
    }
    if (safe !== null && isTooDeep(safe, isFolder)) {
      return { ok: false, reason: 'too-large' };
    }
    if (isFolder) {
      if (safe !== null) folderPaths.add(comparablePath(safe));
      continue;
    }
    if (entry.name !== PROJECT_BUNDLE_MANIFEST_NAME) {
      archiveFileCount += 1;
      if (archiveFileCount > caps.maxFiles) {
        return { ok: false, reason: 'too-many-files' };
      }
    }
    if (safe === null) {
      rejects.push({ path: entry.name, reason: 'path-traversal' });
      continue;
    }
    // Case-insensitive volumes merge `README.md` and `readme.md`.
    const path = comparablePath(safe);
    const key = path.toLowerCase();
    if (fileKeys.has(key)) return { ok: false, reason: 'malformed-zip' };
    fileKeys.add(key);
    filePaths.add(path);
    if (entry.originalSize > caps.maxEntryBytes) {
      rejects.push({ path: safe, reason: 'entry-too-large' });
      continue;
    }
    declaredBytes += entry.originalSize;
    if (declaredBytes > caps.maxUncompressedBytes) {
      return { ok: false, reason: 'zip-bomb' };
    }
    accepted.push({ entry, path: safe });
  }
  if (hasFileUsedAsFolder(filePaths, folderPaths)) {
    return { ok: false, reason: 'malformed-zip' };
  }

  let manifest: ProjectBundleManifestV1 | null = null;
  let totalBytes = 0;
  let inflatedBytes = 0;
  for (const { entry, path } of accepted) {
    const content = readEntry(entry, caps.maxUncompressedBytes - inflatedBytes);
    if (typeof content === 'string') return { ok: false, reason: content };
    inflatedBytes += content.byteLength;
    if (entry.name === PROJECT_BUNDLE_MANIFEST_NAME) {
      manifest = parseManifest(content);
    } else {
      totalBytes += content.byteLength;
      files.push({ path, bytes: content });
    }
  }

  if (files.length === 0) {
    return { ok: false, reason: 'no-files' };
  }
  return { ok: true, manifest, files, rejects, totalBytes };
}

/** More marks in a row than any volume accepts in a name. */
const UNWRITABLE_MARKS = /\p{M}{256}/u;

/**
 * Normalizing sorts each run of marks in quadratic time, so a name that no
 * volume can hold stays as it is. No path contains NUL, and as the separator it
 * sorts a folder right before its contents.
 */
function comparablePath(path: string): string {
  const normalized = UNWRITABLE_MARKS.test(path) ? path : path.normalize('NFC');
  return normalized.replaceAll('/', '\0');
}

/**
 * `LICENSE` with `license/index.ts` is a valid project on a case-sensitive
 * volume. On others the write fails, since it never replaces what exists.
 */
function hasFileUsedAsFolder(
  files: ReadonlySet<string>,
  folders: ReadonlySet<string>
): boolean {
  const sorted = [...new Set([...files, ...folders])].sort();
  return sorted.some(
    (path, index) =>
      files.has(path) &&
      (folders.has(path) || sorted[index + 1]?.startsWith(`${path}\0`))
  );
}

/** Compressed bytes per step; one step can inflate to about 4 MiB. */
const INPUT_CHUNK_BYTES = 4 * 1024;
/** The most input a valid stream takes without output: one stored block. */
const MAX_SILENT_INPUT_BYTES = 128 * 1024;

/**
 * Reads one entry, whose declared size is already within the per-entry cap.
 * Output past that size or past `budget` stops the read, so neither limit
 * depends on the header being honest.
 */
function readEntry(
  entry: ZipEntry,
  budget: number
): Uint8Array | BundleRejectReason {
  let content: Uint8Array;
  if (entry.method === 0) {
    content = entry.data;
  } else if (entry.method === 8) {
    const chunks: Uint8Array[] = [];
    let size = 0;
    let silentInput = 0;
    const inflate = new Inflate(chunk => {
      if (chunk.byteLength === 0) return;
      silentInput = 0;
      size += chunk.byteLength;
      chunks.push(chunk);
    });
    try {
      for (let offset = 0, end = 0; end < entry.data.byteLength; offset = end) {
        end = Math.min(offset + INPUT_CHUNK_BYTES, entry.data.byteLength);
        silentInput += end - offset;
        inflate.push(entry.data.subarray(offset, end), end === entry.data.byteLength);
        if (size > budget) return 'zip-bomb';
        // The inflater keeps input it cannot use and copies it on every step.
        if (size > entry.originalSize || silentInput > MAX_SILENT_INPUT_BYTES) {
          return 'malformed-zip';
        }
      }
    } catch {
      return 'malformed-zip';
    }
    content = concatByteChunks(chunks, size);
  } else {
    return 'malformed-zip';
  }
  if (content.byteLength > budget) return 'zip-bomb';
  return content.byteLength === entry.originalSize && crc32(content) === entry.crc32
    ? content
    : 'malformed-zip';
}

function concatByteChunks(chunks: Uint8Array[], totalBytes: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const output = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

/**
 * Parse the manifest bytes into a `ProjectBundleManifestV1`, or `null`
 * when malformed / wrong-version. A missing or bad manifest is NOT fatal
 * — the bundle still imports as loose files; we just lose the entry-file
 * + language hints.
 */
function parseManifest(bytes: Uint8Array): ProjectBundleManifestV1 | null {
  let raw: unknown;
  try {
    raw = JSON.parse(strU8ToString(bytes));
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null) return null;
  const record = raw as Record<string, unknown>;
  if (record.version !== PROJECT_BUNDLE_VERSION) return null;
  if (typeof record.createdAt !== 'string') return null;
  const fileCount =
    typeof record.fileCount === 'number' && Number.isFinite(record.fileCount)
      ? record.fileCount
      : 0;
  return {
    version: PROJECT_BUNDLE_VERSION,
    createdAt: record.createdAt,
    ...(typeof record.entryFile === 'string'
      ? { entryFile: record.entryFile }
      : {}),
    ...(typeof record.languageHint === 'string'
      ? { languageHint: record.languageHint }
      : {}),
    fileCount,
  };
}

/**
 * Decode UTF-8 bytes to a string without depending on the DOM
 * `TextDecoder` typings vs. node's — `TextDecoder` is global in both
 * modern Node (>=11) and every browser, so a direct call stays
 * isomorphic.
 */
function strU8ToString(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}
