/**
 * HTTP environments + `{{variable}}` interpolation
 * with secret-aware redaction.
 *
 * An HTTP environment is a named bag of `{{key}}` → value bindings the
 * user can swap (dev / staging / prod) without rewriting every request.
 * On send, the active environment (joined with collection and request
 * variables by `layeredEnvironment` when scopes are on) is interpolated into
 * the request's URL, header values, and body content. Some bindings are flagged
 * `secret: true` — those are the privacy-critical part of this module.
 *
 * Privacy posture (READ THIS BEFORE TOUCHING ANY MASK FUNCTION):
 *
 *   - The OUTBOUND request (`interpolateRequest`) resolves ALL vars,
 *     secret and non-secret alike — the secret value must reach the
 *     wire or the request would not authenticate. This is the ONLY
 *     surface that ever carries a resolved secret.
 *   - Every PERSISTED / SHARED / DISPLAYED surface (capsule source,
 *     copy-as-cURL, the editor resolution preview, telemetry, the
 *     recorded response) must NEVER carry a resolved secret value.
 *     `maskSecretsForCapsule` keeps secret tokens as their literal
 *     `{{key}}` placeholder; `maskSecretValuesInResponse` scrubs any
 *     secret value a server happened to echo back into the response.
 *   - A leaked secret is the worst failure mode for this change. When in
 *     doubt, mask. The resolved secret lives only inside the single
 *     `fetch` call and nowhere else.
 *
 * All functions in this module are pure data transforms — no IPC, no
 * side effects, no stateful module-level regex — with ONE documented
 * exception: `parseEnvVariables` (in `httpWorkspacePersistence.ts`) backfills a missing opaque row `id` via
 * `crypto.randomUUID()` , so the parser is non-pure for
 * that single non-semantic field only. `parseHttpEnvironment` is the
 * defense-in-depth boundary at the localStorage rehydrate edge, mirroring
 * `parseHttpRequest` in `httpWorkspacePersistence.ts`.
 */

import type {
  HttpRequestAuth,
  HttpRequestV1,
  HttpResponseV1,
} from './httpWorkspaceSchema';
import { parseEnvVariables } from './httpWorkspacePersistence';
import { encodeFormComponentValue } from './formEncoding';

export { parseEnvVariables };

/**
 * One variable binding in an environment.
 *
 *   - `id`     — an opaque client-side row id used ONLY
 *     as the React list key + the @dnd-kit drag-reorder handle. It is NOT
 *     user-visible, NOT part of the value identity (two rows with the same
 *     key/value/secret but different ids are equivalent bindings), and is
 *     STRIPPED on export (`exportEnvironmentJson`) so a shared environment
 *     carries no instance-local ids. Minted via `crypto.randomUUID()` on
 *     create / clone / import; `parseEnvVariable` backfills it for rows
 *     persisted before this field existed.
 *   - `key`    — the token name (matches `VARIABLE_TOKEN`'s charset
 *     `[A-Za-z0-9_.-]+`). Looked up against `{{key}}` tokens.
 *   - `value`  — the substitution string. May be empty (an empty value
 *     counts as "no value" for `findUnresolvedVariables`).
 *   - `secret` — when true, the value is NEVER surfaced on a persisted /
 *     shared / displayed surface (see the file-header privacy posture).
 *     It is still resolved on the outbound request.
 */
export interface HttpEnvVariableV1 {
  /**
   * Opaque client-side row id (React key + drag-reorder handle). Not
   * user-visible, not part of the value identity, stripped on export.
   */
  id: string;
  key: string;
  value: string;
  secret: boolean;
}

/**
 * case-insensitive heuristic for "this key looks like a
 * secret". Matches a `_TOKEN` / `_KEY` / `_SECRET` suffix, the whole-word
 * `PASSWORD` / `TOKEN` / `KEY` / `SECRET`, or a `PASSWORD` substring (so
 * `DB_PASSWORD`, `apiPassword`, `MY_API_TOKEN`, `STRIPE_SECRET_KEY`, a bare
 * `password` / `token` all match). Drives the manager's secret-by-default
 * suggestion ONLY — it never forces `secret` on a row the user explicitly
 * unset (that policy lives in the manager, not here). Pure + exported so it
 * is unit-testable.
 *
 * Deliberately conservative on false positives: `host`, `name`, `url`,
 * `base`, `path`, `id` do NOT match.
 */
export function looksSecret(key: string): boolean {
  if (typeof key !== 'string' || key.length === 0) return false;
  // Normalise camelCase → snake so `apiKey` / `clientSecret` expose the
  // trailing word boundary that `API_KEY` / `CLIENT_SECRET` already have.
  const normalised = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
  // `(^|[^A-Z0-9])` anchors the trailing word so `HOST_KEY` / `API_TOKEN` /
  // `API_KEY` / bare `KEY` / `TOKEN` match while `MONKEY` / `BROKER`
  // (KEY/KER inside a word) do not. A PASSWORD substring matches anywhere —
  // a password rarely belongs on a non-secret token.
  return (
    /(^|[^A-Z0-9])(TOKEN|KEY|APIKEY|SECRET|PASSWORD|JWT|BEARER|AUTH|COOKIE|SESSION|SESSION_ID|SID|CSRF|XSRF)$/.test(normalised) ||
    normalised.includes('PASSWORD')
  );
}

const PCT_TOKEN_BASE = 0x10000;

interface TextSpan {
  start: number;
  end: number;
}

interface CanonicalTokenStream {
  tokens: Int32Array;
  starts: Int32Array;
  ends: Int32Array;
  length: number;
}

