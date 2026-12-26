/**
 * AI provider client (OpenAI-compatible chat).
 *
 * Sends a chat request (built by `shared/ai/explainError.ts`) to the user's
 * BYO endpoint and returns a typed result. Per `docs/LOCAL_AI_ADR.md`:
 *   - BYO-API-key, provider-agnostic OpenAI-compatible `/chat/completions`.
 *   - Web uses `fetch` and is CORS-bound (documented). Desktop reaches a local
 *     server directly and sends remote endpoints through main's SSRF-guarded proxy.
 *   - Only ever called from an explicit user action (the caller enforces the
 *     consent-preview gate); this module performs the transport only.
 *
 * Never throws — always settles to a typed `AiChatResult`. The API key is
 * never echoed into any error message.
 */

import { isLocalAiEndpoint, isLoopbackAiEndpoint } from '../utils/loopbackHost';
import type { ChatMessage } from '../../shared/ai/explainError';
import {
  classifyModelInOllamaTags,
  isOllamaCloudModelName,
  isOllamaDefaultPort,
  ollamaTagsUrlFor,
} from '../../shared/ai/ollamaLocality';
import { utf8ByteLength } from '../../shared/utf8';
import { readAiResponseBody, AiResponseError, AI_RESPONSE_LIMITS } from './aiResponseBody';
import { createProxyAiFetch } from './aiProxyFetch';
import { recordTrustEventBestEffort } from '../stores/trustEventStore';

/** Default request timeout. */
const DEFAULT_AI_TIMEOUT_MS = 60_000;
/** Hard cap so a caller override can't disable the deadline. */
const MAX_AI_TIMEOUT_MS = 5 * 60_000;
/** Cap for the pre-send `/api/tags` locality verification on loopback servers. */
const TAGS_CHECK_TIMEOUT_MS = 10_000;

export interface AiProviderConfig {
  /** Full chat-completions URL, e.g. https://api.openai.com/v1/chat/completions. */
  readonly endpoint: string;
  /** BYO API key. Stored locally only; never logged or echoed. */
  readonly apiKey: string;
  /** Optional default model id. */
  readonly model?: string;
}

type AiErrorKind =
  'config' | 'network' | 'timeout' | 'auth' | 'http' | 'parse' | 'limit' | 'cancelled';

export type AiChatResult =
  | { readonly ok: true; readonly content: string; readonly model?: string }
  | {
      readonly ok: false;
      readonly kind: AiErrorKind;
      readonly message: string;
      readonly status?: number;
      /** Host of a server on this machine that never answered. */
      readonly localHost?: string;
      /** Ollama cloud model refused on a loopback endpoint. */
      readonly cloudModel?: string;
      /** Model on a loopback server whose locality could not be verified. */
      readonly unverifiedLocalModel?: string;
    };

export interface AiChatRequest {
  readonly messages: readonly ChatMessage[];
  readonly model?: string;
}

export interface RunChatCompletionOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Absolute wall-clock budget, independently of streaming activity. */
  readonly absoluteTimeoutMs?: number;
  /**
   * Streaming: when provided the request asks for SSE (`stream: true`) and
   * this callback receives the ACCUMULATED text after every delta, so a UI
   * can render progressively. The resolved result still carries the full
   * content. Servers that ignore `stream` fall back to the single-JSON
   * parse transparently. With streaming, the timeout is a STALL deadline —
   * it re-arms on every chunk — subject to a separate five-minute absolute ceiling. Updates are coalesced
   * to at most one per 50 ms, plus the first and final accepted text.
   */
  readonly onChunk?: (textSoFar: string) => void;
  /** Test seam: override global `fetch`. */
  readonly fetchImpl?: typeof fetch;
}

type NormalizedAiProviderConfig =
  | {
      readonly ok: true;
      readonly endpoint: string;
      readonly apiKey: string;
      readonly model?: string;
    }
  | {
      readonly ok: false;
      readonly message: string;
    };

