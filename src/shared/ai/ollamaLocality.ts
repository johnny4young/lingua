/**
 * Pure Ollama model-locality classification.
 *
 * Ollama serves hosted cloud models on `localhost:11434` alongside on-device
 * weights. Callers use these helpers to identify `:cloud` / `*-cloud` tags and
 * `remote_host` / `remote_model` aliases from `GET /api/tags` without DOM or
 * Node dependencies.
 */

export const OLLAMA_DEFAULT_PORT = '11434';

export interface OllamaTagModel {
  readonly id: string;
  readonly name?: string;
  readonly model?: string;
  readonly isRemote: boolean;
  readonly remoteHost?: string;
  readonly remoteModel?: string;
}

export type OllamaTagLocality = 'local' | 'remote' | 'unlisted';

function stripLocalSuffix(segment: string): string {
  let result = segment;
  while (result.endsWith(':local')) {
    result = result.slice(0, -':local'.length);
  }
  return result;
}

/** True when the model's tag is `cloud` or ends with `-cloud` (ignoring registry ports, `@digest`, and `:local`). */
export function isOllamaCloudModelName(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  if (!normalized) return false;
  const lastSlash = normalized.lastIndexOf('/');
  const segment = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
  const withoutDigest = stripLocalSuffix(segment.split('@')[0] ?? '');
  const colonIndex = withoutDigest.lastIndexOf(':');
  if (colonIndex < 0) return false;
  const tag = withoutDigest.slice(colonIndex + 1);
  return tag === 'cloud' || tag.endsWith('-cloud');
}

/**
 * Normalize an Ollama model reference for matching against `/api/tags` entries:
 * strips scheme, default registry and `library/` prefixes, `@digest`, trailing
 * `:local` suffixes, and fills `:latest` when no tag remains.
 */
export function canonicalOllamaModelName(name: string): string {
  let normalized = name.trim().toLowerCase();
  if (normalized.startsWith('https://')) normalized = normalized.slice('https://'.length);
  else if (normalized.startsWith('http://')) normalized = normalized.slice('http://'.length);

  if (normalized.startsWith('registry.ollama.ai/')) {
    normalized = normalized.slice('registry.ollama.ai/'.length);
  }
  if (normalized.startsWith('ollama.com/')) {
    normalized = normalized.slice('ollama.com/'.length);
  }
  if (normalized.startsWith('library/')) {
    normalized = normalized.slice('library/'.length);
  }

  const segments = normalized.split('/');
  const last = stripLocalSuffix((segments.pop() ?? '').split('@')[0] ?? '');
  segments.push(last);
  const rejoined = segments.join('/');
  return last.includes(':') ? rejoined : `${rejoined}:latest`;
}

function nonEmptyTrimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Fail closed on unexpected non-string remote metadata (objects, arrays, numbers, `true`). */
function hasRemoteIndicator(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  return true;
}

/** Parse Ollama's `GET /api/tags` payload; returns `null` if the shape is not Ollama's. */
export function parseOllamaTags(payload: unknown): OllamaTagModel[] | null {
  if (payload === null || typeof payload !== 'object') return null;
  const models = (payload as { models?: unknown }).models;
  if (!Array.isArray(models)) return null;

  const parsed: OllamaTagModel[] = [];
  for (const raw of models) {
    if (raw === null || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    const name = nonEmptyTrimmed(entry.name);
    const model = nonEmptyTrimmed(entry.model);
    const id = name ?? model;
    if (!id) continue;
    const remoteHost = nonEmptyTrimmed(entry.remote_host);
    const remoteModel = nonEmptyTrimmed(entry.remote_model);
    const isRemote =
      hasRemoteIndicator(entry.remote_host) ||
      hasRemoteIndicator(entry.remote_model) ||
      Boolean((name && isOllamaCloudModelName(name)) || (model && isOllamaCloudModelName(model)));
    parsed.push({
      id,
      ...(name ? { name } : {}),
      ...(model ? { model } : {}),
      isRemote,
      ...(remoteHost ? { remoteHost } : {}),
      ...(remoteModel ? { remoteModel } : {}),
    });
  }
  return parsed;
}

/** Classify `model` against a parsed `/api/tags` payload (`null` if payload is not Ollama tags). */
export function classifyModelInOllamaTags(
  model: string,
  payload: unknown
): OllamaTagLocality | null {
  const entries = parseOllamaTags(payload);
  if (entries === null) return null;
  const target = canonicalOllamaModelName(model);
  let matchedLocal = false;
  for (const entry of entries) {
    const matches =
      (entry.name !== undefined && canonicalOllamaModelName(entry.name) === target) ||
      (entry.model !== undefined && canonicalOllamaModelName(entry.model) === target);
    if (!matches) continue;
    if (entry.isRemote) return 'remote';
    matchedLocal = true;
  }
  return matchedLocal ? 'local' : 'unlisted';
}

/** Derive `<origin>/api/tags` from an http(s) endpoint, stripping userinfo, query, and hash. */
export function ollamaTagsUrlFor(endpoint: string): string | null {
  try {
    const url = new URL(endpoint.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return `${url.origin}/api/tags`;
  } catch {
    return null;
  }
}

/** True when the endpoint explicitly targets Ollama's default port (`11434`). */
export function isOllamaDefaultPort(endpoint: string): boolean {
  try {
    return new URL(endpoint.trim()).port === OLLAMA_DEFAULT_PORT;
  } catch {
    return false;
  }
}