function hexNibble(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

// Percent-encoded bytes whose raw and %XX forms are equivalent across form, RFC 3986, and WHATWG URL query serializers.
function isCanonicalDecodedByte(byte: number): boolean {
  switch (byte) {
    case 0x20: // ' '
    case 0x21: // '!'
    case 0x22: // '"'
    case 0x23: // '#'
    case 0x27: // "'"
    case 0x28: // '('
    case 0x29: // ')'
    case 0x2a: // '*'
    case 0x3c: // '<'
    case 0x3e: // '>'
    case 0x7e: // '~'
      return true;
    default:
      return false;
  }
}

function needsCanonicalSearch(secret: string): boolean {
  for (let i = 0; i < secret.length; i += 1) {
    const c = secret.charCodeAt(i);
    const strictlyUnreserved =
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      (c >= 48 && c <= 57) ||
      c === 45 || // -
      c === 46 || // .
      c === 95; // _
    if (!strictlyUnreserved) return true;
  }
  return false;
}

// Project input into atomic tokens so %XX hex digits never match literal characters and every token maps back to exact source offsets.
function tokenizeCanonicalInput(input: string, plusAsSpace: boolean): CanonicalTokenStream {
  const n = input.length;
  const tokens = new Int32Array(n);
  const starts = new Int32Array(n);
  const ends = new Int32Array(n);
  let len = 0;

  for (let i = 0; i < n; ) {
    const code = input.charCodeAt(i);
    if (plusAsSpace && code === 43) {
      tokens[len] = 32;
      starts[len] = i;
      ends[len] = i + 1;
      len += 1;
      i += 1;
    } else if (code === 37 && i + 2 < n) {
      const h1 = hexNibble(input.charCodeAt(i + 1));
      const h2 = hexNibble(input.charCodeAt(i + 2));
      if (h1 !== -1 && h2 !== -1) {
        const byte = (h1 << 4) | h2;
        tokens[len] = isCanonicalDecodedByte(byte) ? byte : PCT_TOKEN_BASE | byte;
        starts[len] = i;
        ends[len] = i + 3;
        len += 1;
        i += 3;
      } else {
        tokens[len] = code;
        starts[len] = i;
        ends[len] = i + 1;
        len += 1;
        i += 1;
      }
    } else {
      tokens[len] = code;
      starts[len] = i;
      ends[len] = i + 1;
      len += 1;
      i += 1;
    }
  }

  return {
    tokens: len === n ? tokens : tokens.subarray(0, len),
    starts: len === n ? starts : starts.subarray(0, len),
    ends: len === n ? ends : ends.subarray(0, len),
    length: len,
  };
}

function tokenizeCanonicalSecret(secret: string): {
  tokens: Int32Array;
  hasAsciiPctToken: boolean;
  hasDecodedChar: boolean;
  hasNonAsciiOrControl: boolean;
} {
  const encoded = encodeFormComponentValue(secret);
  const tokens = new Int32Array(encoded.length);
  let len = 0;
  let hasAsciiPctToken = false;
  let hasDecodedChar = false;
  let hasNonAsciiOrControl = false;

  for (let i = 0; i < encoded.length; ) {
    const code = encoded.charCodeAt(i);
    if (code === 37 && i + 2 < encoded.length) {
      const h1 = hexNibble(encoded.charCodeAt(i + 1));
      const h2 = hexNibble(encoded.charCodeAt(i + 2));
      if (h1 !== -1 && h2 !== -1) {
        const byte = (h1 << 4) | h2;
        if (isCanonicalDecodedByte(byte)) {
          tokens[len] = byte;
          hasDecodedChar = true;
        } else {
          tokens[len] = PCT_TOKEN_BASE | byte;
          if (byte < 0x20 || byte >= 0x7f) {
            hasNonAsciiOrControl = true;
          } else {
            hasAsciiPctToken = true;
          }
        }
        len += 1;
        i += 3;
        continue;
      }
    }
    tokens[len] = code;
    if (isCanonicalDecodedByte(code)) hasDecodedChar = true;
    len += 1;
    i += 1;
  }

  return {
    tokens: len === encoded.length ? tokens : tokens.subarray(0, len),
    hasAsciiPctToken,
    hasDecodedChar,
    hasNonAsciiOrControl,
  };
}

function tokenizeUrlQuerySecret(secret: string): Int32Array {
  const out: number[] = [];
  for (let i = 0; i < secret.length; ) {
    const code = secret.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      out.push(code);
      i += 1;
    } else {
      const cp = secret.codePointAt(i) ?? code;
      const step = cp > 0xffff ? 2 : 1;
      const encoded = encodeFormComponentValue(secret.slice(i, i + step));
      for (let j = 0; j + 2 < encoded.length; j += 3) {
        const byte =
          (hexNibble(encoded.charCodeAt(j + 1)) << 4) | hexNibble(encoded.charCodeAt(j + 2));
        out.push(PCT_TOKEN_BASE | byte);
      }
      i += step;
    }
  }
  return Int32Array.from(out);
}

