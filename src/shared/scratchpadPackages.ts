export interface ScratchpadPackageInfo {
  readonly name: string;
  readonly version: string;
}

export interface ScratchpadPackagesState {
  readonly cacheDir: string;
  readonly packages: readonly ScratchpadPackageInfo[];
}

export interface ScratchpadPackageMutationResult {
  readonly ok: boolean;
  readonly packages: readonly ScratchpadPackageInfo[];
  readonly installed?: readonly string[];
  readonly removed?: string;
  readonly error?: string;
}

export interface ScratchpadPackagesBridge {
  list: () => Promise<ScratchpadPackagesState>;
  install: (specifiers: readonly string[]) => Promise<ScratchpadPackageMutationResult>;
  remove: (name: string) => Promise<ScratchpadPackageMutationResult>;
  clear: () => Promise<ScratchpadPackageMutationResult>;
}

const SAFE_PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9_.-]*\/)?[a-z0-9][a-z0-9_.-]*$/u;
const SAFE_VERSION_OR_TAG_RE = /^[a-z0-9][a-z0-9._^~-]{0,63}$/iu;

/**
 * Validate an npm package specifier (`name`, `@scope/name`, or with `@semver`/`@tag`).
 * Rejects flags (`--`), paths, git/http/file protocols, and shell metacharacters.
 */
export function isValidScratchpadPackageSpec(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const spec = raw.trim();
  if (spec.length === 0 || spec.length > 214) return false;
  if (spec.startsWith('-') || spec.includes('..') || spec.includes('\\') || spec.includes(':')) {
    return false;
  }

  let name = spec;
  let version: string | null = null;

  if (spec.startsWith('@')) {
    const slash = spec.indexOf('/');
    if (slash < 2) return false;
    const atVersion = spec.indexOf('@', slash + 1);
    if (atVersion !== -1) {
      name = spec.slice(0, atVersion);
      version = spec.slice(atVersion + 1);
    }
  } else {
    const atVersion = spec.indexOf('@');
    if (atVersion !== -1) {
      name = spec.slice(0, atVersion);
      version = spec.slice(atVersion + 1);
    }
  }

  if (!SAFE_PACKAGE_NAME_RE.test(name)) return false;
  if (version !== null && !SAFE_VERSION_OR_TAG_RE.test(version)) return false;
  return true;
}

export function isValidScratchpadPackageName(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 214) return false;
  return SAFE_PACKAGE_NAME_RE.test(trimmed);
}

export function extractPackageNameFromSpec(spec: string): string {
  const trimmed = spec.trim();
  if (trimmed.startsWith('@')) {
    const slash = trimmed.indexOf('/');
    if (slash < 0) return trimmed;
    const atVersion = trimmed.indexOf('@', slash + 1);
    return atVersion === -1 ? trimmed : trimmed.slice(0, atVersion);
  }
  const atVersion = trimmed.indexOf('@');
  return atVersion === -1 ? trimmed : trimmed.slice(0, atVersion);
}
