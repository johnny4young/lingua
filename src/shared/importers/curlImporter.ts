/**
 * cURL → HTTP request importer adapter and shared HTTP request mapper.
 *
 * Delegates shell tokenization and flag parsing to `src/shared/curlParser.ts`
 * so HTTP Workspace URL paste, Import Preview, and Smart Paste produce
 * identical requests, warnings, and sanitized dropped-flag lists.
 */

import { parseCurlCore } from '../curlParser';
import { isSecretFormField } from '../httpFormSecrets';
import { isBaselineSensitiveHttpHeader } from '../httpSensitiveHeaders';
import {
  HTTP_METHODS,
  MAX_REQUEST_BODY_BYTES,
  type HttpMethod,
  type HttpRequestBody,
  type HttpRequestHeader,
  utf8ByteLength,
} from '../httpWorkspaceSchema';
import type {
  ImporterAdapter,
  ImporterLossyWarning,
  ImporterPreviewOutcome,
} from './types';

/** Parser output: a Lingua-shaped request without persistence metadata. */
export interface ParsedCurl {
  method: HttpMethod;
  url: string;
  headers: HttpRequestHeader[];
  body?: HttpRequestBody;
}

/** Preview shape includes the parsed request + the lossy-flag warnings. */
export interface CurlImporterPreview {
  /** Parsed shape with sensitive header values redacted to `'<redacted>'`. */
  readonly redacted: ParsedCurl;
  /**
   * Parsed shape with the ORIGINAL header values. NOT shown in the
   * preview UI — `import(preview)` reads from here so the persisted
   * `HttpRequestV1` round-trips the user's actual values.
   */
  readonly original: ParsedCurl;
  /** Closed-enum warning codes for lossy cURL flags we silently dropped. */
  readonly warnings: ReadonlyArray<ImporterLossyWarning>;
}

/** Commit shape — what `import(preview)` returns to the caller. */
export interface CurlImporterResult {
  readonly method: HttpMethod;
  readonly url: string;
  readonly headers: ReadonlyArray<HttpRequestHeader>;
  readonly body?: HttpRequestBody;
}

export type HttpCurlBuildResult =
  | {
      readonly ok: true;
      readonly request: ParsedCurl;
      readonly droppedFlags: readonly string[];
      readonly lossyWarnings: readonly ImporterLossyWarning[];
      readonly fileBodyRejected: boolean;
      /** Over the cap a stored request is dropped on reload. */
      readonly bodyTooLarge: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: 'empty-input' | 'unrecognized-format' | 'malformed';
    };

const REDACTED_PLACEHOLDER = '<redacted>';

function findHeaderValue(
  headers: readonly HttpRequestHeader[],
  name: string
): string | undefined {
  const lower = name.toLowerCase();
  return headers.find((header) => header.name.toLowerCase() === lower)?.value;
}

function looksLikeJsonBody(content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return false;
  }
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

/**
 * Project sync blanks secrets in a `form` body but also re-encodes it, so only
 * a body that holds a secret field, or that re-encoding keeps intact, is one.
 */