function collectRawKmpSpans(haystack: string, needle: string, spans: TextSpan[]): void {
  const m = needle.length;
  const n = haystack.length;
  if (m === 0 || m > n) return;

  const firstIdx = haystack.indexOf(needle);
  if (firstIdx === -1) return;

  if (firstIdx + 1 > n - m || haystack.indexOf(needle, firstIdx + 1) === -1) {
    spans.push({ start: firstIdx, end: firstIdx + m });
    return;
  }

  const lps = new Int32Array(m);
  for (let i = 1, len = 0; i < m; ) {
    if (needle.charCodeAt(i) === needle.charCodeAt(len)) {
      len += 1;
      lps[i] = len;
      i += 1;
    } else if (len > 0) {
      len = lps[len - 1] ?? 0;
    } else {
      lps[i] = 0;
      i += 1;
    }
  }

  let lastSpan: TextSpan | undefined;
  for (let i = firstIdx, j = 0; i < n; ) {
    if (haystack.charCodeAt(i) === needle.charCodeAt(j)) {
      i += 1;
      j += 1;
      if (j === m) {
        const start = i - m;
        const end = i;
        if (lastSpan && start < lastSpan.end) {
          if (end > lastSpan.end) lastSpan.end = end;
        } else {
          lastSpan = { start, end };
          spans.push(lastSpan);
        }
        j = lps[j - 1] ?? 0;
      }
    } else if (j > 0) {
      j = lps[j - 1] ?? 0;
    } else {
      i += 1;
    }
  }
}

function collectTokenKmpSpans(
  stream: CanonicalTokenStream,
  needle: Int32Array,
  spans: TextSpan[]
): void {
  const m = needle.length;
  const n = stream.length;
  if (m === 0 || m > n) return;

  const firstToken = needle[0];
  if (firstToken === undefined) return;
  const firstPos = stream.tokens.indexOf(firstToken);
  if (firstPos === -1 || firstPos > n - m) return;

  const { tokens, starts, ends } = stream;
  if (m === 1) {
    for (let i = firstPos; i < n; i += 1) {
      if (tokens[i] === firstToken) {
        const start = starts[i];
        const end = ends[i];
        if (start !== undefined && end !== undefined) {
          spans.push({ start, end });
        }
      }
    }
    return;
  }

  const lps = new Int32Array(m);
  for (let i = 1, len = 0; i < m; ) {
    if (needle[i] === needle[len]) {
      len += 1;
      lps[i] = len;
      i += 1;
    } else if (len > 0) {
      len = lps[len - 1] ?? 0;
    } else {
      lps[i] = 0;
      i += 1;
    }
  }

  let lastSpan: TextSpan | undefined;
  for (let i = firstPos, j = 0; i < n; ) {
    if (tokens[i] === needle[j]) {
      i += 1;
      j += 1;
      if (j === m) {
        const start = starts[i - m];
        const end = ends[i - 1];
        if (start !== undefined && end !== undefined) {
          if (lastSpan && start < lastSpan.end) {
            if (end > lastSpan.end) lastSpan.end = end;
          } else {
            lastSpan = { start, end };
            spans.push(lastSpan);
          }
        }
        j = lps[j - 1] ?? 0;
      }
    } else if (j > 0) {
      j = lps[j - 1] ?? 0;
    } else {
      i += 1;
    }
  }
}

/** The text with every secret value (raw, percent-encoded, and form-encoded) replaced in one pass. */
export function maskSecretValuesInText(input: string, secretValues: readonly string[]): string {
  if (input.length === 0 || secretValues.length === 0) return input;

  const uniqueSecrets = new Set<string>();
  for (const secret of secretValues) {
    if (secret.length > 0) uniqueSecrets.add(secret);
  }
  if (uniqueSecrets.size === 0) return input;

  const spans: TextSpan[] = [];
  const hasPercent = input.includes('%');
  const hasPlus = input.includes('+');
  const hasEncodedMarkers = hasPercent || hasPlus;
  let formStream: CanonicalTokenStream | undefined;
  let urlStream: CanonicalTokenStream | undefined;

  for (const secret of uniqueSecrets) {
    collectRawKmpSpans(input, secret, spans);

    if (!hasEncodedMarkers || !needsCanonicalSearch(secret)) continue;

    formStream ??= tokenizeCanonicalInput(input, true);
    const {
      tokens: canonTokens,
      hasAsciiPctToken,
      hasDecodedChar,
      hasNonAsciiOrControl,
    } = tokenizeCanonicalSecret(secret);
    collectTokenKmpSpans(formStream, canonTokens, spans);

    if (hasAsciiPctToken && (hasDecodedChar || hasNonAsciiOrControl)) {
      const urlQueryTokens = tokenizeUrlQuerySecret(secret);
      collectTokenKmpSpans(formStream, urlQueryTokens, spans);
      if (hasPercent && hasPlus && secret.includes('+')) {
        urlStream ??= tokenizeCanonicalInput(input, false);
        collectTokenKmpSpans(urlStream, urlQueryTokens, spans);
      }
    }
  }
  if (spans.length === 0) return input;

  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const first = spans[0];
  if (!first) return input;

  const out: string[] = [];
  let cursor = 0;
  let mergedStart = first.start;
  let mergedEnd = first.end;
  for (let i = 1; i < spans.length; i += 1) {
    const span = spans[i];
    if (!span) continue;
    if (span.start < mergedEnd) {
      if (span.end > mergedEnd) mergedEnd = span.end;
    } else {
      if (mergedStart > cursor) out.push(input.slice(cursor, mergedStart));
      out.push(REDACTED_SENTINEL);
      cursor = mergedEnd;
      mergedStart = span.start;
      mergedEnd = span.end;
    }
  }
  if (mergedStart > cursor) out.push(input.slice(cursor, mergedStart));
  out.push(REDACTED_SENTINEL);
  if (mergedEnd < input.length) out.push(input.slice(mergedEnd));
  return out.join('');
}

