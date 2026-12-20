/**
 * Cross-platform path helpers used by renderer surfaces that need to
 * speak to the capability bridge.
 *
 * The renderer never sees Node's `path` module; both Windows (`\\`) and
 * POSIX (`/`) separators can show up in absolute paths arriving from
 * sessions, recent files, or deep-link URIs. These helpers stay tiny
 * and intentionally string-based so they work the same in Electron and
 * in the web build.
 */

/**
 * Split an absolute file path into `{ parent, basename }`. The parent
 * is whatever sits before the LAST separator; the basename is the
 * trailing segment. Falls back to returning the input unchanged when
 * no separator is found or the separator is at index 0 (e.g. `/foo`),
 * because re-minting against `/` is a meaningless operation.
 */
export function parentDirOf(absolutePath: string): {
  parent: string;
  basename: string;
} {
  const sep = absolutePath.includes('\\') ? '\\' : '/';
  const idx = absolutePath.lastIndexOf(sep);
  if (idx <= 0) {
    return { parent: absolutePath, basename: absolutePath };
  }
  return {
    parent: absolutePath.slice(0, idx),
    basename: absolutePath.slice(idx + 1),
  };
}

/**
 * Join an approved root path with a relative path inside it, producing
 * the display-only absolute path that surfaces in tab tooltips,
 * `sessionStore` persistence rows, and recent-files entries.
 *
 * The renderer must NEVER pass the result of `joinAbsolute` back to
 * any `window.lingua.fs.*` IPC channel — those take `(rootId,
 * relativePath)` exclusively. This helper exists only so callers can
 * stop hand-stringing `${rootPath}/${relative}` everywhere.
 */
export function joinAbsolute(rootPath: string, relative: string): string {
  if (!relative) return rootPath;
  const sep = rootPath.includes('\\') ? '\\' : '/';
  const trimmedRoot = rootPath.endsWith(sep) ? rootPath.slice(0, -1) : rootPath;
  const trimmedRel = relative.replace(/^[\\/]+/, '').replace(/[\\/]/g, sep);
  return `${trimmedRoot}${sep}${trimmedRel}`;
}

/** Matches Monaco's `Uri.toString()` so LSP document identity equals the model URI. */
export function pathToFileUri(absolutePath: string): string {
  const normalized = absolutePath.replace(/\\/g, '/');
  const path = (normalized.startsWith('/') ? normalized : `/${normalized}`).replace(
    /^\/([A-Z]):/,
    (_match, drive: string) => `/${drive.toLowerCase()}:`
  );
  return `file://${path.split('/').map(encodeUriSegment).join('/')}`;
}

function encodeUriSegment(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

/**
 * smart-truncate a long project root path
 * for tooltips and the FileTree header. Three rules, applied in
 * order:
 *
 *   1. If the path starts with the user's home directory token
 *      (`/Users/<user>` on macOS, `/home/<user>` on Linux, common
 *      `C:\\Users\\<user>` shape on Windows), collapse it to `~`.
 *   2. If the result is still longer than `maxLength`, keep the
 *      first segment + last two segments and elide the middle as
 *      `…`. Example: `/very/long/deeply/nested/project` →
 *      `/very/.../nested/project`.
 *   3. Otherwise return as-is.
 *
 * Pure helper — no `process.env.HOME` lookup; the caller passes the
 * home prefix in (the web build has no concept of a home, and the
 * desktop renderer reads it from a small IPC). Defaulting to `''`
 * means "skip step 1".
 */
export function smartTruncatePath(
  absolutePath: string,
  options: { homePrefix?: string; maxLength?: number } = {}
): string {
  const { homePrefix = '', maxLength = 48 } = options;
  let working = absolutePath;
  if (homePrefix && homePrefix.length > 0) {
    // Normalise both sides to forward slashes for prefix matching, then
    // restore the OS separator on the rebuilt path.
    const normalisedHome = homePrefix.replace(/\\/g, '/').replace(/\/+$/, '');
    const normalisedPath = working.replace(/\\/g, '/');
    if (
      normalisedHome.length > 0 &&
      (normalisedPath === normalisedHome || normalisedPath.startsWith(`${normalisedHome}/`))
    ) {
      working = `~${normalisedPath.slice(normalisedHome.length)}`;
    }
  }
  if (working.length <= maxLength) return working;
  const sep = working.includes('\\') ? '\\' : '/';
  const segments = working.split(sep).filter(Boolean);
  if (segments.length <= 3) return working;
  const head = segments[0]!;
  const tailA = segments[segments.length - 2]!;
  const tailB = segments[segments.length - 1]!;
  const prefix = working.startsWith(sep) ? sep : '';
  // Special-case the home-token short prefix so it survives the
  // ellipsis collapse (e.g. `~/.../project`).
  const headPart = head.startsWith('~') ? head : `${prefix}${head}`;
  return `${headPart}${sep}…${sep}${tailA}${sep}${tailB}`;
}

const LSP_MODEL_EXTENSIONS: Record<string, string> = { rust: '.rs', go: '.go' };

export function lspModelPathForTab(tab: {
  id: string;
  name: string;
  language: string;
  filePath?: string;
}): string | undefined {
  const extension = LSP_MODEL_EXTENSIONS[tab.language];
  if (!extension) return undefined;
  if (tab.filePath) return pathToFileUri(tab.filePath);
  const name = tab.name.endsWith(extension) ? tab.name : `${tab.name}${extension}`;
  return pathToFileUri(`/__lingua_unsaved__/${tab.id}/${name}`);
}

/** Compares non-empty display paths, normalizing Windows slashes and drive-letter case. */
export function sameDisplayFilePath(
  a: string | undefined,
  b: string | undefined
): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || b.length === 0) {
    return false;
  }
  if (a === b) return true;
  const isWin =
    typeof window !== 'undefined' && window.lingua?.platform === 'win32';
  if (!isWin && !/^[A-Za-z]:[\\/]/.test(a) && !/^[A-Za-z]:[\\/]/.test(b)) {
    return false;
  }
  const norm = (value: string) =>
    value
      .replace(/\\/g, '/')
      .replace(/^([A-Z]):/, (_m, drive: string) => `${drive.toLowerCase()}:`);
  return norm(a) === norm(b);
}
