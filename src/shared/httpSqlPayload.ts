import type { HttpResponseV1 } from './httpWorkspaceSchema';
import { MAX_IMPORT_BYTES, sanitizeTableName, type SqlImportFormat } from './sqlWorkspace';

const ENVELOPE_ARRAY_KEYS = [
  'data',
  'items',
  'results',
  'records',
  'rows',
  'entries',
  'hits',
  'nodes',
  'list',
] as const;

const DEFAULT_UNTITLED_REQUEST_NAME = 'untitled request';

function normalizeUntitledKey(value: string): string {
  return value.trim().normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

const UUID_OR_ID_SEGMENT = /^(?:\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{24,})$/iu;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function baseContentType(contentType: string): string {
  return contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
}

function isJsonLikeContentType(base: string): boolean {
  return base === 'application/json' || base === 'text/json' || base.endsWith('+json');
}

function isNdjsonContentType(base: string): boolean {
  return base === 'application/x-ndjson' || base === 'application/ndjson' || base === 'application/jsonl';
}

function isCsvContentType(base: string): boolean {
  return base === 'text/csv' || base === 'application/csv';
}

function looksLikeNdjson(trimmed: string): boolean {
  if (!trimmed.startsWith('{')) return false;
  const lines = trimmed.split(/\r?\n/u).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return false;
  return lines[0]!.startsWith('{') && lines[0]!.endsWith('}') && lines[1]!.startsWith('{') && lines[1]!.endsWith('}');
}

/**
 * Fast render-time gate for showing the "Query in SQL" button on an HTTP response.
 * Avoids full `JSON.parse` on large payloads while filtering out binary, HTML, XML,
 * empty bodies, transport errors, and responses above the SQL import byte ceiling.
 */
export function canQueryHttpResponseInSql(
  response: Pick<HttpResponseV1, 'status' | 'body' | 'contentType' | 'sizeBytes' | 'tooLarge' | 'kind'> | undefined
): boolean {
  if (!response || response.tooLarge || response.status <= 0) return false;
  if (response.kind !== 'success') return false;
  if (response.sizeBytes > MAX_IMPORT_BYTES) return false;
  const trimmed = response.body.trim();
  if (trimmed.length === 0) return false;
  const base = baseContentType(response.contentType);
  if (base.startsWith('image/') || base === 'text/html' || base.includes('xml')) return false;
  if (isCsvContentType(base)) return true;
  if (isNdjsonContentType(base) || looksLikeNdjson(trimmed)) return true;
  if (isJsonLikeContentType(base) || base === '' || base === 'text/plain') {
    if (trimmed === '[]' || trimmed === '{}') return false;
    return trimmed.startsWith('[') || trimmed.startsWith('{');
  }
  return false;
}

type HttpSqlPayloadRejectReason = 'too-large' | 'empty-rows' | 'unsupported';

export type HttpSqlPayloadOutcome =
  | {
      ok: true;
      format: Extract<SqlImportFormat, 'json' | 'csv'>;
      bytes: Uint8Array;
      unwrappedKey?: string;
    }
  | {
      ok: false;
      reason: HttpSqlPayloadRejectReason;
    };

type RawJsonFactory = (source: string) => unknown;
type SourceReviver = (key: string, value: unknown, context?: { source?: string }) => unknown;

// Re-serializing parsed JSON rounds integers past 2^53, so number literals keep their source text where the runtime allows it.
function parseJsonLossless(text: string): unknown {
  const rawJSON = (JSON as unknown as { rawJSON?: RawJsonFactory }).rawJSON;
  if (typeof rawJSON !== 'function') return JSON.parse(text);
  const reviver: SourceReviver = (_key, value, context) =>
    typeof value === 'number' && context?.source !== undefined && String(value) !== context.source
      ? rawJSON(context.source)
      : value;
  return JSON.parse(text, reviver as Parameters<typeof JSON.parse>[1]);
}

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function normalizeParsedJsonForDuckDb(
  parsed: unknown
): { records: Array<Record<string, unknown>>; unwrappedKey?: string } | HttpSqlPayloadRejectReason {
  if (Array.isArray(parsed)) {
    if (parsed.length === 0) return 'empty-rows';
    const records = parsed.map((item) =>
      isPlainObject(item) ? item : { value: item }
    );
    return { records };
  }
  if (!isPlainObject(parsed)) return 'unsupported';
  const keys = Object.keys(parsed);
  if (keys.length === 0) return 'empty-rows';

  let sawEmptyEnvelopeArray = false;
  // Prefer common collection envelope keys (`data`, `items`, `results`, ...) when non-empty.
  for (const key of ENVELOPE_ARRAY_KEYS) {
    const candidate = parsed[key];
    if (Array.isArray(candidate)) {
      if (candidate.length === 0) {
        sawEmptyEnvelopeArray = true;
        continue;
      }
      return {
        records: candidate.map((item) => (isPlainObject(item) ? item : { value: item })),
        unwrappedKey: key,
      };
    }
  }

  // Otherwise unwrap the first own property that holds a non-empty array of plain objects.
  for (const key of keys) {
    const candidate = parsed[key];
    if (Array.isArray(candidate) && candidate.length > 0 && candidate.every(isPlainObject)) {
      return { records: candidate, unwrappedKey: key };
    }
  }

  // Paginated empty collection envelopes (`{ items: [], total: 0 }`) carry zero data rows.
  if (
    sawEmptyEnvelopeArray ||
    keys.every((key) => Array.isArray(parsed[key]) && (parsed[key] as unknown[]).length === 0)
  ) {
    return 'empty-rows';
  }

  return { records: [parsed] };
}

/**
 * Parse and normalize an HTTP response body into UTF-8 bytes ready for DuckDB
 * `importFileAsTable` (`read_json_auto` or `read_csv_auto`).
 */
export function extractHttpSqlPayload(
  response: Pick<HttpResponseV1, 'body' | 'contentType' | 'sizeBytes' | 'tooLarge'>
): HttpSqlPayloadOutcome {
  if (response.tooLarge || response.sizeBytes > MAX_IMPORT_BYTES) {
    return { ok: false, reason: 'too-large' };
  }
  const trimmed = response.body.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: 'empty-rows' };
  }
  const encoder = new TextEncoder();
  const rawBytes = encoder.encode(trimmed);
  if (rawBytes.byteLength > MAX_IMPORT_BYTES) {
    return { ok: false, reason: 'too-large' };
  }

  const base = baseContentType(response.contentType);
  if (isCsvContentType(base)) {
    return { ok: true, format: 'csv', bytes: rawBytes };
  }

  if (isNdjsonContentType(base) || looksLikeNdjson(trimmed)) {
    const lines = trimmed.split(/\r?\n/u).map((l) => l.trim()).filter(Boolean);
    const records: Array<Record<string, unknown>> = [];
    for (const line of lines) {
      let item: unknown;
      try {
        item = parseJsonLossless(line);
      } catch {
        return { ok: false, reason: 'unsupported' };
      }
      records.push(isPlainObject(item) ? item : { value: item });
    }
    if (records.length === 0) return { ok: false, reason: 'empty-rows' };
    const normalizedBytes = encoder.encode(JSON.stringify(records));
    if (normalizedBytes.byteLength > MAX_IMPORT_BYTES) return { ok: false, reason: 'too-large' };
    return { ok: true, format: 'json', bytes: normalizedBytes };
  }

  if (isJsonLikeContentType(base) || trimmed.startsWith('[') || trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = parseJsonLossless(trimmed);
    } catch {
      return { ok: false, reason: 'unsupported' };
    }
    const normalized = normalizeParsedJsonForDuckDb(parsed);
    if (typeof normalized === 'string') {
      return { ok: false, reason: normalized };
    }
    const normalizedBytes = encoder.encode(JSON.stringify(normalized.records));
    if (normalizedBytes.byteLength > MAX_IMPORT_BYTES) return { ok: false, reason: 'too-large' };
    return {
      ok: true,
      format: 'json',
      bytes: normalizedBytes,
      ...(normalized.unwrappedKey ? { unwrappedKey: normalized.unwrappedKey } : {}),
    };
  }

  return { ok: false, reason: 'unsupported' };
}