/** The keys of the environment's secret variables. */
export function collectSecretKeys(env: HttpEnvironmentV1 | null): Set<string> {
  const keys = new Set<string>();
  if (!env) return keys;
  for (const variable of buildFinalVariableMap(env).values()) {
    if (variable.secret) keys.add(variable.key);
  }
  return keys;
}

/** A value shaped like a JSON Web Token is a credential whatever its name. */
export function looksSecretValue(value: string): boolean {
  return /^eyJ[\w-]+\.[\w-]+\.[\w-]*$/.test(value);
}

/**
 * A named environment: an ordered list of variable bindings plus
 * identity + timestamps. `version` is hard-pinned to `1`;
 * `parseHttpEnvironment` rejects any other value at the rehydrate
 * boundary. Invariant: `id` is a non-empty stable UUID that survives
 * edits (`updateEnvironment` re-pins it).
 */
export interface HttpEnvironmentV1 {
  /** Hard-coded `1`. `parseHttpEnvironment` rejects any other value. */
  version: 1;
  /** UUIDv4 from `crypto.randomUUID()`. */
  id: string;
  /** User-editable label shown in the selector + manager. */
  name: string;
  /** Ordered variable bindings. May contain rows with an empty value. */
  variables: HttpEnvVariableV1[];
  /** Tints the HTTP chrome while this environment is active; `none` turns off the prod default. */
  color?: HttpEnvironmentColor | 'none';
  /** ISO timestamp (millisecond precision). */
  createdAt: string;
  updatedAt: string;
}

/** Colours an environment can tint the HTTP chrome with, each mapped to a theme token. */
export const HTTP_ENVIRONMENT_COLORS = ['red', 'orange', 'green', 'blue', 'purple', 'gray'] as const;
export type HttpEnvironmentColor = (typeof HTTP_ENVIRONMENT_COLORS)[number];

/**
 * Source regex for a `{{ key }}` token. Inner whitespace around the key
 * is optional and ignored; the key charset is `[A-Za-z0-9_.-]+` (the
 * same safe-token shape used for header / env names elsewhere).
 *
 * IMPORTANT: this is the SOURCE pattern, declared WITHOUT the `g` flag,
 * so it carries no `lastIndex` state. Never `.exec()` / `.test()` this
 * object across calls — a stateful global regex shared between calls
 * silently skips matches. Use `variableTokenMatcher()` for a fresh
 * `g`-flagged clone per scan (or pass it straight to `String#matchAll`,
 * which requires the `g` flag).
 */
const VARIABLE_TOKEN = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/;

/**
 * Return a FRESH global-flagged clone of `VARIABLE_TOKEN`, safe to feed
 * to `String#matchAll` / a `replace` callback. A new object per call
 * means no `lastIndex` leaks between scans.
 */
export function variableTokenMatcher(): RegExp {
  return new RegExp(VARIABLE_TOKEN.source, 'g');
}

// ---------------------------------------------------------------------------
// Parser — defense in depth at the localStorage rehydrate boundary.
// Mirrors `parseHttpRequest`'s null-on-hard-failure discipline.
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Strict parser for a persisted environment. Returns `null` on a hard
 * top-level shape mismatch (wrong version, missing id/name/timestamps,
 * non-array `variables`). Invalid INDIVIDUAL variable rows are dropped
 * rather than failing the whole entry — better a partial environment
 * than a dropped one. Mirrors `parseHttpRequest`.
 */
