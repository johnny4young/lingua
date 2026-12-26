import { encodeFormComponentValue } from '../formEncoding';

// Match runtime `{{key}}` and Postman dynamic `{{$key}}` placeholders only so
// crafted brace text like `{{a&admin=true}}` or `{{foo#frag}}` is encoded.
const PRESERVED_VARIABLE_TOKEN_SOURCE = '\\{\\{[ \\t]*\\$?[A-Za-z0-9_.-]+[ \\t]*\\}\\}';

/**
 * Percent-encode a form key or value while keeping `{{variable}}` tokens
 * literal so they remain resolvable in Lingua environments.
 */
export function encodeFormComponentPreservingTokens(text: string): string {
  if (text.length === 0) return text;
  const matcher = new RegExp(PRESERVED_VARIABLE_TOKEN_SOURCE, 'g');
  let out = '';
  let lastIndex = 0;
  for (const match of text.matchAll(matcher)) {
    const index = match.index ?? 0;
    if (index > lastIndex) {
      out += encodeFormComponentValue(text.slice(lastIndex, index));
    }
    out += match[0];
    lastIndex = index + match[0].length;
  }
  if (lastIndex < text.length) {
    out += encodeFormComponentValue(text.slice(lastIndex));
  }
  return out;
}

function encodePathChunk(chunk: string): string {
  // Encode C0 controls, space, "<>`#?{}\ (including backslash to prevent
  // WHATWG URL path traversal), DEL, and non-ASCII while keeping `/`, `%`,
  // `:`, `@`, and sub-delims intact. `/u` keeps astral surrogate pairs whole.
  return chunk.replace(/[ "<>`#?{}\\]|[^\x20-\x7E]/gu, (ch) => encodeURIComponent(ch));
}

/**
 * Encode a substituted path variable value with Postman/Bruno PATH parity
 * while keeping `{{variable}}` tokens (and optionally `<redacted>`) literal.
 */
export function encodePathValuePreservingTokens(
  text: string,
  options?: { readonly preserveRedacted?: boolean }
): string {
  if (text.length === 0) return text;
  const safe = text.replace(/\p{Surrogate}/gu, '\uFFFD');
  const matcher = new RegExp(
    options?.preserveRedacted
      ? `${PRESERVED_VARIABLE_TOKEN_SOURCE}|<redacted>`
      : PRESERVED_VARIABLE_TOKEN_SOURCE,
    'g'
  );
  let out = '';
  let lastIndex = 0;
  for (const match of safe.matchAll(matcher)) {
    const index = match.index ?? 0;
    if (index > lastIndex) {
      out += encodePathChunk(safe.slice(lastIndex, index));
    }
    out += match[0];
    lastIndex = index + match[0].length;
  }
  if (lastIndex < safe.length) {
    out += encodePathChunk(safe.slice(lastIndex));
  }
  return out;
}

/**
 * Replace whole `:name` pathname segments with values from `pathVars`, leaving
 * authority/ports, query strings, hashes, and custom colon suffixes untouched.
 */
export function substitutePathVariables(
  url: string,
  pathVars: ReadonlyMap<string, string>,
  transformValue?: (raw: string) => string
): string {
  if (url.length === 0 || pathVars.size === 0) return url;
  const queryIndex = url.indexOf('?');
  const hashIndex = url.indexOf('#');
  let baseEnd = url.length;
  if (queryIndex !== -1 && queryIndex < baseEnd) baseEnd = queryIndex;
  if (hashIndex !== -1 && hashIndex < baseEnd) baseEnd = hashIndex;

  const base = url.slice(0, baseEnd);
  const suffix = url.slice(baseEnd);
  const schemeEnd = base.indexOf('://');
  const hasLeadingScheme =
    schemeEnd > 0 && /^[A-Za-z][A-Za-z0-9+.-]*$/.test(base.slice(0, schemeEnd));
  const pathStart = hasLeadingScheme ? base.indexOf('/', schemeEnd + 3) : base.indexOf('/');
  if (pathStart === -1) return url;

  const prefix = base.slice(0, pathStart);
  const pathname = base.slice(pathStart);
  const nextPathname = pathname
    .split('/')
    .map((segment) => {
      if (segment.length <= 1 || !segment.startsWith(':')) return segment;
      const raw = pathVars.get(segment.slice(1));
      if (raw === undefined) return segment;
      const value = transformValue ? transformValue(raw) : raw;
      return value.length > 0 ? value : segment;
    })
    .join('/');
  return `${prefix}${nextPathname}${suffix}`;
}
