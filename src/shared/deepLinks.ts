const LINGUA_DEEP_LINK_SCHEME = 'lingua';

export type DeepLinkTarget =
  | { kind: 'open-file'; filePath: string; rawUrl: string }
  | { kind: 'open-capsule'; filePath: string; rawUrl: string }
  | { kind: 'open-project'; projectPath: string; rawUrl: string }
  | { kind: 'open-snippet'; snippetId: string; rawUrl: string }
  | { kind: 'new-file'; language: string; rawUrl: string }
  // No rawUrl: the URL embeds the token, and targets show up in renderer logs.
  | { kind: 'license-token'; token: string };

export type LinguaOpenDeepLinkKind = 'open-file' | 'open-capsule' | 'open-project';

/** Bound path-carrying deep links and block control delimiters before IPC. */
const MAX_DEEP_LINK_PATH_LENGTH = 4096;
const DISALLOWED_PATH_CHARS_RE = /[\0\r\n]/u;

function parseSafeDeepLinkPath(value: string | null): string | null {
  if (typeof value !== 'string') return null;
  if (value.length === 0 || value.trim().length === 0) return null;
  if (value.length > MAX_DEEP_LINK_PATH_LENGTH) return null;
  if (DISALLOWED_PATH_CHARS_RE.test(value)) return null;
  return value;
}

export function buildLinguaOpenDeepLink(kind: LinguaOpenDeepLinkKind, targetPath: string): string {
  const safePath = parseSafeDeepLinkPath(targetPath);
  if (!safePath) {
    throw new Error('Invalid deep-link target path.');
  }
  const encoded = encodeURIComponent(safePath);
  if (kind === 'open-capsule') return `${LINGUA_DEEP_LINK_SCHEME}://capsule?file=${encoded}`;
  if (kind === 'open-project') return `${LINGUA_DEEP_LINK_SCHEME}://project?path=${encoded}`;
  return `${LINGUA_DEEP_LINK_SCHEME}://open?file=${encoded}`;
}

/** Signed tokens are a few hundred bytes; the cap keeps a hostile URL from flooding IPC. */
const MAX_LICENSE_TOKEN_LENGTH = 8192;
const LICENSE_TOKEN_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u;

/** Shape check only (`payload.signature`, base64url); the license runtime still verifies it. */
function isLicenseTokenShape(value: string): boolean {
  return value.length <= MAX_LICENSE_TOKEN_LENGTH && LICENSE_TOKEN_SHAPE.test(value);
}

const LANGUAGE_ALIASES: Record<string, string> = {
  js: 'javascript',
  javascript: 'javascript',
  ts: 'typescript',
  typescript: 'typescript',
  go: 'go',
  py: 'python',
  python: 'python',
  rs: 'rust',
  rust: 'rust',
  json: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  env: 'dotenv',
  dotenv: 'dotenv',
  toml: 'toml',
  ini: 'ini',
  cfg: 'ini',
  conf: 'ini',
  csv: 'csv',
};

function normalizeDeepLinkAction(url: URL): string {
  if (url.hostname.trim().length > 0) {
    return url.hostname.trim().toLowerCase();
  }

  return url.pathname.replace(/^\/+/u, '').split('/')[0]?.trim().toLowerCase() ?? '';
}

function normalizeDeepLinkLanguage(value: string | null): string | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return null;
  return LANGUAGE_ALIASES[normalized] ?? normalized;
}

export function isLinguaDeepLink(value: string): boolean {
  return value.startsWith(`${LINGUA_DEEP_LINK_SCHEME}://`) || value.startsWith(`${LINGUA_DEEP_LINK_SCHEME}:`);
}

export function extractLinguaDeepLinkUrl(argv: readonly string[]): string | null {
  return argv.find((arg) => isLinguaDeepLink(arg)) ?? null;
}

export function parseLinguaDeepLink(rawUrl: string): DeepLinkTarget | null {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== `${LINGUA_DEEP_LINK_SCHEME}:`) {
      return null;
    }

    const action = normalizeDeepLinkAction(url);
    if (action === 'open') {
      const filePath = parseSafeDeepLinkPath(url.searchParams.get('file'));
      if (!filePath) {
        return null;
      }

      return {
        kind: 'open-file',
        filePath,
        rawUrl,
      };
    }

    if (action === 'capsule') {
      const filePath = parseSafeDeepLinkPath(url.searchParams.get('file'));
      if (!filePath) {
        return null;
      }

      return {
        kind: 'open-capsule',
        filePath,
        rawUrl,
      };
    }

    if (action === 'project') {
      const projectPath = parseSafeDeepLinkPath(url.searchParams.get('path'));
      if (!projectPath) {
        return null;
      }

      return {
        kind: 'open-project',
        projectPath,
        rawUrl,
      };
    }

    if (action === 'snippet') {
      const snippetId = url.searchParams.get('id')?.trim();
      if (!snippetId) {
        return null;
      }

      return {
        kind: 'open-snippet',
        snippetId,
        rawUrl,
      };
    }

    if (action === 'new') {
      const language = normalizeDeepLinkLanguage(url.searchParams.get('lang'));
      if (!language) {
        return null;
      }

      return {
        kind: 'new-file',
        language,
        rawUrl,
      };
    }

    if (action === 'license') {
      const token = url.searchParams.get('token')?.trim();
      if (!token || !isLicenseTokenShape(token)) {
        return null;
      }

      return { kind: 'license-token', token };
    }

    return null;
  } catch {
    return null;
  }
}