export function parseHttpEnvironment(value: unknown): HttpEnvironmentV1 | null {
  if (!isRecord(value)) return null;
  if (value.version !== 1) return null;
  if (typeof value.id !== 'string' || value.id.length === 0) return null;
  if (typeof value.name !== 'string') return null;
  if (!Array.isArray(value.variables)) return null;
  if (typeof value.createdAt !== 'string') return null;
  if (typeof value.updatedAt !== 'string') return null;
  const color = value.color === 'none' ? 'none' : HTTP_ENVIRONMENT_COLORS.find((candidate) => candidate === value.color);
  return {
    version: 1,
    id: value.id,
    name: value.name,
    variables: parseEnvVariables(value.variables),
    ...(color ? { color } : {}),
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}


/**
 * Build a fresh blank environment with sensible defaults. Used by the
 * "Add environment" affordance in the manager.
 */
export function createBlankHttpEnvironment(options: {
  id: string;
  name?: string;
  now?: string;
}): HttpEnvironmentV1 {
  const now = options.now ?? new Date().toISOString();
  return {
    version: 1,
    id: options.id,
    name: options.name ?? '',
    variables: [],
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Build a fresh variable row with a minted opaque id.
 * Centralises the `crypto.randomUUID()` mint so the manager's add, the
 * duplicate-env clone, and the import path all stamp a unique row id
 * without each re-stating the `id` field.
 */
export function createEnvVariable(
  fields: Omit<HttpEnvVariableV1, 'id'>
): HttpEnvVariableV1 {
  return { id: crypto.randomUUID(), ...fields };
}

/**
 * The shape `exportEnvironmentJson` serialises. It is a
 * SHARE-time projection of an environment, deliberately divergent from the
 * persisted `HttpEnvironmentV1`:
 *
 *   - PRIVACY: every `secret: true` variable exports `value: ''` (key +
 *     secret flag preserved, value blanked). A shared file must NEVER carry
 *     a resolved secret — the recipient re-enters their own secret values.
 *   - the env `id` and every variable `id` are STRIPPED — they are
 *     instance-local (`importEnvironmentJson` / `parseEnvVariable` mint
 *     fresh ones), so leaking them would let two installs collide on a
 *     hand-shared id.
 *   - timestamps are dropped — the importer stamps its own.
 */
export interface HttpEnvironmentExportV1 {
  version: 1;
  name: string;
  variables: Array<{ key: string; value: string; secret: boolean }>;
}

/**
 * Project an environment onto its share-safe export shape (see
 * `HttpEnvironmentExportV1`). Pure + exported so the secret-blanking +
 * id-stripping invariant is unit-testable independent of the store's
 * `JSON.stringify` wrapper. A `secret: true` value is replaced with `''`;
 * non-secret values pass through verbatim.
 */
export function toExportableEnvironment(
  env: HttpEnvironmentV1
): HttpEnvironmentExportV1 {
  return {
    version: 1,
    name: env.name,
    variables: env.variables.map((variable) => ({
      key: variable.key,
      // Secret values NEVER leave this machine. Blank the value; keep the
      // key + secret flag so the recipient sees which rows to refill.
      value: variable.secret ? '' : variable.value,
      secret: variable.secret,
    })),
  };
}

/**
 * Parse an exported HTTP environment JSON blob (`toExportableEnvironment` shape)
 * into a validated `HttpEnvironmentV1`, stamping a fresh id and timestamps.
 * Shared by the renderer store importer and `lingua http run --env`.
 */
export function parseExportedHttpEnvironment(
  json: string,
  idFactory: () => string = () => crypto.randomUUID(),
  nowIso: string = new Date().toISOString()
): HttpEnvironmentV1 | null {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return null;
  }
  const candidate =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? {
          ...(raw as Record<string, unknown>),
          id: idFactory(),
          createdAt: nowIso,
          updatedAt: nowIso,
        }
      : raw;
  return parseHttpEnvironment(candidate);
}

// ---------------------------------------------------------------------------
// Variable scopes.
// ---------------------------------------------------------------------------

/** Where a variable's value comes from, lowest precedence first. */
const HTTP_VARIABLE_SCOPES = ['collection', 'environment', 'chain', 'request'] as const;
export type HttpVariableScope = (typeof HTTP_VARIABLE_SCOPES)[number];

/** Id of the collection's variable set, for the secret vault and the layered view. */
export const HTTP_COLLECTION_SCOPE_ID = 'collection';

export interface HttpVariableLayers {
  readonly collection: readonly HttpEnvVariableV1[];
  readonly environment: HttpEnvironmentV1 | null;
  /** Values chain tags read from other requests' responses. */
  readonly chain?: readonly HttpEnvVariableV1[];
  readonly request: readonly HttpEnvVariableV1[];
}

export interface HttpVariableSource {
  readonly scope: HttpVariableScope;
  readonly secret: boolean;
  /** Lower scopes that also define the key and lose to `scope`. */
  readonly overrides: readonly HttpVariableScope[];
}

/**
 * Every scope as one environment, its rows ordered by precedence so the
 * last-row-wins lookups below resolve request over environment over
 * collection. Returns the environment itself when no other scope has rows.
 */
export function layeredEnvironment(layers: HttpVariableLayers): HttpEnvironmentV1 | null {
  const { collection, environment, request } = layers;
  const chain = layers.chain ?? [];
  if (collection.length === 0 && chain.length === 0 && request.length === 0) return environment;
  const base = environment ?? createBlankHttpEnvironment({ id: HTTP_COLLECTION_SCOPE_ID, now: '' });
  return { ...base, variables: [...collection, ...base.variables, ...chain, ...request] };
}

/** The scope that supplies each key and the lower scopes it overrides. */
export function variableSources(layers: HttpVariableLayers): Map<string, HttpVariableSource> {
  const sources = new Map<string, HttpVariableSource>();
  const rows: Record<HttpVariableScope, readonly HttpEnvVariableV1[]> = {
    collection: layers.collection,
    environment: layers.environment?.variables ?? [],
    chain: layers.chain ?? [],
    request: layers.request,
  };
  for (const scope of HTTP_VARIABLE_SCOPES) {
    for (const [key, variable] of finalRows(rows[scope])) {
      const lower = sources.get(key);
      const overrides = lower && lower.scope !== scope ? [...lower.overrides, lower.scope] : [];
      sources.set(key, { scope, secret: variable.secret, overrides });
    }
  }
  return sources;
}

/** The environment's colour, or red for a production-looking name never given one. */
export function environmentColor(env: HttpEnvironmentV1 | null | undefined): HttpEnvironmentColor | undefined {
  if (!env || env.color === 'none') return undefined;
  return env.color ?? (/\bprod(uction)?\b/i.test(env.name) ? 'red' : undefined);
}

// ---------------------------------------------------------------------------
// Interpolation core.
// ---------------------------------------------------------------------------

/**
 * Single-pass token substitution. Each `{{key}}` token whose key is
 * present in `lookup` is replaced by the looked-up value; an unknown
 * token is left VERBATIM so `findUnresolvedVariables` can later flag it.
 *
 * SINGLE PASS is a hard requirement: a looked-up value that itself
 * contains `{{other}}` is NOT re-scanned. We use one `replace` over a
 * fresh global matcher (no recursion) so substitution can never loop or
 * expand a value's own braces. This also keeps a secret value that
 * happens to contain brace-like text from being treated as a token.
 */
export function interpolateString(
  input: string,
  lookup: Map<string, string>,
  transformResolved?: (value: string) => string
): string {
  if (input.length === 0) return input;
  return input.replace(variableTokenMatcher(), (match, key: string) => {
    const resolved = lookup.get(key);
    // `undefined` → unknown token → leave the original `{{ ... }}` text.
    if (resolved === undefined) return match;
    return transformResolved ? transformResolved(resolved) : resolved;
  });
}

function isJsonTemplateBody(content: string): boolean {
  const trimmed = content.trim();
  const isObject =
    trimmed.startsWith('{') && !trimmed.startsWith('{{') && trimmed.endsWith('}');
  const isArray = trimmed.startsWith('[') && trimmed.endsWith(']');
  if (!isObject && !isArray) return false;

  const tokenMatcher = /\{\{\s*\$?[A-Za-z0-9_.-]+\s*\}\}/y;
  let normalized = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed.charAt(i);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      normalized += ch;
      continue;
    }
    if (ch === '"') {
      inString = true;
      normalized += ch;
      continue;
    }
    if (ch === '{' && trimmed.charAt(i + 1) === '{') {
      tokenMatcher.lastIndex = i;
      const match = tokenMatcher.exec(trimmed);
      if (match) {
        normalized += '0';
        i += match[0].length - 1;
        continue;
      }
    }
    normalized += ch;
  }

  try {
    const parsed: unknown = JSON.parse(normalized);
    return parsed !== null && typeof parsed === 'object';
  } catch {
    return false;
  }
}