/** Validate and normalize the endpoint/key/model before a network request. */
function normalizeConfig(config: AiProviderConfig): NormalizedAiProviderConfig {
  const endpoint = config.endpoint.trim();
  const apiKey = config.apiKey.trim();
  const model = config.model?.trim();

  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return { ok: false, message: 'AI endpoint is not a valid URL.' };
  }
  // A server on this machine takes no key; a remote provider always needs one.
  const local = isLocalAiEndpoint(endpoint);
  if (apiKey.length === 0 && !local) return { ok: false, message: 'No API key configured.' };
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { ok: false, message: 'AI endpoint must be an http(s) URL.' };
  }
  if (url.protocol === 'http:' && !local) {
    return {
      ok: false,
      message:
        'Plain HTTP AI endpoints are limited to localhost/loopback. Use HTTPS for remote providers.',
    };
  }
  return model ? { ok: true, endpoint, apiKey, model } : { ok: true, endpoint, apiKey };
}

function extractContent(payload: unknown): string | null {
  if (payload === null || typeof payload !== 'object') return null;
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0] as { message?: { content?: unknown } };
  const content = first?.message?.content;
  return typeof content === 'string' ? content : null;
}

/**
 * POST an OpenAI-compatible chat completion. Always resolves to a typed
 * result; never throws. The key travels only in the `Authorization` header
 * and is never included in any returned message.
 */
