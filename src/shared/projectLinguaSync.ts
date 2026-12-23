import {
  createBlankHttpRequest,
  type HttpMethod,
  type HttpQueryParam,
  type HttpRequestAuth,
  type HttpRequestBody,
  type HttpRequestHeader,
  type HttpRequestV1,
} from './httpWorkspaceSchema';
import { parseHttpRequest } from './httpWorkspacePersistence';
import { looksSecret, looksSecretValue } from './httpEnvironment';
import { redactSqlSecretsAndCode, redactSqlSecretsOnAnyEngine } from './sqlStatements';
import { isSensitiveQueryParamKey } from './sensitiveQueryParam';
import { MAX_QUERY_BYTES, type SqlQueryV1 } from './sqlWorkspace';

export const PROJECT_LINGUA_HTTP_DIR = '.lingua/http';
export const PROJECT_LINGUA_SQL_DIR = '.lingua/sql';

const SENSITIVE_HEADER_PATTERN = /(authorization|cookie|token|secret|api[-_]?key|password|passwd|credential|csrf|xsrf|session)/i;
const BEARER_OR_JWT_IN_TEXT = /\b(Bearer\s+[A-Za-z0-9._~+/=-]{8,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/g;

const ALLOWED_METHODS = new Set<HttpMethod>([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
]);

interface ProjectLinguaHttpFileV1 {
  readonly schemaVersion: 1;
  readonly kind: 'lingua-http-request';
  readonly name: string;
  readonly method: HttpMethod;
  readonly url: string;
  readonly transport?: HttpRequestV1['transport'];
  readonly timeoutMs?: number;
  readonly headers: HttpRequestHeader[];
  readonly queryParams?: HttpQueryParam[];
  readonly body?: HttpRequestBody;
  readonly auth?: HttpRequestAuth;
  readonly assertions?: HttpRequestV1['assertions'];
  readonly captures?: HttpRequestV1['captures'];
  readonly variables?: HttpRequestV1['variables'];
}

export interface ParsedProjectSqlFile {
  readonly name: string;
  readonly folder?: string;
  readonly sql: string;
}

export function isSensitiveHttpHeaderName(name: string): boolean {
  return SENSITIVE_HEADER_PATTERN.test(name.trim());
}

/** Query parameter names whose values must never leave the machine (URL params, queryParams, form bodies). */
function isSensitiveQueryParamName(name: string): boolean {
  const key = name.trim();
  return (
    isSensitiveQueryParamKey(key) ||
    looksSecret(key)
  );
}

/** Body field names: wider than the URL list, which would blank ordinary ones such as `session_page`. */
function isSecretFieldName(name: string): boolean {
  return isSensitiveQueryParamName(name) || SENSITIVE_HEADER_PATTERN.test(name);
}

/** Strip embedded URL userinfo (`user:pass@`) and blank sensitive query parameters. */
export function redactUrlSecretsForShare(rawUrl: string): string {
  // Strip user:pass@ in scheme://userinfo@host without breaking {{var}} URL templates.
  let out = rawUrl.replace(/^([a-z][a-z0-9+.-]*:\/\/)([^/?#@]+)@/i, '$1');
  if (!out.includes('?')) return out;

  const qIndex = out.indexOf('?');
  const base = out.slice(0, qIndex);
  const hashIndex = out.indexOf('#', qIndex);
  const query = hashIndex === -1 ? out.slice(qIndex + 1) : out.slice(qIndex + 1, hashIndex);
  const hash = hashIndex === -1 ? '' : out.slice(hashIndex);
  const rewritten = query
    .split('&')
    .map((part) => {
      const eq = part.indexOf('=');
      if (eq === -1) return part;
      const key = part.slice(0, eq);
      let decodedKey = key;
      try {
        decodedKey = decodeURIComponent(key);
      } catch {
        // keep raw key
      }
      const value = part.slice(eq + 1);
      if (isSensitiveQueryParamName(decodedKey) || looksSecretValue(value)) {
        return `${key}=`;
      }
      return part;
    })
    .join('&');
  out = `${base}?${rewritten}${hash}`;
  return out;
}

function redactJsonValue(value: unknown, depth = 0, keepPlaceholders = false): unknown {
  if (depth > 32) return value;
  if (typeof value === 'string') {
    if (looksSecretValue(value)) return '';
    return value.replace(BEARER_OR_JWT_IN_TEXT, '');
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactJsonValue(item, depth + 1, keepPlaceholders));
  }
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (
        isSecretFieldName(key) &&
        typeof entry === 'string' &&
        !(keepPlaceholders && isPlaceholderOnly(entry))
      ) {
        out[key] = '';
      } else {
        out[key] = redactJsonValue(entry, depth + 1, keepPlaceholders);
      }
    }
    return out;
  }
  return value;
}

/** `{{name}}`, several of them, or an auth scheme before one: nothing literal to hide. */
function isPlaceholderOnly(value: string): boolean {
  const literal = value.replace(/\{\{[^{}]*\}\}/g, '');
  return (
    literal !== value && /^\s*(?:(?:Bearer|Basic|Token|Digest)\s)?[^\p{L}\p{N}]*$/iu.test(literal)
  );
}

function decodeFormText(raw: string, plusIsSpace = true): string {
  if (!/[%+]/.test(raw)) return raw;
  return new URLSearchParams(`v=${plusIsSpace ? raw : raw.replace(/\+/g, '%2B')}`).get('v') ?? '';
}

/** A server may read `+` as a space or as itself, so a token counts under either reading. */
function hidesToken(raw: string): boolean {
  return [raw, decodeFormText(raw), decodeFormText(raw, false)].some(
    (text) => text.search(BEARER_OR_JWT_IN_TEXT) !== -1
  );
}

function maskFormPiece(piece: string): string {
  const eq = piece.indexOf('=');
  if (eq === -1) {
    const masked = piece.replace(BEARER_OR_JWT_IN_TEXT, '');
    if (!hidesToken(piece)) return piece;
    // Escapes can carry on a token past the part that matched.
    return piece.includes('%') || hidesToken(masked) ? '' : masked;
  }
  const key = piece.slice(0, eq);
  const value = piece.slice(eq + 1);
  const text = decodeFormText(value);
  const secret =
    (isSecretFieldName(decodeFormText(key)) || looksSecretValue(text)) &&
    text.trim().length > 0 &&
    !isPlaceholderOnly(text);
  if (!hidesToken(key) && (secret || hidesToken(value))) return `${key}=`;
  // The token is in the name, or runs across the `=`.
  return hidesToken(piece) ? '' : piece;
}

/** A `{` that opens JSON rather than a `{{variable}}`, or an array of values. */
const JSON_START = /^\s*(?:\{(?!\{)|\[\s*[[{"])/;
/** JSON holding `&` spans several pieces; the bound keeps malformed input linear. */
const MAX_JSON_PIECES = 50;
/** Characters a body may spend on failed parses; each one also costs a flat fee. */
const JSON_PARSE_BUDGET = 2_000_000;
const FAILED_PARSE_FEE = 1_000;

/** Object members in valid JSON text, repeated keys included. */
function countJsonMembers(json: string): number {
  const strings = json.match(/"[^"\\]*(?:\\.[^"\\]*)*"(?:\s*:)?/g) ?? [];
  return strings.filter((text) => text.endsWith(':')).length;
}

/** The value of a JSON number, the same for `1.0`, `1` and `10e-1`. */
function decimalValue(literal: string): string {
  const [, sign, whole = '', fraction = '', exponent = '0'] =
    /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(literal) ?? [];
  const digits = `${whole}${fraction}`.replace(/^0+/, '');
  const kept = /^.*[1-9]/.exec(digits)?.[0] ?? '';
  return (
    kept && `${sign}${kept}e${Number(exponent) - fraction.length + digits.length - kept.length}`
  );
}

/** True when parsing the text and writing it again loses a repeated key or digits of a number. */
function reformatLosesJson(json: string): boolean {
  try {
    if (countJsonMembers(JSON.stringify(JSON.parse(json))) !== countJsonMembers(json)) return true;
  } catch {
    return false;
  }
  const numbers = json.replace(/"[^"\\]*(?:\\.[^"\\]*)*"/g, '').match(/-?\d[\d.e+-]*/gi) ?? [];
  return numbers.some((text) => decimalValue(text) !== decimalValue(String(Number(text))));
}

/** JSON with an unquoted `{{variable}}` does not parse; an `=` in it splits no field. */
function isJsonTemplate(piece: string): boolean {
  return piece.includes('{{') && /^[^=]*"\s*:/.test(piece);
}

/**
 * Blank the secrets of a `&`-separated body in place: every other byte and every
 * `{{variable}}` stays, so the shared file still sends the same request.
 * With `jsonOnly` the pieces that are not JSON lose only their tokens.
 */
function maskBodyPieces(content: string, jsonOnly = false): string {
  const pieces = content.split('&');
  const closesJson = pieces.map((piece) => /[}\]]/.test(piece.trimEnd().slice(-1)));
  const out: string[] = [];
  let budget = JSON_PARSE_BUDGET;
  for (let i = 0; i < pieces.length; i += 1) {
    const piece = pieces[i] ?? '';
    if (!JSON_START.test(piece)) {
      out.push(jsonOnly ? piece.replace(BEARER_OR_JWT_IN_TEXT, '') : maskFormPiece(piece));
      continue;
    }
    let masked: string | null = null;
    const last = Math.min(pieces.length, i + MAX_JSON_PIECES);
    for (let end = i + 1; end <= last && masked === null && budget > 0; end += 1) {
      if (!closesJson[end - 1]) continue;
      const raw = pieces.slice(i, end).join('&');
      try {
        const parsed: unknown = JSON.parse(raw);
        const text = JSON.stringify(parsed);
        const safe = JSON.stringify(redactJsonValue(parsed, 0, true));
        // Parsing drops all but the last of a repeated key, so the raw text may hide a secret.
        const intact = safe === text && countJsonMembers(raw) === countJsonMembers(text);
        masked = intact ? raw : safe;
        i = end - 1;
      } catch {
        budget -= raw.length + FAILED_PARSE_FEE;
      }
    }
    const tokensOnly = jsonOnly || isJsonTemplate(piece);
    out.push(
      masked ?? (tokensOnly ? piece.replace(BEARER_OR_JWT_IN_TEXT, '') : maskFormPiece(piece))
    );
  }
  return out.join('&');
}

/** The body laid out as a project file holds it, with nothing blanked. */
function formatHttpBody(body: HttpRequestBody | undefined): HttpRequestBody | undefined {
  if (!body || body.kind === 'none') return undefined;
  const content = body.content ?? '';
  if (body.kind !== 'json') return { kind: body.kind, content };
  try {
    return { kind: 'json', content: JSON.stringify(JSON.parse(content), null, 2) };
  } catch {
    return { kind: 'json', content };
  }
}

/** Blank secret keys and token values inside JSON, form, and plain-text HTTP bodies. */
export function redactHttpBodyForShare(body: HttpRequestBody | undefined): HttpRequestBody | undefined {
  if (!body || body.kind === 'none') return undefined;
  const content = body.content ?? '';
  if (content.length === 0) return { kind: body.kind, content: '' };

  if (body.kind === 'json') {
    try {
      const parsed: unknown = JSON.parse(content);
      return { kind: 'json', content: JSON.stringify(redactJsonValue(parsed), null, 2) };
    } catch {
      return { kind: 'json', content: maskBodyPieces(content, true) };
    }
  }

  if (body.kind === 'form') return { kind: 'form', content: maskBodyPieces(content) };

  return { kind: 'text', content: content.replace(BEARER_OR_JWT_IN_TEXT, '') };
}

/** Deterministic ASCII filename slug for Git-friendly `.lingua/` files. */
function slugifyProjectItemName(name: string, fallback: string): string {
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned.length > 0 ? cleaned : fallback;
}

export function allocateProjectFileSlug(
  name: string,
  fallback: string,
  used: Set<string>
): string {
  const base = slugifyProjectItemName(name, fallback);
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let suffix = 2;
  while (used.has(`${base}-${suffix}`)) {
    suffix += 1;
  }
  const candidate = `${base}-${suffix}`;
  used.add(candidate);
  return candidate;
}

function sanitizeAuthForGit(
  auth: HttpRequestAuth | undefined,
  hide = (_secret: string) => ''
): HttpRequestAuth | undefined {
  if (!auth || auth.kind === 'none') return undefined;
  switch (auth.kind) {
    case 'bearer':
      return { kind: 'bearer', token: hide(auth.token ?? '') };
    case 'basic':
      return { kind: 'basic', username: auth.username ?? '', password: hide(auth.password ?? '') };
    case 'apiKey':
      return {
        kind: 'apiKey',
        apiKeyHeader: auth.apiKeyHeader ?? 'X-API-Key',
        apiKeyValue: hide(auth.apiKeyValue ?? ''),
      };
  }
}

/**
 * Serialize an HTTP request for Git-tracked `.lingua/http/<slug>.json`.
 * Strips response snapshots and blanks all secret values (URL credentials,
 * auth credentials, sensitive headers, secret query params, body secrets, and secret variables).
 */
export function serializeProjectHttpRequest(request: HttpRequestV1): string {
  return projectHttpFile(request, true);
}

/** Without `redact` it differs from the exported file only by the text that sharing blanks. */
function projectHttpFile(request: HttpRequestV1, redact: boolean): string {
  const hide = (secret: string) => (redact ? '' : secret);
  const headers: HttpRequestHeader[] = request.headers.map((header) => {
    const isSensitive =
      isSensitiveHttpHeaderName(header.name) || looksSecretValue(header.value);
    return isSensitive
      ? { name: header.name, value: hide(header.value), enabled: header.enabled }
      : { name: header.name, value: header.value, enabled: header.enabled };
  });

  const queryParams = request.queryParams?.map((param) =>
    isSensitiveQueryParamName(param.key) || looksSecretValue(param.value)
      ? { key: param.key, value: hide(param.value), enabled: param.enabled }
      : { key: param.key, value: param.value, enabled: param.enabled }
  );

  const variables = request.variables?.map((variable) =>
    variable.secret || looksSecret(variable.key) || looksSecretValue(variable.value)
      ? { ...variable, value: hide(variable.value), secret: true }
      : { ...variable }
  );

  const auth = sanitizeAuthForGit(request.auth, hide);
  const body = redact ? redactHttpBodyForShare(request.body) : formatHttpBody(request.body);

  const payload: ProjectLinguaHttpFileV1 = {
    schemaVersion: 1,
    kind: 'lingua-http-request',
    name: request.name,
    method: request.method,
    url: redact ? redactUrlSecretsForShare(request.url) : request.url,
    ...(request.transport && request.transport !== 'http' ? { transport: request.transport } : {}),
    ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
    headers,
    ...(queryParams && queryParams.length > 0 ? { queryParams } : {}),
    ...(body ? { body } : {}),
    ...(auth ? { auth } : {}),
    ...(request.assertions && request.assertions.length > 0 ? { assertions: request.assertions } : {}),
    ...(request.captures && request.captures.length > 0 ? { captures: request.captures } : {}),
    ...(variables && variables.length > 0 ? { variables } : {}),
  };

  return `${JSON.stringify(payload, null, 2)}\n`;
}

export interface ParsedProjectHttpDiagnostic {
  readonly request: HttpRequestV1 | null;
  readonly dropped: ReadonlyArray<string>;
  readonly error?: string;
}

const OPTIONAL_HTTP_BLOCKS = [
  'transport',
  'timeoutMs',
  'queryParams',
  'body',
  'auth',
  'assertions',
  'captures',
  'variables',
] as const;

/**
 * Diagnostic parser for `.lingua/http/*.json` files.
 * Reports exact invalid errors and lists any optional blocks that failed
 * validation and were dropped during fallback parsing.
 */
export function parseProjectHttpRequestWithDiagnostics(
  rawJson: string,
  fallbackName: string,
  idFactory: () => string
): ParsedProjectHttpDiagnostic {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { request: null, dropped: [], error: 'Invalid JSON syntax' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { request: null, dropped: [], error: 'Expected a JSON object' };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.kind !== 'lingua-http-request' || obj.schemaVersion !== 1) {
    return {
      request: null,
      dropped: [],
      error: 'Expected kind "lingua-http-request" with schemaVersion 1',
    };
  }
  if (typeof obj.method !== 'string' || !ALLOWED_METHODS.has(obj.method.toUpperCase() as HttpMethod)) {
    return {
      request: null,
      dropped: [],
      error: 'Invalid or missing HTTP method',
    };
  }
  if (typeof obj.url !== 'string') {
    return {
      request: null,
      dropped: [],
      error: 'Invalid or missing URL string',
    };
  }
  const method = obj.method.toUpperCase() as HttpMethod;
  const name =
    typeof obj.name === 'string' && obj.name.trim().length > 0
      ? obj.name.trim()
      : fallbackName;
  const url = obj.url;
  const headersInvalidShape = obj.headers !== undefined && !Array.isArray(obj.headers);
  const headers = Array.isArray(obj.headers) ? obj.headers : [];

  const variablesInvalidShape =
    obj.variables !== undefined &&
    (!Array.isArray(obj.variables) ||
      obj.variables.some((entry) => {
        if (typeof entry !== 'object' || entry === null) return true;
        const rec = entry as Record<string, unknown>;
        return (
          typeof rec.key !== 'string' ||
          rec.key.trim().length === 0 ||
          typeof rec.value !== 'string' ||
          typeof rec.secret !== 'boolean'
        );
      }));

  const blank = createBlankHttpRequest({ id: idFactory(), name });
  const candidate: Record<string, unknown> = {
    ...blank,
    method,
    url,
    headers,
    ...(obj.transport !== undefined ? { transport: obj.transport } : {}),
    ...(obj.timeoutMs !== undefined ? { timeoutMs: obj.timeoutMs } : {}),
    ...(obj.queryParams !== undefined ? { queryParams: obj.queryParams } : {}),
    ...(obj.body !== undefined ? { body: obj.body } : {}),
    ...(obj.auth !== undefined ? { auth: obj.auth } : {}),
    ...(obj.assertions !== undefined ? { assertions: obj.assertions } : {}),
    ...(obj.captures !== undefined ? { captures: obj.captures } : {}),
    ...(obj.variables !== undefined && !variablesInvalidShape ? { variables: obj.variables } : {}),
  };

  const validated = parseHttpRequest(candidate);
  if (validated && !headersInvalidShape && !variablesInvalidShape) {
    return { request: validated, dropped: [] };
  }

  const validHeaders = headers.filter(
    (h): h is HttpRequestHeader =>
      typeof h === 'object' &&
      h !== null &&
      typeof (h as Record<string, unknown>).name === 'string' &&
      typeof (h as Record<string, unknown>).value === 'string' &&
      typeof (h as Record<string, unknown>).enabled === 'boolean'
  );
  const dropped: string[] = [];
  if (headersInvalidShape || validHeaders.length !== headers.length) {
    dropped.push('headers');
  }
  if (variablesInvalidShape) {
    dropped.push('variables');
  }

  // Test each present optional block individually so diagnostics name every invalid block.
  const baseCandidate: Record<string, unknown> = {
    ...blank,
    method,
    url,
    headers: validHeaders,
  };
  for (const field of OPTIONAL_HTTP_BLOCKS) {
    if (obj[field] === undefined) continue;
    if (field === 'variables' && variablesInvalidShape) continue;
    const probe = parseHttpRequest({ ...baseCandidate, [field]: obj[field] });
    if (!probe) {
      dropped.push(field);
    }
  }

  if (validated) {
    return { request: validated, dropped };
  }

  // Preserve the exact fallback behavior: strip optional blocks on any mismatch.
  const fallback = parseHttpRequest(baseCandidate);
  if (!fallback) {
    return {
      request: null,
      dropped,
      error: 'Request failed base HTTP schema validation',
    };
  }
  // If every individually tested optional block passed in isolation, report present optional blocks that were stripped.
  if (dropped.length === 0) {
    for (const field of OPTIONAL_HTTP_BLOCKS) {
      if (obj[field] !== undefined) dropped.push(field);
    }
  }
  return { request: fallback, dropped };
}

/** True when `value` has text under a key that `known` lacks. Empty values say nothing. */
function hasUnknownText(value: unknown, known: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const fields = (known ?? {}) as Record<string, unknown>;
  return Object.entries(value).some(([key, entry]) => {
    if (entry === null || entry === '') return false;
    return Object.hasOwn(fields, key)
      ? hasUnknownText(entry, fields[key])
      : typeof entry !== 'object' || Object.keys(entry).length > 0;
  });
}

/**
 * True when exporting `request`, parsed from `rawJson`, would drop text of that file: a value that
 * sharing blanks, `{{variables}}` included, an unknown key, or a number or repeated key that
 * rewriting changes. Defaults and layout do not count.
 */
export function exportDropsHttpText(rawJson: string, request: HttpRequestV1): boolean {
  if (projectHttpFile(request, false) !== projectHttpFile(request, true)) return true;
  if (request.body?.kind === 'json' && reformatLosesJson(request.body.content ?? '')) return true;
  const raw = JSON.parse(rawJson) as { timeoutMs?: number };
  if (raw.timeoutMs !== request.timeoutMs) return true;
  const {
    id: _id,
    version: _version,
    createdAt: _created,
    updatedAt: _updated,
    ...fields
  } = request;
  return hasUnknownText(raw, {
    schemaVersion: 1,
    kind: 'lingua-http-request',
    ...fields,
    // The parser keeps fields of the other auth kinds, but the file never holds them.
    auth: sanitizeAuthForGit(request.auth) ?? { kind: 'none' },
  });
}

/**
 * Parse an untrusted `.lingua/http/*.json` file through the canonical `parseHttpRequest`
 * validator so malformed fields from a cloned repository are rejected or dropped safely.
 */
export function parseProjectHttpRequest(
  rawJson: string,
  fallbackName: string,
  idFactory: () => string
): HttpRequestV1 | null {
  return parseProjectHttpRequestWithDiagnostics(rawJson, fallbackName, idFactory).request;
}

/** Fast deterministic 64-bit hex fingerprint (2x FNV-1a) for sync change detection. */
function fnv64Hex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= c ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

/**
 * Canonical fingerprint of a project HTTP request: strips opaque row `id`s
 * (variables, assertions, captures) and blanks secrets so hand-authored files
 * without ids and locally populated secrets compare equal across re-imports.
 */
export function projectHttpFingerprint(request: HttpRequestV1): string {
  const normalized: HttpRequestV1 = {
    ...request,
    ...(request.assertions
      ? { assertions: request.assertions.map((a) => ({ ...a, id: '' })) }
      : {}),
    ...(request.captures
      ? { captures: request.captures.map((c) => ({ ...c, id: '' })) }
      : {}),
    ...(request.variables
      ? { variables: request.variables.map((v) => ({ ...v, id: '' })) }
      : {}),
  };
  // Files written before form bodies kept their encoding hold the re-encoded text.
  const body = redactHttpBodyForShare(request.body);
  if (body?.kind === 'form') {
    normalized.body = {
      kind: 'form',
      content: new URLSearchParams(body.content ?? '').toString(),
    };
  }
  return fnv64Hex(serializeProjectHttpRequest(normalized));
}

/** Canonical fingerprint of a project SQL query for 3-way re-import checks. */
export function projectSqlFingerprint(query: {
  name: string;
  query: string;
  folder?: string;
}): string {
  return fnv64Hex(serializeProjectSqlQuery(query));
}

/**
 * True when `query` still reads as it did when `hash` was recorded. Masking covers more over
 * time, so a hash recorded for text that was then left as written still matches.
 */
export function matchesProjectSqlFingerprint(
  query: { name: string; query: string; folder?: string },
  hash: string
): boolean {
  return hash === projectSqlFingerprint(query) || hash === fnv64Hex(projectSqlFile(query, query.query));
}

/** Also accepts a hash recorded when code after a credential name was masked. It cannot see an edit to that code. */
export function matchesOlderProjectSqlFingerprint(
  query: { name: string; query: string; folder?: string },
  hash: string
): boolean {
  return matchesProjectSqlFingerprint(query, hash) || hash === fnv64Hex(projectSqlFile(query, redactSqlSecretsAndCode(query.query)));
}

/**
 * Preserve locally entered secret values when updating a linked HTTP request
 * from a secret-blanked `.lingua/http/*.json` file.
 */
export function mergeLocalSecretsIntoImportedHttpRequest(
  existing: HttpRequestV1,
  incoming: HttpRequestV1
): HttpRequestV1 {
  // 1. Auth secrets
  let auth = incoming.auth;
  if (auth && existing.auth && auth.kind === existing.auth.kind && auth.kind !== 'none') {
    if (auth.kind === 'bearer' && !auth.token && existing.auth.token) {
      auth = { ...auth, token: existing.auth.token };
    } else if (auth.kind === 'basic' && !auth.password && existing.auth.password) {
      auth = { ...auth, password: existing.auth.password };
    } else if (auth.kind === 'apiKey' && !auth.apiKeyValue && existing.auth.apiKeyValue) {
      auth = { ...auth, apiKeyValue: existing.auth.apiKeyValue };
    }
  }

  // 2. Sensitive headers
  const existingHeadersByName = new Map<string, string>();
  for (const h of existing.headers) {
    const key = h.name.trim().toLowerCase();
    if (key && h.value.length > 0 && isSensitiveHttpHeaderName(h.name)) {
      existingHeadersByName.set(key, h.value);
    }
  }
  const headers = incoming.headers.map((h) => {
    if (h.value.length === 0 && isSensitiveHttpHeaderName(h.name)) {
      const localVal = existingHeadersByName.get(h.name.trim().toLowerCase());
      if (localVal) return { ...h, value: localVal };
    }
    return h;
  });

  // 3. Secret request-scoped variables
  const existingVarsByKey = new Map<string, string>();
  for (const v of existing.variables ?? []) {
    if (v.secret && v.value.length > 0) existingVarsByKey.set(v.key, v.value);
  }
  const variables = incoming.variables?.map((v) => {
    if (v.secret && v.value.length === 0) {
      const localVal = existingVarsByKey.get(v.key);
      if (localVal) return { ...v, value: localVal };
    }
    return v;
  });

  // 4. Secret query params in URL (when host + pathname still match)
  let url = incoming.url;
  try {
    const nextUrl = new URL(incoming.url);
    const prevUrl = new URL(existing.url);
    if (nextUrl.origin === prevUrl.origin && nextUrl.pathname === prevUrl.pathname) {
      let mutated = false;
      for (const [key, value] of [...nextUrl.searchParams.entries()]) {
        if (value === '') {
          const prevVal = prevUrl.searchParams.get(key);
          if (prevVal) {
            nextUrl.searchParams.set(key, prevVal);
            mutated = true;
          }
        }
      }
      if (mutated) url = nextUrl.toString();
    }
  } catch {
    // Templated URLs (`{{baseUrl}}/...`) are not valid WHATWG URLs; leave untouched.
  }

  // 5. Blanked sensitive queryParams rows
  const existingParams = new Map<string, string>();
  for (const p of existing.queryParams ?? []) {
    if (p.key && p.value.length > 0) existingParams.set(p.key.toLowerCase(), p.value);
  }
  const queryParams = incoming.queryParams?.map((p) => {
    if (p.value.length === 0) {
      const prevVal = existingParams.get(p.key.toLowerCase());
      if (prevVal) return { ...p, value: prevVal };
    }
    return p;
  });

  return {
    ...incoming,
    url,
    headers,
    ...(auth !== undefined ? { auth } : {}),
    ...(variables !== undefined ? { variables } : {}),
    ...(queryParams !== undefined ? { queryParams } : {}),
  };
}

const PURE_TEMPLATE_PLACEHOLDER = /^\s*\{\{\s*[A-Za-z_][A-Za-z0-9_.-]*\s*\}\}\s*$/u;

function isLiteralSecretText(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0 || PURE_TEMPLATE_PLACEHOLDER.test(trimmed)) return false;
  return true;
}

function isNonPlaceholderAuthValue(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0 || PURE_TEMPLATE_PLACEHOLDER.test(trimmed)) return false;
  // Exempt any `<scheme> {{var}}` header value (Bearer, Basic, Token, Digest, etc.).
  if (/^[A-Za-z][A-Za-z0-9._-]*\s+\{\{\s*[A-Za-z_][A-Za-z0-9_.-]*\s*\}\}$/u.test(trimmed)) {
    return false;
  }
  return true;
}

function safeDecodeQueryKey(raw: string): string {
  try {
    return decodeURIComponent(raw.replace(/\+/g, ' '));
  } catch {
    return raw;
  }
}

function jsonContainsLiteralSecret(value: unknown, parentKey?: string): boolean {
  if (typeof value === 'string') {
    if (!isLiteralSecretText(value)) return false;
    if (parentKey && isSecretFieldName(parentKey)) return true;
    return looksSecretValue(value) || value.search(BEARER_OR_JWT_IN_TEXT) !== -1;
  }
  if (Array.isArray(value)) {
    return value.some((item) => jsonContainsLiteralSecret(item));
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (jsonContainsLiteralSecret(v, k)) return true;
    }
  }
  return false;
}

function bodyContainsLiteralSecret(body: HttpRequestBody): boolean {
  if (!body.kind || body.kind === 'none' || typeof body.content !== 'string') return false;
  const content = body.content.trim();
  if (content.length === 0) return false;
  if (body.kind === 'json') {
    try {
      const parsed: unknown = JSON.parse(content);
      return jsonContainsLiteralSecret(parsed);
    } catch {
      return maskBodyPieces(content, true) !== content;
    }
  }
  if (body.kind === 'form') return maskBodyPieces(content) !== content;
  return content.search(BEARER_OR_JWT_IN_TEXT) !== -1;
}

/**
 * Inspect a `.lingua/http/*.json` payload for literal secret values so
 * `lingua project check` can steer authors toward `{{variables}}`.
 */
export function detectProjectHttpSecretLiterals(rawJson: string): ReadonlyArray<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return [];
  const obj = parsed as Record<string, unknown>;
  const warnings: string[] = [];

  if (typeof obj.url === 'string') {
    if (/^[a-z][a-z0-9+.-]*:\/\/[^/?#@]+@/iu.test(obj.url)) {
      warnings.push('url contains embedded credentials');
    }
    const qIdx = obj.url.indexOf('?');
    if (qIdx !== -1) {
      const hashIdx = obj.url.indexOf('#', qIdx);
      const query = hashIdx === -1 ? obj.url.slice(qIdx + 1) : obj.url.slice(qIdx + 1, hashIdx);
      for (const part of query.split('&')) {
        const eq = part.indexOf('=');
        if (eq === -1) continue;
        const key = safeDecodeQueryKey(part.slice(0, eq));
        const val = safeDecodeQueryKey(part.slice(eq + 1));
        if (
          isLiteralSecretText(val) &&
          (isSensitiveQueryParamName(key) || looksSecretValue(val))
        ) {
          warnings.push(`url query param "${key}" contains a literal secret`);
        }
      }
    }
  }

  if (Array.isArray(obj.headers)) {
    for (const entry of obj.headers) {
      if (typeof entry !== 'object' || entry === null) continue;
      const name = (entry as Record<string, unknown>).name;
      const val = (entry as Record<string, unknown>).value;
      if (typeof name !== 'string' || typeof val !== 'string') continue;
      if (
        isNonPlaceholderAuthValue(val) &&
        (isSensitiveHttpHeaderName(name) || looksSecretValue(val))
      ) {
        warnings.push(`header "${name}" contains a literal secret`);
      }
    }
  }

  if (Array.isArray(obj.queryParams)) {
    for (const entry of obj.queryParams) {
      if (typeof entry !== 'object' || entry === null) continue;
      const key = (entry as Record<string, unknown>).key;
      const val = (entry as Record<string, unknown>).value;
      if (typeof key !== 'string' || typeof val !== 'string') continue;
      if (
        isLiteralSecretText(val) &&
        (isSensitiveQueryParamName(key) || looksSecretValue(val))
      ) {
        warnings.push(`queryParam "${key}" contains a literal secret`);
      }
    }
  }

  if (typeof obj.auth === 'object' && obj.auth !== null && !Array.isArray(obj.auth)) {
    const auth = obj.auth as Record<string, unknown>;
    if (auth.kind === 'bearer' && typeof auth.token === 'string' && isLiteralSecretText(auth.token)) {
      warnings.push('auth.token contains a literal secret');
    } else if (
      auth.kind === 'basic' &&
      typeof auth.password === 'string' &&
      isLiteralSecretText(auth.password)
    ) {
      warnings.push('auth.password contains a literal secret');
    } else if (
      (auth.kind === 'api-key' || auth.kind === 'apiKey') &&
      typeof auth.apiKeyValue === 'string' &&
      isLiteralSecretText(auth.apiKeyValue)
    ) {
      warnings.push('auth.apiKeyValue contains a literal secret');
    }
  }

  if (Array.isArray(obj.variables)) {
    for (const entry of obj.variables) {
      if (typeof entry !== 'object' || entry === null) continue;
      const key = (entry as Record<string, unknown>).key;
      const val = (entry as Record<string, unknown>).value;
      const secret = (entry as Record<string, unknown>).secret;
      if (typeof key !== 'string' || typeof val !== 'string') continue;
      if (
        isLiteralSecretText(val) &&
        (secret === true || looksSecret(key) || looksSecretValue(val))
      ) {
        warnings.push(`variable "${key}" contains a literal secret`);
      }
    }
  }

  if (typeof obj.body === 'object' && obj.body !== null && !Array.isArray(obj.body)) {
    const body = obj.body as HttpRequestBody;
    if (bodyContainsLiteralSecret(body)) {
      warnings.push('body contains a literal secret or token');
    }
  }

  return warnings;
}

/** Detect inline SQL secrets by comparing against Lingua's canonical SQL redactor. */
export function detectProjectSqlSecretLiterals(sql: string): ReadonlyArray<string> {
  if (redactSqlSecretsOnAnyEngine(sql) !== sql) {
    return ['SQL query contains an inline credential or secret literal'];
  }
  return [];
}

/**
 * Serialize a SQL query to a Git-friendly `.lingua/sql/<slug>.sql` file.
 * Strips inline SQL secrets and omits remote connection credentials/IDs.
 */
export function serializeProjectSqlQuery(query: Pick<SqlQueryV1, 'name' | 'query' | 'folder'>): string {
  return projectSqlFile(query, redactSqlSecretsOnAnyEngine(query.query));
}

function projectSqlFile(query: Pick<SqlQueryV1, 'name' | 'folder'>, sql: string): string {
  const safeName = query.name.replace(/[\r\n]+/g, ' ').trim() || 'Untitled query';
  const lines = ['-- lingua-sql-v1', `-- name: ${safeName}`];
  if (typeof query.folder === 'string' && query.folder.trim().length > 0) {
    lines.push(`-- folder: ${query.folder.replace(/[\r\n]+/g, ' ').trim()}`);
  }
  return `${lines.join('\n')}\n${sql.trimEnd()}\n`;
}

export function parseProjectSqlQuery(
  rawSql: string,
  fallbackName: string
): ParsedProjectSqlFile | null {
  const normalized = rawSql.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  let index = 0;
  let name = fallbackName;
  let folder: string | undefined;

  if (lines[0]?.trim() === '-- lingua-sql-v1') {
    index = 1;
    while (index < lines.length) {
      const line = lines[index] ?? '';
      if (line.startsWith('-- name:')) {
        const parsedName = line.slice('-- name:'.length).trim();
        if (parsedName.length > 0) name = parsedName;
        index += 1;
        continue;
      }
      if (line.startsWith('-- folder:')) {
        const parsedFolder = line.slice('-- folder:'.length).trim();
        if (parsedFolder.length > 0) folder = parsedFolder;
        index += 1;
        continue;
      }
      break;
    }
  }

  const sql = lines.slice(index).join('\n').trim();
  if (sql.length === 0 || new TextEncoder().encode(sql).byteLength > MAX_QUERY_BYTES) return null;
  return {
    name,
    ...(folder ? { folder } : {}),
    sql,
  };
}
