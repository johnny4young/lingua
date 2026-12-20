// SPDX-License-Identifier: MIT
/** Pure host-path variant expansion and scrubbing shared by Desktop MCP and the CLI. */

const WINDOWS_DRIVE_PATH = /^[A-Za-z]:[\\/]/;

export interface HostPathMapping {
  readonly from: string;
  readonly to: string;
}

export interface HostPathScrubberOptions {
  readonly caseInsensitive?: boolean;
}

// A match must end a path segment, so `/Users/me` never rewrites part of `/Users/meghan`.
// Only escapes of name characters (alphanumerics, `-`, `_`, `~`, non-ASCII bytes) continue a segment.
const ENCODED_NAME_CHAR = '%(?:2[Dd]|3[0-9]|[46][1-9A-Fa-f]|[57][0-9Aa]|5[Ff]|7[Ee]|[89A-Fa-f][0-9A-Fa-f])';
const SEGMENT_BOUNDARY = `(?![\\p{L}\\p{N}_~-]|\\.[\\p{L}\\p{N}_-]|${ENCODED_NAME_CHAR})`;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function encodeFileUrlPath(posixPath: string): string {
  return posixPath
    .split('/')
    .map(segment => encodeURIComponent(segment))
    .join('/');
}

/** Expand POSIX, Windows drive, escaped backslash, and `file://` variants for one prefix. */
export function expandHostPathVariants(from: string, to: string): Array<{ from: string; to: string }> {
  if (!from || from === '/') return [];
  const trimmed = WINDOWS_DRIVE_PATH.test(from)
    ? from.length > 3
      ? from.replace(/[\\/]+$/u, '')
      : from
    : from.replace(/\/+$/u, '');
  if (!trimmed || trimmed === '/') return [];
  const variants = new Set<string>([trimmed]);
  if (WINDOWS_DRIVE_PATH.test(trimmed)) {
    const posix = trimmed.replace(/\\/g, '/');
    const backslash = trimmed.replace(/\//g, '\\');
    const escapedBackslash = trimmed.replace(/[/\\]/g, '\\\\');
    const encodedRaw = encodeFileUrlPath(posix);
    const encodedColon = encodedRaw.replace(/^([A-Za-z])%3A/, '$1:');
    variants.add(posix);
    variants.add(backslash);
    variants.add(escapedBackslash);
    variants.add(`file:///${posix}`);
    variants.add(`file:///${encodedColon}`);
    variants.add(`file:///${encodedRaw}`);
    variants.add(`/${posix}`);
    variants.add(`/${encodedColon}`);
    variants.add(`/${encodedRaw}`);
  } else if (trimmed.startsWith('/')) {
    const encoded = encodeFileUrlPath(trimmed);
    variants.add(encoded);
    variants.add(`file://${trimmed}`);
    variants.add(`file://${encoded}`);
  } else {
    variants.add(trimmed.replace(/\\/g, '/'));
    variants.add(trimmed.replace(/\//g, '\\'));
    variants.add(trimmed.replace(/[/\\]/g, '\\\\'));
  }
  return [...variants].filter(entry => entry.length > 1).map(entry => ({ from: entry, to }));
}

/** Build a longest-first host-path scrubber (whole path segments only) so project roots win over parent directories. */
export function createHostPathScrubber(
  mappings: readonly HostPathMapping[],
  options: HostPathScrubberOptions = {}
): { scrub(text: string): string } {
  const flags = options.caseInsensitive ? 'giu' : 'gu';
  const expanded = mappings.flatMap(entry => expandHostPathVariants(entry.from, entry.to));
  const seen = new Set<string>();
  const compiled = expanded
    .sort((a, b) => b.from.length - a.from.length)
    .filter(entry => {
      const key = `${entry.from}\0${entry.to}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map(entry => ({
      pattern: new RegExp(
        `${escapeRegExp(entry.from)}${/[/\\]$/u.test(entry.from) ? '' : SEGMENT_BOUNDARY}`,
        flags
      ),
      to: entry.to,
    }));
  return {
    scrub(text: string): string {
      return compiled.reduce((result, entry) => result.replace(entry.pattern, () => entry.to), text);
    },
  };
}