export async function runChatCompletion(
  request: AiChatRequest,
  config: AiProviderConfig,
  options: RunChatCompletionOptions = {}
): Promise<AiChatResult> {
  const normalizedConfig = normalizeConfig(config);
  if (!normalizedConfig.ok) {
    return { ok: false, kind: 'config', message: normalizedConfig.message };
  }

  const model = request.model?.trim() || normalizedConfig.model;
  if (!model) {
    return { ok: false, kind: 'config', message: 'No model configured.' };
  }

  const local = isLocalAiEndpoint(normalizedConfig.endpoint);
  const loopback = isLoopbackAiEndpoint(normalizedConfig.endpoint);
  if (loopback && isOllamaCloudModelName(model)) {
    return refusedCloudModel(model);
  }

  const fetchImpl = options.fetchImpl ?? defaultFetch(normalizedConfig.endpoint);
  const controller = new AbortController();
  const timeoutMs = boundedTimeout(options.timeoutMs, DEFAULT_AI_TIMEOUT_MS);
  const absoluteTimeoutMs = boundedTimeout(options.absoluteTimeoutMs, MAX_AI_TIMEOUT_MS);
  let timer = setTimeout(() => controller.abort('timeout'), timeoutMs);
  const absoluteTimer = setTimeout(() => controller.abort('timeout'), absoluteTimeoutMs);
  const rearmTimer = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort('timeout'), timeoutMs);
  };
  const onAbort = (): void => controller.abort(options.signal?.reason ?? 'cancelled');
  if (options.signal) {
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener('abort', onAbort, { once: true });
  }

  let answered = false;
  try {
    if (controller.signal.aborted) throw new AiResponseError('cancelled');
    if (loopback) {
      const refusal = await verifyLoopbackModelLocality(
        normalizedConfig.endpoint,
        model,
        normalizedConfig.apiKey,
        fetchImpl,
        controller.signal
      );
      if (refusal) return refusal;
    }
    recordTrustEventBestEffort({
      feature: 'ai',
      action: 'sent',
      sensitivity: local ? 'low' : 'high',
      summary: local ? 'Sent to a model on this machine' : `Sent to ${new URL(normalizedConfig.endpoint).host}`,
    });
    const response = await fetchImpl(normalizedConfig.endpoint, {
      method: 'POST',
      ...(loopback ? { redirect: 'error' as const } : {}),
      headers: {
        'Content-Type': 'application/json',
        ...(options.onChunk ? { Accept: 'text/event-stream' } : {}),
        ...(normalizedConfig.apiKey ? { Authorization: `Bearer ${normalizedConfig.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model,
        messages: request.messages,
        stream: options.onChunk !== undefined,
      }),
      signal: controller.signal,
    });
    answered = true;

    if (!response.ok) {
      const kind: AiErrorKind =
        response.status === 401 || response.status === 403 ? 'auth' : 'http';
      // Surface a short server message when available, but never the key.
      let detail = '';
      try {
        detail = await readAiResponseBody(response, controller.signal, keepDeadline);
      } catch (error) {
        if (controller.signal.aborted) throw error;
        // Oversized/unreadable errors keep the HTTP status, not a partial body.
      }
      // Defense in depth: a misconfigured proxy/server can echo the request
      // `Authorization` header back in its error body, which would reintroduce
      // the key into the UI string. Scrub any literal occurrence of the key
      // before it is appended so the "key never leaks" guarantee holds even on
      // the endpoint-error path. split/join avoids regex-escaping the key.
      if (detail) {
        detail = redactKey(summarizeErrorPage(detail, response.headers.get('content-type') ?? ''), normalizedConfig.apiKey).slice(0, 500);
      }
      return {
        ok: false,
        kind,
        status: response.status,
        message:
          kind === 'auth'
            ? 'The AI endpoint rejected the API key.'
            : `AI endpoint returned ${response.status}${detail ? `: ${detail}` : ''}`,
      };
    }

    // SSE path: only when the caller asked to stream AND the server honored
    // it. A server that ignores `stream: true` answers plain JSON and falls
    // through to the single-parse below.
    const contentType = response.headers.get('content-type') ?? '';
    if (options.onChunk && contentType.includes('text/event-stream') && response.body) {
      const text = await readAiResponseBody(
        response,
        controller.signal,
        rearmTimer,
        options.onChunk
      );
      if (text.length === 0) {
        return {
          ok: false,
          kind: 'parse',
          message: 'AI response did not contain a completion.',
        };
      }
      return { ok: true, content: text, model };
    }

    let payload: unknown;
    try {
      payload = JSON.parse(await readAiResponseBody(response, controller.signal, keepDeadline));
    } catch (error) {
      if (error instanceof AiResponseError || controller.signal.aborted) throw error;
      return { ok: false, kind: 'parse', message: 'AI response was not valid JSON.' };
    }
    const content = extractContent(payload);
    if (content === null) {
      return {
        ok: false,
        kind: 'parse',
        message: 'AI response did not contain a completion.',
      };
    }
    if (utf8ByteLength(content) > AI_RESPONSE_LIMITS.contentBytes)
      throw new AiResponseError('limit');
    return { ok: true, content, model };
  } catch (err) {
    if (controller.signal.aborted && controller.signal.reason === 'timeout') {
      return { ok: false, kind: 'timeout', message: 'The AI request timed out.' };
    }
    if (controller.signal.aborted)
      return { ok: false, kind: 'cancelled', message: 'The AI request was cancelled.' };
    if (err instanceof AiResponseError) return { ok: false, kind: err.kind, message: err.message };
    const message = redactKey(err instanceof Error ? err.message : String(err ?? 'network error'), normalizedConfig.apiKey);
    // CORS refusals and a stopped server look the same to fetch; a dropped stream is neither.
    return local && !answered
      ? { ok: false, kind: 'network', message, localHost: new URL(normalizedConfig.endpoint).host }
      : { ok: false, kind: 'network', message };
  } finally {
    clearTimeout(timer);
    clearTimeout(absoluteTimer);
    controller.abort('finished');
    if (options.signal) options.signal.removeEventListener('abort', onAbort);
  }
}

/** Every literal occurrence of the key masked; a local server's empty key masks nothing. */
function redactKey(text: string, apiKey: string): string {
  return apiKey ? text.split(apiKey).join('[redacted]') : text;
}

type AiChatFailure = Extract<AiChatResult, { ok: false }>;

function refusedCloudModel(model: string): AiChatFailure {
  return {
    ok: false,
    kind: 'config',
    cloudModel: model,
    message: `Refused Ollama cloud model "${model}" on a local endpoint.`,
  };
}

function unverifiedLocalModel(model: string): AiChatFailure {
  return {
    ok: false,
    kind: 'config',
    unverifiedLocalModel: model,
    message: `Could not verify that local model "${model}" runs on this machine.`,
  };
}

/**
 * Positive-verification guard for loopback endpoints. Queries `<origin>/api/tags`
 * before any trust receipt or chat POST so renamed Ollama cloud aliases and
 * unlisted models cannot silently egress through localhost.
 */
async function verifyLoopbackModelLocality(
  endpoint: string,
  model: string,
  apiKey: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal
): Promise<AiChatFailure | null> {
  const tagsUrl = ollamaTagsUrlFor(endpoint);
  if (!tagsUrl) return unverifiedLocalModel(model);
  const mustAnswer = isOllamaDefaultPort(endpoint);
  const tagsController = new AbortController();
  const onOuterAbort = (): void => tagsController.abort(signal.reason ?? 'cancelled');
  if (signal.aborted) onOuterAbort();
  else signal.addEventListener('abort', onOuterAbort, { once: true });
  const tagsTimer = setTimeout(() => tagsController.abort('timeout'), TAGS_CHECK_TIMEOUT_MS);

  try {
    let tagsResponse: Response;
    try {
      tagsResponse = await fetchImpl(tagsUrl, {
        method: 'GET',
        cache: 'no-store',
        redirect: 'manual',
        ...(apiKey ? { headers: { Authorization: `Bearer ${apiKey}` } } : {}),
        signal: tagsController.signal,
      });
    } catch (error) {
      if (signal.aborted) throw error;
      if (tagsController.signal.aborted) return unverifiedLocalModel(model);
      if (mustAnswer) throw error;
      return null;
    }

    if (
      tagsResponse.type === 'opaqueredirect' ||
      (tagsResponse.status >= 300 && tagsResponse.status < 400)
    ) {
      return unverifiedLocalModel(model);
    }

    if (tagsResponse.status === 401 || tagsResponse.status === 403) {
      return {
        ok: false,
        kind: 'auth',
        status: tagsResponse.status,
        message: 'The AI endpoint rejected the API key.',
      };
    }
    if (tagsResponse.status === 404 || tagsResponse.status === 405) {
      return mustAnswer ? unverifiedLocalModel(model) : null;
    }
    if (tagsResponse.status !== 200) {
      return unverifiedLocalModel(model);
    }

    let rawBody: string;
    try {
      rawBody = await readAiResponseBody(tagsResponse, tagsController.signal, keepDeadline);
    } catch (error) {
      if (signal.aborted) throw error;
      if (tagsController.signal.aborted) return unverifiedLocalModel(model);
      if (error instanceof AiResponseError && error.kind === 'limit') {
        return unverifiedLocalModel(model);
      }
      if (mustAnswer) throw error;
      return unverifiedLocalModel(model);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return mustAnswer ? unverifiedLocalModel(model) : null;
    }

    const locality = classifyModelInOllamaTags(model, parsed);
    if (locality === 'local') return null;
    if (locality === 'remote') return refusedCloudModel(model);
    if (locality === 'unlisted') return unverifiedLocalModel(model);
    return mustAnswer ? unverifiedLocalModel(model) : null;
  } finally {
    clearTimeout(tagsTimer);
    tagsController.abort('finished');
    signal.removeEventListener('abort', onOuterAbort);
  }
}

function defaultFetch(endpoint: string): typeof fetch {
  const bridge = typeof window !== 'undefined' ? window.lingua?.http : undefined;
  if (bridge && !isLocalAiEndpoint(endpoint)) return createProxyAiFetch(bridge);
  return globalThis.fetch.bind(globalThis);
}

// Only SSE re-arms; non-streaming bodies stay under the original absolute deadline.
function keepDeadline(): void {}

function boundedTimeout(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? Math.min(Math.floor(value) || 1, MAX_AI_TIMEOUT_MS)
    : fallback;
}

/** An HTML error page (a proxy or login wall) becomes its title, so the panel never shows raw markup. */
function summarizeErrorPage(body: string, contentType: string): string {
  if (!/html/i.test(contentType) && !/^\s*<(?:!doctype\s+html|html[\s>])/i.test(body)) return body;
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(body)?.[1]?.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
  return title ? `HTML page "${title}"` : 'an HTML page';
}
