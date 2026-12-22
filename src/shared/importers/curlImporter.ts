/**
 * cURL → HTTP request importer adapter and shared HTTP request mapper.
 *
 * Delegates shell tokenization and flag parsing to `src/shared/curlParser.ts`
 * so HTTP Workspace URL paste, Import Preview, and Smart Paste produce
 * identical requests, warnings, and sanitized dropped-flag lists.
 */

import { parseCurlCore } from '../curlParser';
import { isBaselineSensitiveHttpHeader } from '../httpSensitiveHeaders';
import {
  HTTP_METHODS,
  type HttpMethod,
  type HttpRequestBody,
  type HttpRequestHeader,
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
    }
  | {
      readonly ok: false;
      readonly reason: 'empty-input' | 'unrecognized-format' | 'malformed';
    };

const REDACTED_PLACEHOLDER = '<redacted>';

const FILE_BODY_REJECT_FLAGS = new Set([
  '-d',
  '--data',
  '--data-ascii',
  '--data-urlencode',
  '--json',
]);

function isHttpMethod(value: string): value is HttpMethod {
  return (HTTP_METHODS as readonly string[]).includes(value.toUpperCase());
}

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
      body = { kind: 'text', content: command.body };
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

  const method: HttpMethod = isHttpMethod(command.method)
    ? (command.method.toUpperCase() as HttpMethod)
    : command.isHeadRequest
      ? 'HEAD'
      : command.body !== null || command.hasDataFlag
        ? 'POST'
        : 'GET';

  const droppedFlags: string[] = [];
  const seenDropped = new Set<string>();
  for (const flag of [
    ...command.ignoredFlags,
    ...command.basicAuthFlags,
    ...command.cookieFlags,
    ...command.fileBodyFlags,
  ]) {
    if (!seenDropped.has(flag)) {
      seenDropped.add(flag);
      droppedFlags.push(flag);
    }
  }

  const fileBodyRejected = command.fileBodyFlags.some((flag) =>
    FILE_BODY_REJECT_FLAGS.has(flag)
  );

  const request: ParsedCurl = {
    method,
    url: command.url,
    headers,
    ...(body ? { body } : {}),
  };

  return {
    ok: true,
    request,
    droppedFlags: Object.freeze(droppedFlags),
    lossyWarnings: command.lossyWarnings,
    fileBodyRejected,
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
