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
  const variants = new Set<string>([from]);
  if (WINDOWS_DRIVE_PATH.test(from)) {
    const posix = from.replace(/\\/g, '/');
    const backslash = from.replace(/\//g, '\\');
    const escapedBackslash = from.replace(/[/\\]/g, '\\\\');
    const encoded = encodeFileUrlPath(posix).replace(/^([A-Za-z])%3A/, '$1:');
    variants.add(posix);
    variants.add(backslash);
    variants.add(escapedBackslash);
    variants.add(`file:///${posix}`);
    variants.add(`file:///${encoded}`);
    variants.add(`/${posix}`);
    variants.add(`/${encoded}`);
  } else if (from.startsWith('/')) {
    const encoded = encodeFileUrlPath(from);
    variants.add(encoded);
    variants.add(`file://${from}`);
    variants.add(`file://${encoded}`);
  } else {
    variants.add(from.replace(/\\/g, '/'));
    variants.add(from.replace(/\//g, '\\'));
    variants.add(from.replace(/[/\\]/g, '\\\\'));
  }
  return [...variants].filter(entry => entry.length > 1).map(entry => ({ from: entry, to }));
}

/** Build a longest-first host-path scrubber so project roots win over parent directories. */
export function createHostPathScrubber(
  mappings: readonly HostPathMapping[],
  options: HostPathScrubberOptions = {}
): { scrub(text: string): string } {
  const flags = options.caseInsensitive ? 'gi' : 'g';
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
    .map(entry => ({ pattern: new RegExp(escapeRegExp(entry.from), flags), to: entry.to }));
  return {
    scrub(text: string): string {
      return compiled.reduce((result, entry) => result.replace(entry.pattern, entry.to), text);
    },
  };
}
