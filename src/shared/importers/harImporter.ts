import type { HttpMethod, HttpRequestBody, HttpRequestHeader } from '../httpWorkspaceSchema';
import {
  isSensitiveHttpHeaderName,
  redactHttpBodyForShare,
  redactUrlSecretsForShare,
} from '../projectLinguaSync';
import { looksSecretValue } from '../httpEnvironment';

export const HAR_MAX_ENTRIES = 100;
const HAR_MAX_SOURCE_BYTES = 10 * 1024 * 1024;

const ALLOWED_METHODS = new Set<HttpMethod>([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
]);

interface ParsedHarRequest {
  readonly name: string;
  readonly method: HttpMethod;
  readonly url: string;
  readonly headers: HttpRequestHeader[];
  readonly body?: HttpRequestBody;
}

export interface HarParseResult {
  readonly requests: ParsedHarRequest[];
  readonly skippedCount: number;
  readonly redactedHeaderCount: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Fast structural check for HAR 1.2 JSON objects (`{ log: { entries: [...] } }`). */
export function isHarDocument(parsed: unknown): boolean {
  if (!isRecord(parsed)) return false;
  const log = parsed.log;
  if (!isRecord(log)) return false;
  return Array.isArray(log.entries);
}

function normalizeMethod(raw: unknown): HttpMethod | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase() as HttpMethod;
  return ALLOWED_METHODS.has(upper) ? upper : null;
}

function deriveName(method: HttpMethod, rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const pathname = parsed.pathname === '/' ? parsed.hostname : parsed.pathname;
    const trimmed = pathname.length > 48 ? `${pathname.slice(0, 45)}...` : pathname;
    return `${method} ${trimmed}`;
  } catch {
    return `${method} ${rawUrl.slice(0, 48)}`;
  }
}

function parseHarBody(postData: unknown): HttpRequestBody | undefined {
  if (!isRecord(postData)) return undefined;
  const text = typeof postData.text === 'string' ? postData.text : '';
  const mimeType = typeof postData.mimeType === 'string' ? postData.mimeType.toLowerCase() : '';
  let body: HttpRequestBody | undefined;
  if (text.length === 0) {
    if (Array.isArray(postData.params) && postData.params.length > 0) {
      const formParams = new URLSearchParams();
      for (const entry of postData.params) {
        if (!isRecord(entry) || typeof entry.name !== 'string') continue;
        formParams.append(entry.name, typeof entry.value === 'string' ? entry.value : '');
      }
      const serialized = formParams.toString();
      if (serialized.length > 0) {
        body = { kind: 'form', content: serialized };
      }
    }
  } else if (mimeType.includes('json')) {
    body = { kind: 'json', content: text };
  } else if (mimeType.includes('x-www-form-urlencoded')) {
    body = { kind: 'form', content: text };
  } else {
    body = { kind: 'text', content: text };
  }
  return redactHttpBodyForShare(body);
}

/**
 * Parse a HAR 1.2 document into HTTP workspace request payloads.
 * Sensitive headers, URL credentials/tokens, and body secrets are blanked so
 * imported browser captures never persist live session credentials.
 */
export function parseHarRequests(source: string): HarParseResult {
  if (source.length === 0 || source.length > HAR_MAX_SOURCE_BYTES) {
    return { requests: [], skippedCount: 0, redactedHeaderCount: 0 };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    return { requests: [], skippedCount: 0, redactedHeaderCount: 0 };
  }
  if (!isHarDocument(parsed)) {
    return { requests: [], skippedCount: 0, redactedHeaderCount: 0 };
  }
  const entries = (parsed as { log: { entries: unknown[] } }).log.entries;
  const requests: ParsedHarRequest[] = [];
  let skippedCount = 0;
  let redactedHeaderCount = 0;

  for (const entry of entries) {
    if (requests.length >= HAR_MAX_ENTRIES) {
      skippedCount += 1;
      continue;
    }
    if (!isRecord(entry) || !isRecord(entry.request)) {
      skippedCount += 1;
      continue;
    }
    const req = entry.request;
    const method = normalizeMethod(req.method);
    const rawUrl = typeof req.url === 'string' ? req.url.trim() : '';
    if (!method || (!rawUrl.startsWith('http://') && !rawUrl.startsWith('https://'))) {
      skippedCount += 1;
      continue;
    }
    const url = redactUrlSecretsForShare(rawUrl);
    const headers: HttpRequestHeader[] = [];
    if (Array.isArray(req.headers)) {
      for (const item of req.headers) {
        if (!isRecord(item) || typeof item.name !== 'string') continue;
        const name = item.name.trim();
        // Skip HTTP/2 pseudo-headers and transport-managed headers.
        if (!name || name.startsWith(':')) continue;
        const lower = name.toLowerCase();
        if (lower === 'host' || lower === 'content-length') continue;
        const rawValue = typeof item.value === 'string' ? item.value : '';
        if (isSensitiveHttpHeaderName(name) || looksSecretValue(rawValue)) {
          redactedHeaderCount += 1;
          headers.push({ name, value: '', enabled: false });
        } else {
          headers.push({ name, value: rawValue, enabled: true });
        }
      }
    }
    const body = parseHarBody(req.postData);
    requests.push({
      name: deriveName(method, url),
      method,
      url,
      headers,
      ...(body ? { body } : {}),
    });
  }

  return { requests, skippedCount, redactedHeaderCount };
}
