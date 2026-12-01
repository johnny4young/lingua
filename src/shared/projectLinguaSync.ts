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
import { redactSqlSecretsOnAnyEngine } from './sqlStatements';
import type { SqlQueryV1 } from './sqlWorkspace';

export const PROJECT_LINGUA_HTTP_DIR = '.lingua/http';
export const PROJECT_LINGUA_SQL_DIR = '.lingua/sql';

const SENSITIVE_HEADER_PATTERN = /(authorization|cookie|token|secret|api[-_]?key|password|passwd|credential|csrf|xsrf|session)/i;
const SENSITIVE_QUERY_PARAM_PATTERN = /^(token|access_?token|refresh_?token|id_?token|api_?key|apikey|secret|password|passwd|auth|auth_?token|key|client_?secret|signature|sig|session|csrf_?token)$/i;
// Presigned URLs (X-Amz-Signature, X-Goog-Credential, private_token) carry secrets under vendor-prefixed names.
const SENSITIVE_QUERY_PARAM_SUBSTRING = /(signature|credential|token|secret|passw(?:or)?d|api[-_]?key)/i;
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
    SENSITIVE_QUERY_PARAM_PATTERN.test(key) ||
    SENSITIVE_QUERY_PARAM_SUBSTRING.test(key) ||
    looksSecret(key)
  );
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

function redactJsonValue(value: unknown, depth = 0): unknown {
  if (depth > 32) return value;
  if (typeof value === 'string') {
    if (looksSecretValue(value)) return '';
    return value.replace(BEARER_OR_JWT_IN_TEXT, '');
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactJsonValue(item, depth + 1));
  }
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (
        (isSensitiveQueryParamName(key) || SENSITIVE_HEADER_PATTERN.test(key)) &&
        typeof entry === 'string'
      ) {
        out[key] = '';
      } else {
        out[key] = redactJsonValue(entry, depth + 1);
      }
    }
    return out;
  }
  return value;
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
      return { kind: 'json', content: content.replace(BEARER_OR_JWT_IN_TEXT, '') };
    }
  }

  if (body.kind === 'form') {
    const params = new URLSearchParams(content);
    const out = new URLSearchParams();
    for (const [key, value] of params.entries()) {
      const secret =
        isSensitiveQueryParamName(key) ||
        SENSITIVE_HEADER_PATTERN.test(key) ||
        looksSecretValue(value);
      out.append(key, secret ? '' : value);
    }
    return { kind: 'form', content: out.toString() };
  }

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

function sanitizeAuthForGit(auth: HttpRequestAuth | undefined): HttpRequestAuth | undefined {
  if (!auth || auth.kind === 'none') return undefined;
  switch (auth.kind) {
    case 'bearer':
      return { kind: 'bearer', token: '' };
    case 'basic':
      return { kind: 'basic', username: auth.username ?? '', password: '' };
    case 'apiKey':
      return {
        kind: 'apiKey',
        apiKeyHeader: auth.apiKeyHeader ?? 'X-API-Key',
        apiKeyValue: '',
      };
  }
}

/**
 * Serialize an HTTP request for Git-tracked `.lingua/http/<slug>.json`.
 * Strips response snapshots and blanks all secret values (URL credentials,
 * auth credentials, sensitive headers, secret query params, body secrets, and secret variables).
 */
export function serializeProjectHttpRequest(request: HttpRequestV1): string {
  const headers: HttpRequestHeader[] = request.headers.map((header) => {
    const isSensitive =
      isSensitiveHttpHeaderName(header.name) || looksSecretValue(header.value);
    return isSensitive
      ? { name: header.name, value: '', enabled: header.enabled }
      : { name: header.name, value: header.value, enabled: header.enabled };
  });

  const queryParams = request.queryParams?.map((param) =>
    isSensitiveQueryParamName(param.key) || looksSecretValue(param.value)
      ? { key: param.key, value: '', enabled: param.enabled }
      : { key: param.key, value: param.value, enabled: param.enabled }
  );

  const variables = request.variables?.map((variable) =>
    variable.secret || looksSecret(variable.key) || looksSecretValue(variable.value)
      ? { ...variable, value: '', secret: true }
      : { ...variable }
  );

  const auth = sanitizeAuthForGit(request.auth);
  const body = redactHttpBodyForShare(request.body);

  const payload: ProjectLinguaHttpFileV1 = {
    schemaVersion: 1,
    kind: 'lingua-http-request',
    name: request.name,
    method: request.method,
    url: redactUrlSecretsForShare(request.url),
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

/**
 * Parse an untrusted `.lingua/http/*.json` file through the canonical `parseHttpRequest`
 * validator so malformed fields from a cloned repository are rejected or dropped safely.
 */
export function parseProjectHttpRequest(
  rawJson: string,
  fallbackName: string,
  idFactory: () => string
): HttpRequestV1 | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.kind !== 'lingua-http-request' || obj.schemaVersion !== 1) {
    return null;
  }
  const method =
    typeof obj.method === 'string' && ALLOWED_METHODS.has(obj.method.toUpperCase() as HttpMethod)
      ? (obj.method.toUpperCase() as HttpMethod)
      : 'GET';
  const name =
    typeof obj.name === 'string' && obj.name.trim().length > 0
      ? obj.name.trim()
      : fallbackName;
  const url = typeof obj.url === 'string' ? obj.url : '';
  const headers = Array.isArray(obj.headers) ? obj.headers : [];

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
    ...(obj.variables !== undefined ? { variables: obj.variables } : {}),
  };

  const validated = parseHttpRequest(candidate);
  if (validated) return validated;

  // Retry stripping optional complex fields so one bad optional block does not drop valid headers/URL.
  return parseHttpRequest({
    ...blank,
    method,
    url,
    headers: headers.filter(
      (h): h is HttpRequestHeader =>
        typeof h === 'object' &&
        h !== null &&
        typeof (h as Record<string, unknown>).name === 'string' &&
        typeof (h as Record<string, unknown>).value === 'string' &&
        typeof (h as Record<string, unknown>).enabled === 'boolean'
    ),
  });
}

/**
 * Serialize a SQL query to a Git-friendly `.lingua/sql/<slug>.sql` file.
 * Strips inline SQL secrets and omits remote connection credentials/IDs.
 */
export function serializeProjectSqlQuery(query: Pick<SqlQueryV1, 'name' | 'query' | 'folder'>): string {
  const safeName = query.name.replace(/[\r\n]+/g, ' ').trim() || 'Untitled query';
  const lines = ['-- lingua-sql-v1', `-- name: ${safeName}`];
  if (typeof query.folder === 'string' && query.folder.trim().length > 0) {
    lines.push(`-- folder: ${query.folder.replace(/[\r\n]+/g, ' ').trim()}`);
  }
  const safeSql = redactSqlSecretsOnAnyEngine(query.query).trimEnd();
  return `${lines.join('\n')}\n${safeSql}\n`;
}

export function parseProjectSqlQuery(
  rawSql: string,
  fallbackName: string
): ParsedProjectSqlFile | null {
  const normalized = rawSql.replace(/\r\n/g, '\n');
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
  if (sql.length === 0) return null;
  return {
    name,
    ...(folder ? { folder } : {}),
    sql,
  };
}