function interpolateFormBody(
  content: string,
  lookup: Map<string, string>
): string {
  if (content.length === 0) return content;
  if (isJsonTemplateBody(content)) {
    return interpolateString(content, lookup);
  }
  return content
    .split('&')
    .map((piece) => {
      if (
        !isJsonTemplateBody(piece) &&
        piece.replace(variableTokenMatcher(), '').includes('=')
      ) {
        return interpolateString(piece, lookup, encodeFormComponentValue);
      }
      return interpolateString(piece, lookup);
    })
    .join('&');
}

/**
 * Collapse duplicate variable rows to the final effective binding per key.
 * This is the canonical last-edit-wins view shared by outbound resolution,
 * masking, and response scrubbing.
 */
function buildFinalVariableMap(
  env: HttpEnvironmentV1 | null
): Map<string, HttpEnvVariableV1> {
  return finalRows(env?.variables ?? []);
}

function finalRows(rows: readonly HttpEnvVariableV1[]): Map<string, HttpEnvVariableV1> {
  const variables = new Map<string, HttpEnvVariableV1>();
  for (const variable of rows) {
    variables.set(variable.key, variable);
  }
  return variables;
}

function buildLookupFromFinalVariables(
  variables: Map<string, HttpEnvVariableV1>,
  includeSecret: boolean
): Map<string, string> {
  const lookup = new Map<string, string>();
  for (const [key, variable] of variables) {
    if (!includeSecret && variable.secret) continue;
    lookup.set(key, variable.value);
  }
  return lookup;
}

/**
 * Build a `key → value` lookup over EVERY variable in the environment
 * (secret + non-secret). A later row with the same key wins (matches
 * the manager's last-edit-wins ordering). Returns an empty Map for a
 * null env.
 */
function buildFullLookup(env: HttpEnvironmentV1 | null): Map<string, string> {
  return buildLookupFromFinalVariables(buildFinalVariableMap(env), true);
}

/**
 * Build a lookup over ONLY final non-secret variables. Secret keys are
 * intentionally absent so `interpolateString` leaves their `{{key}}`
 * tokens verbatim — the masking primitive for capsule / cURL / preview.
 * Duplicate rows follow the same last-edit-wins rule as the outbound
 * lookup; if the final row for a key is secret, no older non-secret row
 * may resolve that token on a displayed / persisted surface.
 */
function buildNonSecretLookup(
  env: HttpEnvironmentV1 | null
): Map<string, string> {
  const lookup = buildLookupFromFinalVariables(buildFinalVariableMap(env), false);
  // A row nobody marked secret can still be one; it stays a placeholder in anything saved or copied.
  for (const [key, value] of lookup) {
    if (looksSecret(key) || looksSecretValue(value)) lookup.delete(key);
  }
  return lookup;
}

/**
 * Interpolate every value-bearing field of an auth block
 * (`token` / `username` / `password` / `apiKeyHeader` / `apiKeyValue`)
 * through `lookup`, preserving `kind` and any other fields. Returns the
 * SAME reference for absent / `kind: 'none'` auth (nothing to resolve), so
 * the common no-auth path allocates nothing.
 *
 * Because this runs inside the shared `mapRequestStrings`, auth is a
 * first-class env surface exactly like url / headers / body:
 *
 *   - via `interpolateRequest` (full lookup) a secret `{{API_TOKEN}}` in
 *     the Bearer field resolves to the real token on the OUTBOUND request
 *     (it must, to authenticate);
 *   - via `maskSecretsForCapsule` (non-secret lookup) that same secret
 *     token is left as the literal `{{API_TOKEN}}` placeholder, so the
 *     capsule's auth field — and the `Authorization` header
 *     `composeRequestHeaders` derives from it — never carries the resolved
 *     secret. (Defense in depth: the capsule serializer ALSO redacts the
 *     baseline-sensitive `Authorization` value to `<redacted>`.)
 */
