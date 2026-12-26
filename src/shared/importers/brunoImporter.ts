/**
 * Bruno classic `.bru` and OpenCollection YAML → HTTP request importer.
 * Pure parser (no IPC or network); directory previews keep valid requests and report skipped paths.
 */

import { load as parseYaml } from 'js-yaml';
import {
  HTTP_METHODS,
  variableTokenMatcher,
  type HttpMethod,
  type HttpRequestBody,
  type HttpRequestHeader,
} from '../httpWorkspaceSchema';
import type {
  BrunoRejectReason,
  ImporterAdapter,
  ImporterLossyWarning,
  ImporterPreviewOutcome,
} from './types';
import type {
  CollectionImporterPreview,
  CollectionImporterResult,
  ParsedCollectionRequest,
} from './collectionTypes';
import { MAX_IMPORT_REQUESTS } from './collectionTypes';

const BRUNO_METHOD_BLOCKS: ReadonlySet<string> = new Set([
  'get',
  'post',
  'put',
  'delete',
  'patch',
  'head',
  'options',
]);

interface BruBlock {
  readonly header: string;
  readonly body: string;
}

interface BruKeyValue {
  readonly key: string;
  readonly value: string;
  readonly disabled: boolean;
}

// ---------------------------------------------------------------------------
// Normalization & Detect
// ---------------------------------------------------------------------------