/**
 * Derive a clean base DuckDB table name from a saved HTTP request name, URL path,
 * or unwrapped envelope property. Pair with `dedupeTableName` against existing tables.
 */
export function deriveHttpSqlTableName(args: {
  requestName?: string | undefined;
  url?: string | undefined;
  unwrappedKey?: string | undefined;
  untitledNames?: ReadonlyArray<string> | undefined;
}): string {
  const trimmedName = args.requestName?.trim() ?? '';
  const untitledSet = new Set([
    '',
    DEFAULT_UNTITLED_REQUEST_NAME,
    ...(args.untitledNames ?? []).map(normalizeUntitledKey),
  ]);
  if (!untitledSet.has(normalizeUntitledKey(trimmedName))) {
    const fromName = sanitizeTableName(trimmedName);
    if (fromName !== 'table') return fromName;
  }

  if (args.url) {
    try {
      const parsedUrl = new URL(args.url);
      const segments = parsedUrl.pathname
        .split('/')
        .map((seg) => safeDecodeSegment(seg).trim())
        .filter((seg) => seg.length > 0 && !/^v\d+$/iu.test(seg) && !UUID_OR_ID_SEGMENT.test(seg));
      for (let idx = segments.length - 1; idx >= 0; idx -= 1) {
        const candidate = sanitizeTableName(segments[idx]!);
        if (candidate !== 'table') return candidate;
      }
      if (args.unwrappedKey) {
        const fromKey = sanitizeTableName(args.unwrappedKey);
        if (fromKey !== 'table') return fromKey;
      }
      const hostStem = parsedUrl.hostname.split('.')[0];
      if (hostStem) {
        const fromHost = sanitizeTableName(hostStem);
        if (fromHost !== 'table') return fromHost;
      }
    } catch {
      // Relative or malformed URLs fall through to unwrappedKey / default.
    }
  }

  if (args.unwrappedKey) {
    const fromKey = sanitizeTableName(args.unwrappedKey);
    if (fromKey !== 'table') return fromKey;
  }

  return 'http_response';
}