function interpolateAuth(
  auth: HttpRequestAuth | undefined,
  lookup: Map<string, string>
): HttpRequestAuth | undefined {
  if (!auth || auth.kind === 'none') return auth;
  const next: HttpRequestAuth = { ...auth };
  if (auth.token !== undefined) next.token = interpolateString(auth.token, lookup);
  if (auth.username !== undefined) {
    next.username = interpolateString(auth.username, lookup);
  }
  if (auth.password !== undefined) {
    next.password = interpolateString(auth.password, lookup);
  }
  if (auth.apiKeyHeader !== undefined) {
    next.apiKeyHeader = interpolateString(auth.apiKeyHeader, lookup);
  }
  if (auth.apiKeyValue !== undefined) {
    next.apiKeyValue = interpolateString(auth.apiKeyValue, lookup);
  }
  return next;
}

/**
 * Apply a lookup across the interpolatable surfaces of a request (url,
 * every header value, body.content, AND the auth block)
 * and return a NEW request. The `version`/`id` pins are preserved. Shared
 * by the outbound + masked paths — the only difference between them is
 * which lookup they pass.
 */
function mapRequestStrings(
  request: HttpRequestV1,
  lookup: Map<string, string>
): HttpRequestV1 {
  const next: HttpRequestV1 = {
    ...request,
    version: 1,
    id: request.id,
    url: interpolateString(request.url, lookup),
    headers: request.headers.map((header) => ({
      ...header,
      value: interpolateString(header.value, lookup),
    })),
  };
  if (request.body && request.body.kind !== 'none' && request.body.content) {
    next.body = {
      ...request.body,
      content:
        request.body.kind === 'form'
          ? interpolateFormBody(request.body.content, lookup)
          : interpolateString(request.body.content, lookup),
    };
  }
  // Auth is a first-class env surface: a secret `{{token}}` in the Bearer
  // field resolves on the outbound request (full lookup) but stays
  // `{{token}}` under the non-secret lookup `maskSecretsForCapsule` uses.
  const auth = interpolateAuth(request.auth, lookup);
  if (auth !== undefined) {
    next.auth = auth;
  }
  return next;
}

/**
 * The OUTBOUND request: resolve ALL variables (secret + non-secret) in
 * the url, header values, and body content, returning a NEW request.
 * When `env` is null the request is returned structurally cloned
 * (unchanged content). This is the one and only surface that carries a
 * resolved secret value — it feeds straight into `executeHttpRequest`
 * and must NOT be persisted, recorded, or copied.
 */
export function interpolateRequest(
  request: HttpRequestV1,
  env: HttpEnvironmentV1 | null
): HttpRequestV1 {
  return mapRequestStrings(request, buildFullLookup(env));
}

/** Text split around its `{{tokens}}`, in order; `key` is set on token pieces. */
export function splitVariableTokens(text: string): Array<{ text: string; key?: string }> {
  const pieces: Array<{ text: string; key?: string }> = [];
  let last = 0;
  for (const match of text.matchAll(variableTokenMatcher())) {
    const index = match.index ?? 0;
    if (index > last) pieces.push({ text: text.slice(last, index) });
    pieces.push({ text: match[0], key: match[1] ?? '' });
    last = index + match[0].length;
  }
  if (last < text.length) pieces.push({ text: text.slice(last) });
  return pieces;
}

export type HttpUrlState =
  | { ok: true }
  | { ok: false; reason: 'empty' | 'invalid' }
  | { ok: false; reason: 'unresolved'; key: string };

/**
 * Whether a URL can be sent: it must parse, with the scheme its transport
 * speaks, once the environment fills its variables. Only the verdict leaves
 * here, never the resolved text, which can carry a secret.
 */
export function httpUrlState(
  url: string,
  transport: 'http' | 'sse' | 'websocket',
  env: HttpEnvironmentV1 | null,
  /** Keys whose value only exists once Send has run something first; the URL is judged then. */
  deferred: ReadonlySet<string> = new Set()
): HttpUrlState {
  const trimmed = url.trim();
  if (trimmed.length === 0) return { ok: false, reason: 'empty' };
  // Missing keys come from the typed URL: a value may itself hold `{{…}}`, which single-pass interpolation sends as is.
  const lookup = buildFullLookup(env);
  let waits = false;
  for (const match of trimmed.matchAll(variableTokenMatcher())) {
    const key = match[1];
    if (key === undefined || lookup.has(key)) continue;
    if (!deferred.has(key)) return { ok: false, reason: 'unresolved', key };
    waits = true;
  }
  if (waits) return { ok: true };
  const resolved = interpolateString(trimmed, lookup);
  let protocol: string;
  try {
    protocol = new URL(resolved).protocol;
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  const schemes = transport === 'websocket' ? ['ws:', 'wss:'] : ['http:', 'https:'];
  return schemes.includes(protocol) ? { ok: true } : { ok: false, reason: 'invalid' };
}

/**
 * Mask for any persisted / shared / displayed surface (capsule source,
 * cURL clipboard, editor preview): resolve NON-secret variables for
 * replay fidelity, but leave SECRET tokens as their literal `{{key}}`
 * placeholder so the resolved secret never lands on disk / clipboard /
 * screen. Unknown tokens are also left verbatim. `env` null → request
 * returned unchanged (structurally cloned).
 */
export function maskSecretsForCapsule(
  request: HttpRequestV1,
  env: HttpEnvironmentV1 | null
): HttpRequestV1 {
  const masked = mapRequestStrings(request, buildNonSecretLookup(env));
  // Request-scoped secret values ride on the request itself, so blank them too.
  if (masked.variables?.some((variable) => variable.secret && variable.value)) {
    masked.variables = masked.variables.map((variable) => (variable.secret ? { ...variable, value: '' } : variable));
  }
  return masked;
}

/**
 * The value-bearing strings of an auth block that may
 * carry `{{tokens}}`, in field order. Empty for absent / `kind: 'none'`
 * auth. Used by BOTH variable scanners so the Auth sub-tab participates in
 * the resolved / unresolved bucketing exactly like url / headers / body.
 */
function authScanFields(auth: HttpRequestAuth | undefined): string[] {
  if (!auth || auth.kind === 'none') return [];
  const fields: string[] = [];
  if (auth.token !== undefined) fields.push(auth.token);
  if (auth.username !== undefined) fields.push(auth.username);
  if (auth.password !== undefined) fields.push(auth.password);
  if (auth.apiKeyHeader !== undefined) fields.push(auth.apiKeyHeader);
  if (auth.apiKeyValue !== undefined) fields.push(auth.apiKeyValue);
  return fields;
}

/**
 * Every distinct `{{token}}` key in the request's url, ENABLED header values,
 * body.content and auth fields, first-seen order.
 */
export function referencedVariables(request: HttpRequestV1): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const scan = (input: string): void => {
    for (const match of input.matchAll(variableTokenMatcher())) {
      const key = match[1];
      if (key === undefined || seen.has(key)) continue;
      seen.add(key);
      out.push(key);
    }
  };
  scan(request.url);
  for (const header of request.headers) {
    if (!header.enabled) continue;
    scan(header.value);
  }
  if (request.body && request.body.kind !== 'none' && request.body.content) {
    scan(request.body.content);
  }
  for (const field of authScanFields(request.auth)) scan(field);
  return out;
}