function looksLikeFormBody(content: string): boolean {
  if (!content.includes('=') || content.trimStart().startsWith('<')) return false;
  const params = new URLSearchParams(content);
  for (const [key, value] of params) {
    if (/^\s*[^\s,<>{}"']+$/.test(key) && isSecretFormField(key, value)) return true;
  }
  return params.toString() === content.replace(/%20/g, '+');
}

/**
 * Parse a cURL command into a validated HTTP Workspace request along with
 * normalized dropped-flag names and lossy-warning codes.
 */
export function buildHttpRequestFromCurl(source: string): HttpCurlBuildResult {
  const parsed = parseCurlCore(source, { requireLeadingCurl: true });
  if (!parsed.ok) {
    if (parsed.error === 'empty') return { ok: false, reason: 'empty-input' };
    if (parsed.error === 'notCurl') {
      return { ok: false, reason: 'unrecognized-format' };
    }
    return { ok: false, reason: 'malformed' };
  }

  const { command } = parsed;
  const headers: HttpRequestHeader[] = command.headerList.map(({ name, value }) => ({
    name,
    value,
    enabled: true,
  }));

  if (
    command.userAgent !== null &&
    findHeaderValue(headers, 'user-agent') === undefined
  ) {
    headers.push({
      name: 'User-Agent',
      value: command.userAgent,
      enabled: true,
    });
  }

  let body: HttpRequestBody | undefined;
  if (command.body !== null) {
    const explicitContentType = findHeaderValue(headers, 'content-type');
    const explicitIsJson =
      explicitContentType?.toLowerCase().includes('json') ?? false;

    if (command.bodySource === 'json' || explicitIsJson) {
      body = { kind: 'json', content: command.body };
    } else if (looksLikeJsonBody(command.body)) {
      body = { kind: 'json', content: command.body };
      if (explicitContentType === undefined) {
        headers.push({
          name: 'Content-Type',
          value: 'application/json',
          enabled: true,
        });
      }
    } else {
      // Project sync redacts secret fields only in `form` bodies.
      const isForm =
        explicitContentType?.toLowerCase().includes('x-www-form-urlencoded') ??
        looksLikeFormBody(command.body);
      body = { kind: isForm ? 'form' : 'text', content: command.body };
      // Match cURL's default media type for inline data flags so the client does not send text/plain.
      if (explicitContentType === undefined) {
        headers.push({
          name: 'Content-Type',
          value: 'application/x-www-form-urlencoded',
          enabled: true,
        });
      }
    }
  }

  const methodSupported = (HTTP_METHODS as readonly string[]).includes(command.method);
  const method = (methodSupported ? command.method : command.impliedMethod) as HttpMethod;

  const droppedFlags = [
    ...(methodSupported ? [] : ['-X']),
    ...command.ignoredFlags,
    ...command.basicAuthFlags,
    ...command.cookieFlags,
  ];

  const request: ParsedCurl = {
    method,
    url: command.url,
    headers,
    ...(body ? { body } : {}),
  };

  return {
    ok: true,
    request,
    droppedFlags,
    lossyWarnings: methodSupported
      ? command.lossyWarnings
      : [...new Set<ImporterLossyWarning>([...command.lossyWarnings, 'curl-other-flag'])],
    fileBodyRejected: command.fileBodyFlags.length > 0,
    bodyTooLarge: utf8ByteLength(command.body ?? '') > MAX_REQUEST_BODY_BYTES,
  };
}

/**
 * Parse a cURL command string into a `ParsedCurl`, returning `null` on
 * shape mismatch or unsupported `@file` data flags.
 */
export function tryParseCurl(source: string): ParsedCurl | null {
  const result = buildHttpRequestFromCurl(source);
  if (!result.ok || result.fileBodyRejected) return null;
  return result.request;
}

function redactHeaders(
  headers: ReadonlyArray<HttpRequestHeader>
): HttpRequestHeader[] {
  return headers.map((h) =>
    isBaselineSensitiveHttpHeader(h.name)
      ? { ...h, value: REDACTED_PLACEHOLDER }
      : { ...h }
  );
}

function previewCurl(
  source: string
): ImporterPreviewOutcome<CurlImporterPreview> {
  const result = buildHttpRequestFromCurl(source);
  if (!result.ok) {
    return { ok: false, reason: result.reason };
  }
  if (result.bodyTooLarge) {
    return { ok: false, reason: 'unsupported-feature', detail: 'oversized' };
  }
  const parsed = result.request;
  const warnings = [...result.lossyWarnings];
  const original: ParsedCurl = {
    method: parsed.method,
    url: parsed.url,
    headers: parsed.headers.map((h) => ({ ...h })),
    ...(parsed.body ? { body: { ...parsed.body } } : {}),
  };
  const redacted: ParsedCurl = {
    method: parsed.method,
    url: parsed.url,
    headers: redactHeaders(parsed.headers),
    ...(parsed.body ? { body: { ...parsed.body } } : {}),
  };
  return { ok: true, preview: { redacted, original, warnings }, warnings };
}

export const curlImporterAdapter: ImporterAdapter<
  CurlImporterPreview,
  CurlImporterResult
> = {
  id: 'curl-http',
  titleKey: 'importPreview.importer.curlHttp.title',
  descriptionKey: 'importPreview.importer.curlHttp.description',
  detect: (source) => {
    if (typeof source !== 'string') return false;
    return /^curl(?:\s|\\|$)/i.test(source.trim());
  },
  preview: previewCurl,
  import: (preview) => {
    const { original } = preview;
    return {
      method: original.method,
      url: original.url,
      headers: original.headers.map((h) => ({ ...h })),
      ...(original.body ? { body: { ...original.body } } : {}),
    };
  },
};