const YAML_INFO_HEADER_RE = /^info[ \t]*:(?:[ \t]*(?:#.*)?)?$/im;
const YAML_HTTP_HEADER_RE = /^http[ \t]*:(?:[ \t]*(?:#.*)?)?$/im;
const YAML_GRAPHQL_HEADER_RE = /^graphql[ \t]*:(?:[ \t]*(?:#.*)?)?$/im;
const YAML_REQUEST_SECTION_RE = /^(?:http|graphql)[ \t]*:(?:[ \t]*(?:#.*)?)?$/im;
const YAML_CANDIDATE_SECTION_RE = /^(?:http|graphql|grpc|websocket)[ \t]*:(?:[ \t]*(?:#.*)?)?$/im;
const BLOCK_HEADER_LINE_RE = /^([ \t]*)([a-zA-Z][a-zA-Z0-9_-]*(?::[a-zA-Z0-9_-]+)*)[ \t]*\{(.*)$/;
const BRU_BLOCK_HEADER_START_RE = /^[a-zA-Z][a-zA-Z0-9_-]*(?::[a-zA-Z0-9_-]+)*[ \t]*\{/;

function normalizeSource(source: string): string {
  const withoutBom = source.startsWith('\uFEFF') ? source.slice(1) : source;
  return withoutBom.replace(/\r\n?/g, '\n');
}

function startsWithBruBlock(normalized: string): boolean {
  for (const line of normalized.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
    return BRU_BLOCK_HEADER_START_RE.test(trimmed);
  }
  return false;
}

/**
 * Probe: does this look like a Bruno `.bru` or OpenCollection YAML request?
 * Classic `.bru` requires a method or `meta` block plus a `url:` directive;
 * OpenCollection YAML requires column-0 `info:` with column-0 `http:` (and
 * `method:` + `url:`) or column-0 `graphql:` (and `url:`).
 */
function detectBruno(source: string): boolean {
  if (typeof source !== 'string') return false;
  const normalized = normalizeSource(source);
  const head = normalized.slice(0, 4096);
  const hasBlock = /(^|\n)[ \t]*(?:get|post|put|delete|patch|head|options|meta)[ \t]*\{/i.test(
    head
  );
  if (hasBlock && /(^|\n)[ \t]*url[ \t]*:/i.test(normalized)) return true;

  if (!YAML_INFO_HEADER_RE.test(head)) return false;
  if (
    YAML_HTTP_HEADER_RE.test(head) &&
    /(^|\n)[ \t]+method[ \t]*:/i.test(normalized) &&
    /(^|\n)[ \t]+url[ \t]*:/i.test(normalized)
  ) {
    return true;
  }
  return YAML_GRAPHQL_HEADER_RE.test(head) && /(^|\n)[ \t]+url[ \t]*:/i.test(normalized);
}

// ---------------------------------------------------------------------------
// Line-based `.bru` block extractor
// ---------------------------------------------------------------------------

function isDictionaryBlock(header: string): boolean {
  const lower = header.toLowerCase();
  return (
    BRUNO_METHOD_BLOCKS.has(lower) ||
    lower === 'meta' ||
    lower === 'headers' ||
    lower === 'query' ||
    lower === 'assert' ||
    lower === 'settings' ||
    lower.startsWith('params:') ||
    lower.startsWith('vars:') ||
    lower.startsWith('auth:') ||
    lower === 'body:form' ||
    lower === 'body:form-urlencoded' ||
    lower === 'body:multipart-form' ||
    lower === 'body:formurlencoded' ||
    lower === 'body:multipartform'
  );
}

function isBraceTrackedRawBlock(header: string): boolean {
  const lower = header.toLowerCase();
  return (
    lower === 'body' ||
    lower === 'body:json' ||
    lower === 'body:graphql' ||
    lower === 'body:graphql:vars'
  );
}

function isKnownBrunoBlockHeader(header: string): boolean {
  const lower = header.toLowerCase();
  return (
    isDictionaryBlock(lower) ||
    lower === 'body' ||
    lower.startsWith('body:') ||
    lower === 'docs' ||
    lower === 'tests' ||
    lower.startsWith('script')
  );
}

function isOuterBrunoBlockHeader(header: string, isGraphqlBody: boolean): boolean {
  const lower = header.toLowerCase();
  if (isGraphqlBody && lower === 'query') return false;
  return isKnownBrunoBlockHeader(lower);
}

function isBlockCloseLine(line: string, indent: string): boolean {
  return line.startsWith(indent) && line.slice(indent.length).trimEnd() === '}';
}

function findClosingQuote(str: string, quoteIdx: number, limitExclusive: number): number {
  const quote = str[quoteIdx];
  for (let i = quoteIdx + 1; i < limitExclusive; i += 1) {
    const ch = str[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === quote) return i;
  }
  return -1;
}

function advanceBraceDepth(
  line: string,
  state: { depth: number; inBlockString: boolean },
  isGraphql: boolean
): void {
  let inString = false;
  for (let idx = 0; idx < line.length; idx += 1) {
    const ch = line[idx];
    if (state.inBlockString) {
      if (ch === '\\' && line.startsWith('"""', idx + 1)) {
        idx += 3;
        continue;
      }
      if (line.startsWith('"""', idx)) {
        state.inBlockString = false;
        idx += 2;
      }
      continue;
    }
    if (inString) {
      if (ch === '\\') {
        idx += 1;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (isGraphql && ch === '#') break;
    if (isGraphql && line.startsWith('"""', idx)) {
      state.inBlockString = true;
      idx += 2;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') state.depth += 1;
    else if (ch === '}' && state.depth > 0) state.depth -= 1;
  }
}

// Close multiline blocks on a standalone `}` line at opening indent, respecting `'''` and raw JSON/GraphQL braces.
function extractBlocks(normalized: string): BruBlock[] | null {
  const lines = normalized.split('\n');
  const blocks: BruBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i] ?? '';
    if (rawLine.trim().length === 0) {
      i += 1;
      continue;
    }

    const match = BLOCK_HEADER_LINE_RE.exec(rawLine);
    if (!match) return null;

    const indent = match[1] ?? '';
    const header = match[2] ?? '';
    const trailing = (match[3] ?? '').trim();

    if (trailing.length > 0) {
      if (!trailing.endsWith('}')) return null;
      let depth = 1;
      for (let idx = 0; idx < trailing.length; idx += 1) {
        const ch = trailing[idx];
        if (ch === '"' || ch === "'") {
          const closedQuote = findClosingQuote(trailing, idx, trailing.length - 1);
          if (closedQuote >= 0) {
            idx = closedQuote;
            continue;
          }
        }
        if (ch === '{') depth += 1;
        else if (ch === '}') {
          depth -= 1;
          if (depth === 0 && idx !== trailing.length - 1) return null;
        }
      }
      if (depth !== 0) return null;
      blocks.push({ header, body: trailing.slice(0, -1) });
      i += 1;
      continue;
    }

    i += 1;
    const innerLines: string[] = [];
    let closed = false;
    const dictBlock = isDictionaryBlock(header);
    const braceTracked = isBraceTrackedRawBlock(header);
    const isGraphqlBody = header.toLowerCase() === 'body:graphql';
    let inTripleQuote = false;
    const braceState = { depth: 0, inBlockString: false };
    let fallbackClose: { lineIdx: number; innerLen: number } | null = null;

    while (i < lines.length) {
      const candidate = lines[i] ?? '';
      if (dictBlock) {
        if (inTripleQuote) {
          if (parseTripleQuoteClose(candidate) !== null) inTripleQuote = false;
        } else {
          if (isBlockCloseLine(candidate, indent)) {
            closed = true;
            i += 1;
            break;
          }
          const trimmed = candidate.trim();
          const effective = trimmed.startsWith('~') ? trimmed.slice(1).trim() : trimmed;
          const split = splitKeyAndValue(effective);
          if (
            split &&
            split.rawValue.startsWith("'''") &&
            parseTripleQuoteClose(split.rawValue.slice(3)) === null
          ) {
            inTripleQuote = true;
          }
        }
      } else if (braceTracked) {
        if (
          fallbackClose !== null &&
          !braceState.inBlockString &&
          (!isGraphqlBody || braceState.depth === 0) &&
          candidate.startsWith(indent)
        ) {
          const nextHeader = BLOCK_HEADER_LINE_RE.exec(candidate);
          if (
            nextHeader &&
            nextHeader[1] === indent &&
            isOuterBrunoBlockHeader(nextHeader[2] ?? '', isGraphqlBody)
          ) {
            innerLines.length = fallbackClose.innerLen;
            i = fallbackClose.lineIdx + 1;
            closed = true;
            break;
          }
        }
        if (isBlockCloseLine(candidate, indent) && !braceState.inBlockString) {
          if (braceState.depth === 0) {
            closed = true;
            i += 1;
            break;
          }
          fallbackClose = { lineIdx: i, innerLen: innerLines.length };
        }
        advanceBraceDepth(candidate, braceState, isGraphqlBody);
      } else if (isBlockCloseLine(candidate, indent)) {
        closed = true;
        i += 1;
        break;
      }

      const withoutOuter = candidate.startsWith(indent)
        ? candidate.slice(indent.length)
        : candidate;
      innerLines.push(withoutOuter);
      i += 1;
    }

    if (!closed && fallbackClose !== null) {
      innerLines.length = fallbackClose.innerLen;
      i = fallbackClose.lineIdx + 1;
      closed = true;
    }
    if (!closed) return null;
    const allIndented = innerLines.every(
      (line) => line.trim().length === 0 || line.startsWith('  ')
    );
    const bodyLines = allIndented
      ? innerLines.map((line) => (line.startsWith('  ') ? line.slice(2) : ''))
      : innerLines;
    blocks.push({ header, body: bodyLines.join('\n') });
  }

  return blocks;
}

// ---------------------------------------------------------------------------
// Dictionary block line parser (quoted keys, Bruno v2 `'''` values)
// ---------------------------------------------------------------------------

function isValidTripleQuoteTail(tail: string): boolean {
  const trimmedEnd = tail.trimEnd();
  if (trimmedEnd.length === 0) return true;
  if (trimmedEnd[0] !== ' ' && trimmedEnd[0] !== '\t') return false;
  const trimmed = trimmedEnd.trimStart();
  if (!trimmed.startsWith('@contentType(') || !trimmed.endsWith(')')) return false;
  return trimmed.indexOf(')', '@contentType('.length) === trimmed.length - 1;
}

function parseTripleQuoteClose(raw: string): string | null {
  const closeIdx = raw.lastIndexOf("'''");
  if (closeIdx < 0) return null;
  if (!isValidTripleQuoteTail(raw.slice(closeIdx + 3))) return null;
  return raw.slice(0, closeIdx);
}

function stripContentTypeAnnotation(value: string): string {
  const marker = '@contentType(';
  const idx = value.lastIndexOf(marker);
  if (idx <= 0) return value;
  const closeIdx = value.indexOf(')', idx + marker.length);
  if (closeIdx < 0) return value;
  for (let i = closeIdx + 1; i < value.length; i += 1) {
    const ch = value[i];
    if (ch !== ' ' && ch !== '\t') return value;
  }
  let end = idx;
  while (end > 0 && (value[end - 1] === ' ' || value[end - 1] === '\t')) {
    end -= 1;
  }
  return end < idx ? value.slice(0, end) : value;
}

function outdentMultilineValue(lines: ReadonlyArray<string>): string {
  let minIndent = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    const match = /^[ \t]*/.exec(line);
    const width = match ? match[0].length : 0;
    if (width < minIndent) minIndent = width;
  }
  if (!Number.isFinite(minIndent) || minIndent === 0) {
    return lines.join('\n');
  }
  return lines.map((line) => (line.trim().length === 0 ? '' : line.slice(minIndent))).join('\n');
}

function splitKeyAndValue(effective: string): { key: string; rawValue: string } | null {
  if (effective.startsWith('"')) {
    let key = '';
    let idx = 1;
    let closed = false;
    while (idx < effective.length) {
      const ch = effective[idx] ?? '';
      if (ch === '\\' && idx + 1 < effective.length) {
        key += effective[idx + 1] ?? '';
        idx += 2;
        continue;
      }
      if (ch === '"') {
        closed = true;
        idx += 1;
        break;
      }
      key += ch;
      idx += 1;
    }
    if (!closed) return null;
    while (idx < effective.length && (effective[idx] === ' ' || effective[idx] === '\t')) {
      idx += 1;
    }
    if (effective[idx] !== ':') return null;
    const trimmedKey = key.trim();
    if (trimmedKey.length === 0) return null;
    return { key: trimmedKey, rawValue: effective.slice(idx + 1).trim() };
  }

  const colonIdx = effective.indexOf(':');
  if (colonIdx <= 0) return null;
  const key = effective.slice(0, colonIdx).trim();
  if (key.length === 0) return null;
  return { key, rawValue: effective.slice(colonIdx + 1).trim() };
}

// Returns `null` on an unterminated `'''` value so callers reject the file as malformed.
function parseKeyValueLines(body: string): BruKeyValue[] | null {
  const out: BruKeyValue[] = [];
  const lines = body.split('\n');

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? '').trim();
    if (trimmed.length === 0) continue;

    const disabled = trimmed.startsWith('~');
    const effective = disabled ? trimmed.slice(1).trim() : trimmed;
    const split = splitKeyAndValue(effective);
    if (!split) continue;

    const { key, rawValue } = split;
    if (rawValue.startsWith("'''")) {
      const afterOpen = rawValue.slice(3);
      const singleLineValue = parseTripleQuoteClose(afterOpen);
      if (singleLineValue !== null) {
        out.push({ key, value: singleLineValue, disabled });
        continue;
      }

      const valueLines: string[] = [];
      let closed = false;
      for (i += 1; i < lines.length; i += 1) {
        const current = lines[i] ?? '';
        const beforeClose = parseTripleQuoteClose(current);
        if (beforeClose !== null) {
          if (beforeClose.trim().length > 0) valueLines.push(beforeClose);
          closed = true;
          break;
        }
        valueLines.push(current);
      }
      if (!closed) return null;
      const outdentedBody = outdentMultilineValue(valueLines);
      const hasFirstLine = afterOpen.trim().length > 0;
      const value = hasFirstLine
        ? valueLines.length > 0
          ? `${afterOpen}\n${outdentedBody}`
          : afterOpen
        : outdentedBody;
      out.push({ key, value, disabled });
      continue;
    }

    out.push({ key, value: stripContentTypeAnnotation(rawValue), disabled });
  }

  return out;
}

// ---------------------------------------------------------------------------
// Shared body, GraphQL, and settings helpers
// ---------------------------------------------------------------------------

function isHttpMethod(value: string): value is HttpMethod {
  return (HTTP_METHODS as readonly string[]).includes(value.toUpperCase());
}

function normalizeBrunoBodyMode(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (lower === 'formurlencoded' || lower === 'form-urlencoded' || lower === 'form') {
    return 'form-urlencoded';
  }
  if (lower === 'multipartform' || lower === 'multipart-form') {
    return 'multipart-form';
  }
  return lower;
}

function safeJsonStringify(value: unknown): string | null {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return null;
  }
}

/**
 * Combine a GraphQL query and optional variables into a JSON request body.
 * Unquoted Lingua `{{var}}` placeholders in variables stay unescaped when
 * substituting `null` yields valid JSON, so `interpolateRequest` resolves
 * them into a valid JSON object at send time without a false warning.
 */
function buildGraphqlJsonBody(
  query: string,
  rawVariables: unknown,
  warnings: Set<ImporterLossyWarning>
): HttpRequestBody | undefined {
  const trimmedQuery = query.trim();
  if (rawVariables === undefined || rawVariables === null) {
    if (trimmedQuery.length === 0) return undefined;
    return { kind: 'json', content: JSON.stringify({ query: trimmedQuery }, null, 2) };
  }

  if (typeof rawVariables !== 'string') {
    const content = safeJsonStringify({ query: trimmedQuery, variables: rawVariables });
    if (content !== null) return { kind: 'json', content };
    warnings.add('bruno-graphql-vars-unparsed');
    return trimmedQuery.length > 0
      ? { kind: 'json', content: JSON.stringify({ query: trimmedQuery }, null, 2) }
      : undefined;
  }

  const trimmedVars = rawVariables.trim();
  if (trimmedVars.length === 0) {
    if (trimmedQuery.length === 0) return undefined;
    return { kind: 'json', content: JSON.stringify({ query: trimmedQuery }, null, 2) };
  }

  try {
    const parsed = JSON.parse(trimmedVars) as unknown;
    return {
      kind: 'json',
      content: JSON.stringify({ query: trimmedQuery, variables: parsed }, null, 2),
    };
  } catch {
    if (variableTokenMatcher().test(trimmedVars)) {
      try {
        JSON.parse(trimmedVars.replace(variableTokenMatcher(), 'null'));
        const indentedVars = trimmedVars.replace(/\n/g, '\n  ');
        return {
          kind: 'json',
          content: `{\n  "query": ${JSON.stringify(trimmedQuery)},\n  "variables": ${indentedVars}\n}`,
        };
      } catch {
        // Fall through to string fallback + warning below.
      }
    }
    warnings.add('bruno-graphql-vars-unparsed');
    return {
      kind: 'json',
      content: JSON.stringify({ query: trimmedQuery, variables: trimmedVars }, null, 2),
    };
  }
}

function hasNonDefaultBrunoSettings(settings: Record<string, unknown>): boolean {
  for (const [rawKey, value] of Object.entries(settings)) {
    if (value === undefined || value === null || value === '') continue;
    const key = rawKey.trim().toLowerCase();
    if (key === 'encodeurl') {
      if (value !== true) return true;
      continue;
    }
    if (key === 'followredirects') {
      if (value !== true) return true;
      continue;
    }
    if (key === 'maxredirects') {
      if (value !== 5) return true;
      continue;
    }
    if (key === 'timeout') {
      if (value !== 0 && String(value).trim().toLowerCase() !== 'inherit') return true;
      continue;
    }
    if (key === 'forwardauthorizationheader') {
      if (value !== true) return true;
      continue;
    }
    return true;
  }
  return false;
}

function coerceBruSettingValue(raw: string): unknown {
  const lower = raw.trim().toLowerCase();
  if (lower === 'true') return true;
  if (lower === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(lower)) return Number(lower);
  return raw.trim();
}

function mapSingleBrunoBody(
  sub: string,
  body: string,
  warnings: Set<ImporterLossyWarning>
): HttpRequestBody | null | undefined {
  if (sub === 'multipart-form' || sub === 'file') {
    warnings.add('postman-formdata-file');
    return undefined;
  }
  const trimmed = body.trim();
  if (trimmed.length === 0) return undefined;
  if (sub === 'json') return { kind: 'json', content: trimmed };
  if (sub === 'form-urlencoded') {
    const pairs = parseKeyValueLines(body);
    if (pairs === null) return null;
    const content = pairs
      .filter((p) => !p.disabled)
      .map((p) => `${encodeURIComponent(p.key)}=${encodeURIComponent(p.value)}`)
      .join('&');
    return content.length > 0 ? { kind: 'form', content } : undefined;
  }
  return { kind: 'text', content: trimmed };
}

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

function rejectBruno(detail: BrunoRejectReason): ImporterPreviewOutcome<CollectionImporterPreview> {
  if (detail === 'empty-input') return { ok: false, reason: 'empty-input' };
  const reason =
    detail === 'directory-too-many-files' ||
    detail === 'directory-oversized' ||
    detail === 'directory-unreadable'
      ? 'unsupported-feature'
      : 'malformed';
  return { ok: false, reason, detail };
}

function previewBruno(source: string): ImporterPreviewOutcome<CollectionImporterPreview> {
  if (typeof source !== 'string') return rejectBruno('empty-input');
  const normalized = normalizeSource(source);
  if (normalized.trim().length === 0) return rejectBruno('empty-input');

  if (
    !startsWithBruBlock(normalized) &&
    YAML_INFO_HEADER_RE.test(normalized) &&
    YAML_REQUEST_SECTION_RE.test(normalized)
  ) {
    return previewOpenCollectionRequest(normalized);
  }
  const blocks = extractBlocks(normalized);
  if (blocks === null || blocks.length === 0) return rejectBruno('malformed');

  const warnings = new Set<ImporterLossyWarning>();
  let method: HttpMethod | null = null;
  let url = '';
  let selectedBodyMode: string | null = null;
  let selectedAuthMode: string | null = null;
  const headers: HttpRequestHeader[] = [];
  const bodyBlocks = new Map<string, string>();
  const authBlocks = new Map<string, string>();
  let title = '';

  for (const block of blocks) {
    const header = block.header.toLowerCase();
    if (BRUNO_METHOD_BLOCKS.has(header)) {
      const pairs = parseKeyValueLines(block.body);
      if (pairs === null) return rejectBruno('malformed');
      method = isHttpMethod(header) ? (header.toUpperCase() as HttpMethod) : 'GET';
      for (const { key, value, disabled } of pairs) {
        if (disabled) continue;
        const lowerKey = key.toLowerCase();
        if (lowerKey === 'url') url = value;
        else if (lowerKey === 'body' && value.length > 0) {
          selectedBodyMode = normalizeBrunoBodyMode(value);
        } else if (lowerKey === 'auth' && value.length > 0) {
          selectedAuthMode = value.trim().toLowerCase();
        }
      }
      continue;
    }
    if (header === 'meta') {
      const pairs = parseKeyValueLines(block.body);
      if (pairs === null) return rejectBruno('malformed');
      for (const { key, value, disabled } of pairs) {
        if (!disabled && key.toLowerCase() === 'name') title = value;
      }
      continue;
    }
    if (header === 'headers') {
      const pairs = parseKeyValueLines(block.body);
      if (pairs === null) return rejectBruno('malformed');
      for (const { key, value, disabled } of pairs) {
        headers.push({ name: key, value, enabled: !disabled });
      }
      continue;
    }
    if (header.startsWith('auth:')) {
      const kind = header.slice('auth:'.length).trim();
      authBlocks.set(kind, block.body);
      continue;
    }
    if (header === 'body') {
      if (!bodyBlocks.has('json')) bodyBlocks.set('json', block.body);
      continue;
    }
    if (header.startsWith('body:')) {
      const rawSub = header.slice('body:'.length).trim();
      const key = rawSub === 'graphql:vars' ? 'graphql:vars' : normalizeBrunoBodyMode(rawSub);
      bodyBlocks.set(key, block.body);
      continue;
    }
    if (header === 'settings') {
      const pairs = parseKeyValueLines(block.body);
      if (pairs === null) return rejectBruno('malformed');
      const record: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const { key, value, disabled } of pairs) {
        if (!disabled) record[key] = coerceBruSettingValue(value);
      }
      if (hasNonDefaultBrunoSettings(record)) warnings.add('bruno-settings-dropped');
      continue;
    }
    if (header.startsWith('script') || header === 'tests' || header === 'assert') {
      if (block.body.trim().length > 0) warnings.add('bruno-script-dropped');
      continue;
    }
  }

  if (method === null) return rejectBruno('invalid-shape');
  if (url.length === 0) return rejectBruno('invalid-shape');

  // Resolve auth according to the method block's `auth:` mode (or fallback to
  // auth blocks when omitted).
  if (selectedAuthMode === 'bearer') {
    const rawBearer = authBlocks.get('bearer');
    if (rawBearer !== undefined) {
      const pairs = parseKeyValueLines(rawBearer);
      if (pairs === null) return rejectBruno('malformed');
      for (const { key, value, disabled } of pairs) {
        if (!disabled && key.toLowerCase() === 'token') {
          headers.push({ name: 'Authorization', value: `Bearer ${value}`, enabled: true });
        }
      }
    }
  } else if (selectedAuthMode === 'inherit') {
    warnings.add('bruno-auth-inherit');
  } else if (selectedAuthMode !== null && selectedAuthMode !== 'none') {
    warnings.add('postman-auth-helper');
  } else if (selectedAuthMode === null) {
    for (const [kind, rawAuth] of authBlocks) {
      if (kind === 'bearer') {
        const pairs = parseKeyValueLines(rawAuth);
        if (pairs === null) return rejectBruno('malformed');
        for (const { key, value, disabled } of pairs) {
          if (!disabled && key.toLowerCase() === 'token') {
            headers.push({ name: 'Authorization', value: `Bearer ${value}`, enabled: true });
          }
        }
      } else if (kind !== 'none') {
        warnings.add('postman-auth-helper');
      }
    }
  }

  // Resolve body according to the method block's `body:` mode.
  let body: HttpRequestBody | undefined;
  if (selectedBodyMode === 'none') {
    body = undefined;
  } else if (selectedBodyMode === 'graphql') {
    body = buildGraphqlJsonBody(
      bodyBlocks.get('graphql') ?? '',
      bodyBlocks.get('graphql:vars'),
      warnings
    );
  } else if (selectedBodyMode === 'multipart-form' || selectedBodyMode === 'file') {
    warnings.add('postman-formdata-file');
    body = undefined;
  } else if (selectedBodyMode !== null) {
    const rawBody = bodyBlocks.get(selectedBodyMode);
    if (rawBody !== undefined) {
      const mapped = mapSingleBrunoBody(selectedBodyMode, rawBody, warnings);
      if (mapped === null) return rejectBruno('malformed');
      body = mapped;
    }
  } else if (bodyBlocks.has('graphql') || bodyBlocks.has('graphql:vars')) {
    body = buildGraphqlJsonBody(
      bodyBlocks.get('graphql') ?? '',
      bodyBlocks.get('graphql:vars'),
      warnings
    );
  } else {
    const first = bodyBlocks.entries().next().value;
    if (first) {
      const mapped = mapSingleBrunoBody(first[0], first[1], warnings);
      if (mapped === null) return rejectBruno('malformed');
      body = mapped;
    }
  }

  const requestName = (title.length > 0 ? title : `${method} ${url}`).slice(0, 120);
  const request: ParsedCollectionRequest = {
    name: requestName,
    method,
    url,
    headers,
    ...(body ? { body } : {}),
  };

  const preview: CollectionImporterPreview = {
    kind: 'http-collection',
    source: 'bruno',
    title: title.length > 0 ? title.slice(0, 120) : 'Imported request',
    requests: [request],
    counts: { total: 1, folders: 0, truncated: 0 },
    warnings: [...warnings],
  };
  return { ok: true, preview, warnings: preview.warnings };
}

// ---------------------------------------------------------------------------
// OpenCollection YAML request parser
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stringValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return '';
}

function hasMeaningfulValue(
  value: unknown,
  seen: WeakMap<object, 'visiting' | 'empty'> = new WeakMap()
): boolean {
  if (value === null || value === undefined || value === '') return false;
  if (typeof value !== 'object') return true;
  const status = seen.get(value);
  if (status === 'visiting') return true;
  if (status === 'empty') return false;
  seen.set(value, 'visiting');
  const children = Array.isArray(value) ? value : Object.values(value as Record<string, unknown>);
  for (const child of children) {
    if (hasMeaningfulValue(child, seen)) return true;
  }
  seen.set(value, 'empty');
  return false;
}

function mapOpenCollectionHeaders(value: unknown): HttpRequestHeader[] {
  if (Array.isArray(value)) {
    return value.flatMap((entry) => {
      if (!isRecord(entry)) return [];
      const name = stringValue(entry.name ?? entry.key).trim();
      if (!name) return [];
      return [
        {
          name,
          value: stringValue(entry.value),
          enabled: entry.enabled !== false && entry.disabled !== true,
        },
      ];
    });
  }
  if (!isRecord(value)) return [];
  return Object.entries(value).map(([name, rawValue]) => ({
    name,
    value: stringValue(rawValue),
    enabled: true,
  }));
}

function mapOpenCollectionBody(
  value: unknown,
  warnings: Set<ImporterLossyWarning>,
  forceGraphql: boolean
): HttpRequestBody | undefined {
  if (!isRecord(value)) return undefined;
  const rawType = stringValue(value.type ?? value.mode).trim();
  const type = rawType ? normalizeBrunoBodyMode(rawType) : '';

  if (type === 'none') return undefined;
  if (type === 'multipart-form' || type === 'file') {
    warnings.add('postman-formdata-file');
    return undefined;
  }

  if (forceGraphql || type === 'graphql') {
    if (isRecord(value.data)) {
      return buildGraphqlJsonBody(stringValue(value.data.query), value.data.variables, warnings);
    }
    if (typeof value.query === 'string') {
      return buildGraphqlJsonBody(value.query, value.variables, warnings);
    }
    const rawQuery = stringValue(value.data ?? value.content ?? value.text);
    return buildGraphqlJsonBody(rawQuery, value.variables, warnings);
  }

  const raw = value.data ?? value.content ?? value.text ?? value.json;
  if (raw === undefined || raw === null) return undefined;
  const content = typeof raw === 'string' ? raw : safeJsonStringify(raw);
  if (content === null || !content.trim()) return undefined;
  if (type === 'json' || value.json !== undefined) return { kind: 'json', content };
  if (type === 'form-urlencoded') {
    if (Array.isArray(raw)) {
      const encoded = raw
        .flatMap((entry) => {
          if (!isRecord(entry) || entry.enabled === false || entry.disabled === true) return [];
          const name = stringValue(entry.name ?? entry.key);
          return name
            ? [`${encodeURIComponent(name)}=${encodeURIComponent(stringValue(entry.value))}`]
            : [];
        })
        .join('&');
      return encoded ? { kind: 'form', content: encoded } : undefined;
    }
    return { kind: 'form', content };
  }
  return { kind: 'text', content };
}

function previewOpenCollectionRequest(
  source: string
): ImporterPreviewOutcome<CollectionImporterPreview> {
  let parsed: unknown;
  try {
    parsed = parseYaml(source);
  } catch {
    return rejectBruno('malformed');
  }
  if (!isRecord(parsed) || !isRecord(parsed.info)) {
    return rejectBruno('invalid-shape');
  }
  const isGraphqlSection = !isRecord(parsed.http) && isRecord(parsed.graphql);
  const section = isRecord(parsed.http)
    ? parsed.http
    : isRecord(parsed.graphql)
      ? parsed.graphql
      : null;
  if (!section) return rejectBruno('invalid-shape');

  const rawMethod = isGraphqlSection
    ? stringValue(section.method).trim().toUpperCase() || 'POST'
    : stringValue(section.method).trim().toUpperCase();
  const url = stringValue(section.url).trim();
  if (!isHttpMethod(rawMethod) || !url) return rejectBruno('invalid-shape');

  const title = stringValue(parsed.info.name).trim();
  const headers = mapOpenCollectionHeaders(section.headers);
  const warnings = new Set<ImporterLossyWarning>();

  if (typeof section.auth === 'string') {
    const authMode = section.auth.trim().toLowerCase();
    if (authMode === 'inherit') {
      warnings.add('bruno-auth-inherit');
    } else if (authMode && authMode !== 'none') {
      warnings.add('postman-auth-helper');
    }
  } else if (isRecord(section.auth)) {
    const authType = stringValue(section.auth.type).trim().toLowerCase();
    if (authType === 'bearer') {
      const token = stringValue(section.auth.token ?? section.auth.value);
      if (token) headers.push({ name: 'Authorization', value: `Bearer ${token}`, enabled: true });
    } else if (authType === 'inherit') {
      warnings.add('bruno-auth-inherit');
    } else if (authType && authType !== 'none') {
      warnings.add('postman-auth-helper');
    }
  }

  if (
    isRecord(parsed.runtime) &&
    (hasMeaningfulValue(parsed.runtime.scripts) || hasMeaningfulValue(parsed.runtime.assertions))
  ) {
    warnings.add('bruno-script-dropped');
  }
  if (isRecord(parsed.settings) && hasNonDefaultBrunoSettings(parsed.settings)) {
    warnings.add('bruno-settings-dropped');
  }

  const body = mapOpenCollectionBody(section.body, warnings, isGraphqlSection);
  const request: ParsedCollectionRequest = {
    name: (title || `${rawMethod} ${url}`).slice(0, 120),
    method: rawMethod,
    url,
    headers,
    ...(body ? { body } : {}),
  };
  const preview: CollectionImporterPreview = {
    kind: 'http-collection',
    source: 'bruno',
    title: (title || 'Imported request').slice(0, 120),
    requests: [request],
    counts: { total: 1, folders: 0, truncated: 0 },
    warnings: [...warnings],
  };
  return { ok: true, preview, warnings: preview.warnings };
}

// ---------------------------------------------------------------------------
// Directory preview (partial import with skipped-file reporting)
// ---------------------------------------------------------------------------

export interface BrunoDirectoryFile {
  readonly relativePath: string;
  readonly content: string;
}

function hasDirectOpenCollectionInfoType(head: string, infoMatchIndex: number): boolean {
  const afterInfo = head.slice(infoMatchIndex).split('\n').slice(1);
  let childIndent: number | null = null;
  for (const line of afterInfo) {
    if (line.trim().length === 0) continue;
    const indentMatch = /^([ \t]*)/.exec(line);
    const indentLen = indentMatch ? indentMatch[1]!.length : 0;
    if (indentLen === 0) break;
    if (childIndent === null) childIndent = indentLen;
    if (
      indentLen === childIndent &&
      /^type[ \t]*:[ \t]*(?:http|graphql|grpc|websocket)\b/i.test(line.slice(indentLen))
    ) {
      return true;
    }
  }
  return false;
}

function isRecognizedBrunoCandidate(normalizedPath: string, normalizedContent: string): boolean {
  const lowerPath = normalizedPath.toLowerCase();
  const base = lowerPath.split('/').at(-1) ?? '';
  if (base === 'collection.bru' || base === 'folder.bru') return false;
  if (detectBruno(normalizedContent)) return true;
  if (lowerPath.endsWith('.bru')) return true;
  if (lowerPath.endsWith('.yml') || lowerPath.endsWith('.yaml')) {
    const head = normalizedContent.slice(0, 4096);
    const infoMatch = YAML_INFO_HEADER_RE.exec(head);
    if (!infoMatch) return false;
    if (YAML_CANDIDATE_SECTION_RE.test(head)) return true;
    return hasDirectOpenCollectionInfoType(head, infoMatch.index);
  }
  return false;
}

/**
 * Flatten a capability-scoped Bruno folder into the existing collection
 * preview. Valid classic and OpenCollection files coexist and import even
 * when individual files are malformed or use unsupported protocols; skipped
 * paths are surfaced alongside the preview.
 */
export function previewBrunoDirectory(
  collectionTitle: string,
  files: ReadonlyArray<BrunoDirectoryFile>
): ImporterPreviewOutcome<CollectionImporterPreview> {
  const requests: ParsedCollectionRequest[] = [];
  const warnings = new Set<ImporterLossyWarning>();
  const folders = new Set<string>();
  const skippedPaths: string[] = [];
  let validCount = 0;

  for (const file of files) {
    const normalizedPath = file.relativePath.replaceAll('\\', '/');
    const normalizedContent = normalizeSource(file.content);
    if (!isRecognizedBrunoCandidate(normalizedPath, normalizedContent)) continue;

    let outcome: ImporterPreviewOutcome<CollectionImporterPreview>;
    try {
      outcome = previewBruno(normalizedContent);
    } catch {
      skippedPaths.push(normalizedPath);
      continue;
    }
    if (!outcome.ok) {
      skippedPaths.push(normalizedPath);
      continue;
    }

    validCount += 1;
    const parentParts = normalizedPath.split('/').slice(0, -1);
    const parent = parentParts.join('/');
    for (let depth = 1; depth <= parentParts.length; depth += 1) {
      folders.add(parentParts.slice(0, depth).join('/'));
    }
    for (const warning of outcome.warnings) warnings.add(warning);
    const request = outcome.preview.requests[0];
    if (request && requests.length < MAX_IMPORT_REQUESTS) {
      requests.push({
        ...request,
        name: (parent ? `${parent} / ${request.name}` : request.name).slice(0, 120),
      });
    }
  }

  if (validCount === 0 && skippedPaths.length === 0) return rejectBruno('directory-empty');
  if (validCount === 0 && skippedPaths.length > 0) return rejectBruno('directory-invalid-request');

  let skippedFiles: string[] | undefined;
  if (skippedPaths.length > 0) {
    warnings.add('bruno-request-skipped');
    skippedFiles = [...skippedPaths].sort((left, right) => left.localeCompare(right, 'en'));
  }

  const preview: CollectionImporterPreview = {
    kind: 'http-collection',
    source: 'bruno',
    title: collectionTitle.trim().slice(0, 120) || 'Bruno collection',
    requests,
    counts: {
      total: requests.length,
      folders: folders.size,
      truncated: Math.max(0, validCount - requests.length),
      ...(skippedFiles ? { skipped: skippedFiles.length } : {}),
    },
    ...(skippedFiles ? { skippedFiles } : {}),
    warnings: [...warnings],
  };
  return { ok: true, preview, warnings: preview.warnings };
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export const brunoImporterAdapter: ImporterAdapter<
  CollectionImporterPreview,
  CollectionImporterResult
> = {
  id: 'bruno-collection',
  titleKey: 'importPreview.importer.brunoCollection.title',
  descriptionKey: 'importPreview.importer.brunoCollection.description',
  detect: detectBruno,
  preview: previewBruno,
  import: (preview) => ({
    source: preview.source,
    title: preview.title,
    requests: preview.requests.map((r) => ({
      ...r,
      headers: r.headers.map((h) => ({ ...h })),
      ...(r.body ? { body: { ...r.body } } : {}),
    })),
  }),
};