/**
 * Collect every distinct `{{token}}` key that appears in the request's
 * url, ENABLED header values, body.content, or auth fields
 * but is NOT defined in the environment (when `env` is null, ALL
 * referenced tokens count as unresolved). First-seen order, deduped.
 * Drives the pre-send block + the "unresolved" chips in the editor
 * preview.
 *
 * Note: a variable defined with an EMPTY value is treated as resolved
 * here — the user has bound the key, the binding is just blank. (Empty
 * values are a deliberate "send nothing" affordance, not an error.)
 */
export function findUnresolvedVariables(
  request: HttpRequestV1,
  env: HttpEnvironmentV1 | null
): string[] {
  const known = new Set(env?.variables.map((variable) => variable.key) ?? []);
  return referencedVariables(request).filter((key) => !known.has(key));
}

/**
 * Collect every distinct `{{token}}` key referenced in the request's
 * url, ENABLED header values, body.content, or auth fields
 * 3b) that IS defined in the environment. First-seen order, deduped. Used
 * to bucket the resolved-variable count for telemetry and to
 * drive the resolution-preview chips.
 */
export function findResolvedVariables(
  request: HttpRequestV1,
  env: HttpEnvironmentV1 | null
): string[] {
  if (!env) return [];
  const known = new Set(env.variables.map((variable) => variable.key));
  return referencedVariables(request).filter((key) => known.has(key));
}

/**
 * The resolved `value`s of every SECRET variable with a non-empty
 * value. These are the literal strings to scrub from a response (a
 * server can echo a secret back into the body / a header / the final
 * URL). Empty-valued secrets are skipped — scrubbing the empty string
 * would replace everything.
 */
export function collectSecretResolvedValues(
  env: HttpEnvironmentV1 | null
): string[] {
  if (!env) return [];
  const seenValues = new Set<string>();
  const out: string[] = [];
  for (const variable of buildFinalVariableMap(env).values()) {
    if (!variable.secret) continue;
    if (variable.value.length === 0) continue;
    if (seenValues.has(variable.value)) continue;
    seenValues.add(variable.value);
    out.push(variable.value);
  }
  return out;
}

/** The sentinel a scrubbed secret value is replaced with. */
const REDACTED_SENTINEL = '<redacted>';

/**
 * Scrub every occurrence of each secret value out of a response,
 * returning a NEW response. Covers EVERY server- or request-derived
 * free-text string field a secret could ride on:
 *
 *   - `body` — a server echoing the value back (httpbin-style).
 *   - `url` — the ORIGINAL request URL, which is the resolved outbound
 *     URL, so a secret in a query param (`?token=…`) lands here verbatim.
 *   - `finalUrl` — same, after redirects.
 *   - `statusText` + `errorMessage` — server-/runtime-controlled text
 *     that can reflect the URL (a network error message often embeds it).
 *   - every `headers[].value`.
 *
 * A NO-OP (returns the SAME reference) when `secretValues` is empty, so
 * the common no-secret path allocates nothing.
 *
 * This is the last line of defense behind `recordResponse`: the recorded
 * response is persisted to localStorage + drives the preview/history, and
 * its body feeds the capsule's `result.stdout`. `url` was the leak the
 * live smoke caught — the unit test mocked a clean `url`, so scrub EVERY
 * URL-bearing field, not just `finalUrl`.
 */
export function maskSecretValuesInResponse(
  response: HttpResponseV1,
  secretValues: readonly string[]
): HttpResponseV1 {
  if (secretValues.length === 0) return response;
  const scrub = (input: string): string => maskSecretValuesInText(input, secretValues);
  return {
    ...response,
    body: scrub(response.body),
    url: scrub(response.url),
    finalUrl: scrub(response.finalUrl),
    statusText: scrub(response.statusText),
    headers: response.headers.map((header) => ({
      ...header,
      value: scrub(header.value),
    })),
    ...(response.errorMessage !== undefined
      ? { errorMessage: scrub(response.errorMessage) }
      : {}),
  };
}
