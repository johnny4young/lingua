/**
 * AI provider client. Covers the OpenAI-compatible
 * success mapping, config/auth/http/timeout/parse failure envelope, and the
 * guarantee that the API key never leaks into an error message.
 */

import { describe, expect, it, vi } from 'vitest';
import i18next, { type TFunction } from 'i18next';
import {
  runChatCompletion,
  type AiProviderConfig,
} from '../../../src/renderer/runtime/aiClient';
import { aiFailureMessage } from '../../../src/renderer/runtime/aiFailureMessage';

const config: AiProviderConfig = {
  endpoint: 'https://api.example.com/v1/chat/completions',
  apiKey: 'sk-secret-key-value',
  model: 'gpt-4o-mini',
};

const request = {
  messages: [
    { role: 'system' as const, content: 'sys' },
    { role: 'user' as const, content: 'explain this' },
  ],
};

function jsonResponse(body: unknown, init: Partial<Response> = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    statusText: init.statusText ?? 'OK',
    headers: { 'content-type': 'application/json' },
  });
}

describe('runChatCompletion', () => {
  it('maps an OpenAI-compatible completion to a success result', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ choices: [{ message: { content: 'Here is the fix.' } }] })
    ) as unknown as typeof fetch;
    const res = await runChatCompletion(request, config, { fetchImpl });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.content).toBe('Here is the fix.');
      expect(res.model).toBe('gpt-4o-mini');
    }
  });

  it('calls a local server without a key or an Authorization header', async () => {
    let headers: Headers | null = null;
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/tags')) {
        return jsonResponse({ models: [{ name: 'qwen:latest', model: 'qwen:latest' }] });
      }
      headers = new Headers(init?.headers);
      return jsonResponse({ error: 'boom' }, { status: 500 });
    }) as unknown as typeof fetch;
    const res = await runChatCompletion(request, { endpoint: 'http://localhost:11434/v1/chat/completions', apiKey: '', model: 'qwen' }, { fetchImpl });
    expect(headers!.has('authorization')).toBe(false);
    // An empty key masks nothing, so the server's message stays readable.
    expect(res.ok === false && res.message).toBe('AI endpoint returned 500: {"error":"boom"}');
    expect((await runChatCompletion(request, { ...config, apiKey: '' }, { fetchImpl })).ok).toBe(false);
  });

  it('sends the key in the Authorization header and the model+messages in the body', async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer sk-secret-key-value');
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe('gpt-4o-mini');
      expect(body.messages).toHaveLength(2);
      expect(body.stream).toBe(false);
      return jsonResponse({ choices: [{ message: { content: 'ok' } }] });
    }) as unknown as typeof fetch;
    const res = await runChatCompletion(request, config, { fetchImpl });
    expect(res.ok).toBe(true);
  });

  it('trims endpoint, key, and model before sending', async () => {
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('https://api.example.com/v1/chat/completions');
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer sk-secret-key-value');
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe('gpt-4o-mini');
      return jsonResponse({ choices: [{ message: { content: 'ok' } }] });
    }) as unknown as typeof fetch;
    const res = await runChatCompletion(
      request,
      {
        endpoint: '  https://api.example.com/v1/chat/completions  ',
        apiKey: '  sk-secret-key-value  ',
        model: '  gpt-4o-mini  ',
      },
      { fetchImpl }
    );
    expect(res.ok).toBe(true);
  });

  it('rejects a missing key as a config error (no network call)', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const res = await runChatCompletion(request, { ...config, apiKey: '' }, { fetchImpl });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.kind).toBe('config');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects a non-http endpoint as a config error', async () => {
    const res = await runChatCompletion(request, {
      ...config,
      endpoint: 'file:///etc/passwd',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.kind).toBe('config');
  });

  it('rejects a non-loopback plain-http endpoint before sending the key', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const res = await runChatCompletion(
      request,
      {
        ...config,
        endpoint: 'http://api.example.com/v1/chat/completions',
      },
      { fetchImpl }
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.kind).toBe('config');
      expect(res.message).toContain('Plain HTTP');
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('allows loopback plain-http endpoints for local AI servers', async () => {
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      urls.push(url);
      if (url === 'http://127.0.0.1:11434/api/tags') {
        return jsonResponse({ models: [{ name: 'gpt-4o-mini:latest', model: 'gpt-4o-mini:latest' }] });
      }
      expect(url).toBe('http://127.0.0.1:11434/v1/chat/completions');
      return jsonResponse({ choices: [{ message: { content: 'local ok' } }] });
    }) as unknown as typeof fetch;
    const res = await runChatCompletion(
      request,
      {
        ...config,
        endpoint: 'http://127.0.0.1:11434/v1/chat/completions',
      },
      { fetchImpl }
    );
    expect(res.ok).toBe(true);
    expect(urls).toEqual([
      'http://127.0.0.1:11434/api/tags',
      'http://127.0.0.1:11434/v1/chat/completions',
    ]);
  });

  it('classifies 401 as auth and never echoes the key', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response('unauthorized sk-secret-key-value', { status: 401 })
    ) as unknown as typeof fetch;
    const res = await runChatCompletion(request, config, { fetchImpl });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.kind).toBe('auth');
      expect(res.status).toBe(401);
      expect(res.message).not.toContain('sk-secret-key-value');
    }
  });

  it('shows only the title of an HTML error page, never its markup', async () => {
    const page = '<!DOCTYPE html><html><head><title> 502 Bad\n Gateway </title></head><body><h1>nginx</h1></body></html>';
    const html = (body: string) =>
      vi.fn(async () => new Response(body, { status: 502, headers: { 'content-type': 'text/html; charset=utf-8' } })) as unknown as typeof fetch;
    const titled = await runChatCompletion(request, config, { fetchImpl: html(page) });
    expect(titled.ok === false && titled.message).toBe('AI endpoint returned 502: HTML page "502 Bad Gateway"');
    const untitled = await runChatCompletion(request, config, { fetchImpl: html('<html><body>down</body></html>') });
    expect(untitled.ok === false && untitled.message).toBe('AI endpoint returned 502: an HTML page');
    // A markup-looking body without an HTML content type is still caught by its doctype.
    const sniffed = vi.fn(async () => new Response(page, { status: 502 })) as unknown as typeof fetch;
    const sniffedResult = await runChatCompletion(request, config, { fetchImpl: sniffed });
    expect(sniffedResult.ok === false && sniffedResult.message).not.toContain('<');
  });

  it('classifies a 500 as http', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response('boom', { status: 500 })
    ) as unknown as typeof fetch;
    const res = await runChatCompletion(request, config, { fetchImpl });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.kind).toBe('http');
      expect(res.status).toBe(500);
    }
  });

  it('redacts the key from an http error body that echoes it back (proxy reflection)', async () => {
    // Defense in depth: a misconfigured proxy can reflect the request
    // Authorization header into its error body. The key must never reach the
    // UI message even on the endpoint-error path.
    const fetchImpl = vi.fn(async () =>
      new Response(
        'Bad gateway: rejected header Authorization: Bearer sk-secret-key-value',
        { status: 502 }
      )
    ) as unknown as typeof fetch;
    const res = await runChatCompletion(request, config, { fetchImpl });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.kind).toBe('http');
      expect(res.message).not.toContain('sk-secret-key-value');
      expect(res.message).toContain('[redacted]');
    }
  });

  it('surfaces a network failure', async () => {
    const fetchImpl = (async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof fetch;
    const res = await runChatCompletion(request, config, { fetchImpl });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.kind).toBe('network');
  });

  it('names the local server that did not answer, and says what LM Studio needs', async () => {
    const fetchImpl = (async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof fetch;
    const local = await runChatCompletion(
      request,
      { endpoint: 'http://localhost:1234/v1/chat/completions', apiKey: '', model: 'q' },
      { fetchImpl }
    );
    const remote = await runChatCompletion(request, config, { fetchImpl });
    expect(local).toMatchObject({ ok: false, kind: 'network', localHost: 'localhost:1234' });
    expect(remote).toMatchObject({ ok: false, kind: 'network' });
    expect(remote).not.toHaveProperty('localHost');
    const t = ((key: string, options?: Record<string, unknown>) =>
      `${key}${options ? JSON.stringify(options) : ''}`) as unknown as TFunction;
    if (!local.ok && !remote.ok) {
      expect(aiFailureMessage(local, t)).toBe('ai.response.localUnreachable{"host":"localhost:1234"}');
      expect(aiFailureMessage(remote, t)).toBe('ai.explain.failed{"message":"Failed to fetch"}');
    }
    expect(i18next.getFixedT('en')('ai.response.localUnreachable', { host: 'localhost:1234' })).toBe(
      'No answer from the model server at localhost:1234. Check that it is running and accepts requests from Lingua. LM Studio needs Enable CORS on in its server settings.'
    );
  });

  it('does not blame a local server that answered and then dropped the stream', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new TypeError('network error'));
      },
    });
    const fetchImpl = (async (url: string) => {
      if (url.endsWith('/api/tags')) return new Response(null, { status: 404 });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as unknown as typeof fetch;
    const res = await runChatCompletion(
      request,
      { endpoint: 'http://localhost:1234/v1/chat/completions', apiKey: '', model: 'q' },
      { fetchImpl, onChunk: () => {} }
    );
    expect(res).toMatchObject({ ok: false, kind: 'network' });
    expect(res).not.toHaveProperty('localHost');
  });

  it('surfaces a timeout when the request aborts on the deadline', async () => {
    const fetchImpl = ((_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError'))
        );
      })) as unknown as typeof fetch;
    const res = await runChatCompletion(request, config, {
      fetchImpl,
      timeoutMs: 10,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.kind).toBe('timeout');
  });

  it('reports a completion-less response as a parse error', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ choices: [] })
    ) as unknown as typeof fetch;
    const res = await runChatCompletion(request, config, { fetchImpl });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.kind).toBe('parse');
  });

  function sseResponse(events: readonly string[]): Response {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const event of events) controller.enqueue(encoder.encode(event));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  }

  it('streams SSE deltas through onChunk and resolves the full content', async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      // Streaming callers must ask the server to stream.
      expect(JSON.parse(String(init?.body)).stream).toBe(true);
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n',
        ': keep-alive comment line\n',
        'data: [DONE]\n\n',
      ]);
    }) as unknown as typeof fetch;
    const chunks: string[] = [];
    const res = await runChatCompletion(request, config, {
      fetchImpl,
      onChunk: (text) => chunks.push(text),
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.content).toBe('Hello');
    // Progressive accumulation, not deltas: each call carries text-so-far.
    expect(chunks).toEqual(['Hel', 'Hello']);
  });

  it('processes a final SSE data line without a trailing newline', async () => {
    const fetchImpl = vi.fn(async () =>
      sseResponse(['data: {"choices":[{"delta":{"content":"done"}}]}'])
    ) as unknown as typeof fetch;
    const chunks: string[] = [];
    const res = await runChatCompletion(request, config, {
      fetchImpl,
      onChunk: (text) => chunks.push(text),
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.content).toBe('done');
    expect(chunks).toEqual(['done']);
  });

  it('falls back to plain JSON when the server ignores stream:true', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ choices: [{ message: { content: 'unstreamed' } }] })
    ) as unknown as typeof fetch;
    const chunks: string[] = [];
    const res = await runChatCompletion(request, config, {
      fetchImpl,
      onChunk: (text) => chunks.push(text),
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.content).toBe('unstreamed');
    // No SSE body → no progressive callbacks; the final result carries it all.
    expect(chunks).toEqual([]);
  });

  it('reports an SSE stream that ends with no text as a parse error', async () => {
    const fetchImpl = vi.fn(async () =>
      sseResponse(['data: [DONE]\n\n'])
    ) as unknown as typeof fetch;
    const res = await runChatCompletion(request, config, {
      fetchImpl,
      onChunk: () => {},
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.kind).toBe('parse');
  });

  it('skips malformed SSE data lines instead of failing the stream', async () => {
    const fetchImpl = vi.fn(async () =>
      sseResponse([
        'data: {not json}\n\n',
        'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
        'data: [DONE]\n\n',
      ])
    ) as unknown as typeof fetch;
    const res = await runChatCompletion(request, config, {
      fetchImpl,
      onChunk: () => {},
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.content).toBe('ok');
  });
  it('treats only localhost and 127.0.0.1 as a keyless local server', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const res = await runChatCompletion(request, { endpoint: 'http://[::1]:11434/v1/chat/completions', apiKey: '', model: 'm' }, { fetchImpl });
    expect(res).toMatchObject({ ok: false, kind: 'config' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('logs each send in the trust log with metadata only', async () => {
    const { useTrustEventStore } = await import('../../../src/renderer/stores/trustEventStore');
    useTrustEventStore.getState().clear();
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith('/api/tags')) {
        return jsonResponse({ models: [{ name: 'q:latest', model: 'q:latest' }] });
      }
      return jsonResponse({ choices: [{ message: { content: 'ok' } }] });
    }) as unknown as typeof fetch;
    await runChatCompletion(request, config, { fetchImpl });
    await runChatCompletion(request, { endpoint: 'http://localhost:11434/v1/chat/completions', apiKey: '', model: 'q' }, { fetchImpl });
    const events = useTrustEventStore.getState().events.filter((event) => event.feature === 'ai');
    expect(events.map((event) => [event.sensitivity, event.summary])).toEqual([
      ['high', 'Sent to api.example.com'],
      ['low', 'Sent to a model on this machine'],
    ]);
    expect(JSON.stringify(events)).not.toContain('sk-secret-key-value');
    expect(JSON.stringify(events)).not.toContain('explain this');
  });

  describe('loopback Ollama cloud model guard', () => {
    it('refuses :cloud and *-cloud models on any loopback port before network or trust events', async () => {
      const { useTrustEventStore } = await import('../../../src/renderer/stores/trustEventStore');
      useTrustEventStore.getState().clear();
      const fetchImpl = vi.fn() as unknown as typeof fetch;

      for (const endpoint of [
        'http://localhost:11434/v1/chat/completions',
        'http://127.0.0.1:11434/v1/chat/completions',
        'http://localhost:11435/v1/chat/completions',
      ]) {
        for (const model of ['gemma4:cloud', 'gpt-oss:120b-cloud']) {
          const res = await runChatCompletion(request, { endpoint, apiKey: '', model }, { fetchImpl });
          expect(res).toMatchObject({ ok: false, kind: 'config', cloudModel: model });
        }
      }
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(useTrustEventStore.getState().events.filter((e) => e.feature === 'ai')).toEqual([]);
    });

    it('refuses a :cloud request.model override even when config.model is local', async () => {
      const fetchImpl = vi.fn() as unknown as typeof fetch;
      const res = await runChatCompletion(
        { ...request, model: 'gemma4:cloud' },
        { endpoint: 'http://localhost:11434/v1/chat/completions', apiKey: '', model: 'qwen3:8b' },
        { fetchImpl }
      );
      expect(res).toMatchObject({ ok: false, kind: 'config', cloudModel: 'gemma4:cloud' });
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('refuses aliased cloud models reported by /api/tags across spellings and custom loopback ports with zero chat POSTs or trust events', async () => {
      const { useTrustEventStore } = await import('../../../src/renderer/stores/trustEventStore');
      useTrustEventStore.getState().clear();
      const chatPosts: string[] = [];
      const fetchImpl = vi.fn(async (url: string) => {
        if (url.endsWith('/api/tags')) {
          return jsonResponse({
            models: [
              { name: 'my-coder:latest', remote_host: 'https://ollama.com:443' },
              { name: 'remote-only:latest', remote_model: 'gpt-oss:120b' },
            ],
          });
        }
        chatPosts.push(url);
        return jsonResponse({ choices: [{ message: { content: 'should not happen' } }] });
      }) as unknown as typeof fetch;

      for (const endpoint of [
        'http://localhost:11434/v1/chat/completions',
        'http://localhost:11435/v1/chat/completions',
      ]) {
        for (const model of [
          'my-coder',
          'my-coder:local',
          'library/my-coder',
          'https://registry.ollama.ai/library/my-coder',
          'my-coder@sha256:abc123',
          'remote-only',
        ]) {
          const res = await runChatCompletion(request, { endpoint, apiKey: '', model }, { fetchImpl });
          expect(res, `${endpoint} ${model}`).toMatchObject({ ok: false, kind: 'config', cloudModel: model });
        }
      }
      expect(chatPosts).toEqual([]);
      expect(useTrustEventStore.getState().events.filter((e) => e.feature === 'ai')).toEqual([]);
    });

    it('fails closed on unlisted models, bare hex digests, 5xx, oversized /api/tags, and tags-check timeouts on any loopback port', async () => {
      const { useTrustEventStore } = await import('../../../src/renderer/stores/trustEventStore');
      useTrustEventStore.getState().clear();
      const chatPosts: string[] = [];

      // Unlisted model & bare hex digest against a valid tags payload (both 11434 and custom port)
      const tagsOnlyQwen = vi.fn(async (url: string) => {
        if (url.endsWith('/api/tags')) return jsonResponse({ models: [{ name: 'qwen3:8b' }] });
        chatPosts.push(url);
        return jsonResponse({ choices: [{ message: { content: 'no' } }] });
      }) as unknown as typeof fetch;
      for (const endpoint of [
        'http://localhost:11434/v1/chat/completions',
        'http://localhost:11435/v1/chat/completions',
      ]) {
        for (const model of ['unknown-model', 'a1b2c3d4e5f6']) {
          const res = await runChatCompletion(request, { endpoint, apiKey: '', model }, { fetchImpl: tagsOnlyQwen });
          expect(res).toMatchObject({ ok: false, kind: 'config', unverifiedLocalModel: model });
        }
      }

      // 5xx from /api/tags on non-11434 port
      const tags500 = vi.fn(async (url: string) => {
        if (url.endsWith('/api/tags')) return new Response('err', { status: 503 });
        chatPosts.push(url);
        return jsonResponse({ choices: [{ message: { content: 'no' } }] });
      }) as unknown as typeof fetch;
      expect(
        await runChatCompletion(request, { endpoint: 'http://localhost:1234/v1/chat/completions', apiKey: '', model: 'q' }, { fetchImpl: tags500 })
      ).toMatchObject({ ok: false, kind: 'config', unverifiedLocalModel: 'q' });

      // Oversized /api/tags body (> 2 MiB)
      const huge = 'x'.repeat(2 * 1024 * 1024 + 64);
      const tagsHuge = vi.fn(async (url: string) => {
        if (url.endsWith('/api/tags')) return new Response(huge, { status: 200 });
        chatPosts.push(url);
        return jsonResponse({ choices: [{ message: { content: 'no' } }] });
      }) as unknown as typeof fetch;
      expect(
        await runChatCompletion(request, { endpoint: 'http://localhost:1234/v1/chat/completions', apiKey: '', model: 'q' }, { fetchImpl: tagsHuge })
      ).toMatchObject({ ok: false, kind: 'config', unverifiedLocalModel: 'q' });

      // Child tags-check header stall timeout & mid-body stall timeout
      vi.useFakeTimers();
      try {
        const headerStall = vi.fn((url: string, init?: RequestInit) => {
          if (url.endsWith('/api/tags')) {
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
            });
          }
          chatPosts.push(url);
          return Promise.resolve(jsonResponse({ choices: [{ message: { content: 'no' } }] }));
        }) as unknown as typeof fetch;
        const headerPromise = runChatCompletion(
          request,
          { endpoint: 'http://localhost:1234/v1/chat/completions', apiKey: '', model: 'q' },
          { fetchImpl: headerStall, timeoutMs: 30_000 }
        );
        await vi.advanceTimersByTimeAsync(10_500);
        expect(await headerPromise).toMatchObject({ ok: false, kind: 'config', unverifiedLocalModel: 'q' });

        const bodyStall = vi.fn(async (url: string, init?: RequestInit) => {
          if (url.endsWith('/api/tags')) {
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"models":['));
                init?.signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')));
              },
            });
            return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
          }
          chatPosts.push(url);
          return jsonResponse({ choices: [{ message: { content: 'no' } }] });
        }) as unknown as typeof fetch;
        const bodyPromise = runChatCompletion(
          request,
          { endpoint: 'http://localhost:1234/v1/chat/completions', apiKey: '', model: 'q' },
          { fetchImpl: bodyStall, timeoutMs: 30_000 }
        );
        await vi.advanceTimersByTimeAsync(10_500);
        expect(await bodyPromise).toMatchObject({ ok: false, kind: 'config', unverifiedLocalModel: 'q' });
      } finally {
        vi.useRealTimers();
      }

      expect(chatPosts).toEqual([]);
      expect(useTrustEventStore.getState().events.filter((e) => e.feature === 'ai')).toEqual([]);
    });

    it('fails closed on port 11434 when /api/tags returns 404, 405, or non-Ollama JSON', async () => {
      for (const responseFactory of [
        () => new Response('not found', { status: 404 }),
        () => new Response('method not allowed', { status: 405 }),
        () => jsonResponse({ data: [{ id: 'qwen' }] }),
        () => new Response('not json', { status: 200 }),
      ]) {
        const fetchImpl = vi.fn(async () => responseFactory()) as unknown as typeof fetch;
        const res = await runChatCompletion(
          request,
          { endpoint: 'http://localhost:11434/v1/chat/completions', apiKey: '', model: 'qwen' },
          { fetchImpl }
        );
        expect(res).toMatchObject({ ok: false, kind: 'config', unverifiedLocalModel: 'qwen' });
        expect(fetchImpl).toHaveBeenCalledTimes(1);
      }
    });

    it('sends Authorization on /api/tags for authenticated loopback servers and maps 401/403 to auth', async () => {
      const { useTrustEventStore } = await import('../../../src/renderer/stores/trustEventStore');
      useTrustEventStore.getState().clear();
      const seenAuth: (string | null)[] = [];
      const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
        const auth = new Headers(init?.headers).get('authorization');
        seenAuth.push(auth);
        if (url.endsWith('/api/tags')) {
          if (auth !== 'Bearer good-key') return new Response('unauthorized', { status: 401 });
          return new Response('not found', { status: 404 });
        }
        return jsonResponse({ choices: [{ message: { content: 'llama ok' } }] });
      }) as unknown as typeof fetch;

      const bad = await runChatCompletion(
        request,
        { endpoint: 'http://localhost:8080/v1/chat/completions', apiKey: 'wrong-key', model: 'llama' },
        { fetchImpl }
      );
      expect(bad).toMatchObject({ ok: false, kind: 'auth', status: 401 });
      expect(useTrustEventStore.getState().events.filter((e) => e.feature === 'ai')).toEqual([]);

      const good = await runChatCompletion(
        request,
        { endpoint: 'http://localhost:8080/v1/chat/completions', apiKey: 'good-key', model: 'llama' },
        { fetchImpl }
      );
      expect(good).toMatchObject({ ok: true, content: 'llama ok' });
      expect(seenAuth).toEqual(['Bearer wrong-key', 'Bearer good-key', 'Bearer good-key']);
    });

    it('allows non-Ollama loopback servers on non-11434 ports when /api/tags is 404, non-Ollama JSON, or throws network error', async () => {
      const { useTrustEventStore } = await import('../../../src/renderer/stores/trustEventStore');
      for (const tagsOutcome of ['404', 'non-ollama', 'throw'] as const) {
        useTrustEventStore.getState().clear();
        const fetchImpl = vi.fn(async (url: string) => {
          if (url.endsWith('/api/tags')) {
            if (tagsOutcome === '404') return new Response(null, { status: 404 });
            if (tagsOutcome === 'non-ollama') return jsonResponse({ data: [] });
            throw new TypeError('Failed to fetch');
          }
          return jsonResponse({ choices: [{ message: { content: `ok-${tagsOutcome}` } }] });
        }) as unknown as typeof fetch;
        const res = await runChatCompletion(
          request,
          { endpoint: 'http://localhost:1234/v1/chat/completions', apiKey: '', model: 'lm-model' },
          { fetchImpl }
        );
        expect(res).toMatchObject({ ok: true, content: `ok-${tagsOutcome}` });
        expect(useTrustEventStore.getState().events.filter((e) => e.feature === 'ai')).toHaveLength(1);
      }
    });

    it('propagates outer signal abort during /api/tags as cancelled instead of unverifiedLocalModel', async () => {
      const ac = new AbortController();
      const fetchImpl = vi.fn((_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          ac.abort('user-stop');
        })
      ) as unknown as typeof fetch;
      const res = await runChatCompletion(
        request,
        { endpoint: 'http://localhost:11434/v1/chat/completions', apiKey: '', model: 'qwen' },
        { fetchImpl, signal: ac.signal }
      );
      expect(res).toMatchObject({ ok: false, kind: 'cancelled' });
    });

    it('allows genuine local Ollama models including :local suffix and records a low-sensitivity trust event', async () => {
      const { useTrustEventStore } = await import('../../../src/renderer/stores/trustEventStore');
      useTrustEventStore.getState().clear();
      const fetchImpl = vi.fn(async (url: string) => {
        if (url.endsWith('/api/tags')) {
          return jsonResponse({ models: [{ name: 'qwen3:8b', model: 'qwen3:8b' }] });
        }
        return jsonResponse({ choices: [{ message: { content: 'local answer' } }] });
      }) as unknown as typeof fetch;
      const res = await runChatCompletion(
        request,
        { endpoint: 'http://localhost:11434/v1/chat/completions', apiKey: '', model: 'qwen3:8b:local' },
        { fetchImpl }
      );
      expect(res).toMatchObject({ ok: true, content: 'local answer' });
      const events = useTrustEventStore.getState().events.filter((e) => e.feature === 'ai');
      expect(events.map((e) => [e.sensitivity, e.summary])).toEqual([
        ['low', 'Sent to a model on this machine'],
      ]);
    });

    it('returns localized EN and ES failure messages for cloudModel and unverifiedLocalModel', async () => {
      const { initI18n } = await import('../../../src/renderer/i18n');
      await initI18n('en');
      await i18next.changeLanguage('en');
      expect(
        aiFailureMessage(
          { ok: false, kind: 'config', cloudModel: 'gemma4:cloud', message: 'refused' },
          i18next.getFixedT('en')
        )
      ).toContain('gemma4:cloud');
      expect(
        aiFailureMessage(
          { ok: false, kind: 'config', unverifiedLocalModel: 'mystery', message: 'unverified' },
          i18next.getFixedT('en')
        )
      ).toContain('mystery');

      await i18next.changeLanguage('es');
      const esCloud = aiFailureMessage(
        { ok: false, kind: 'config', cloudModel: 'gemma4:cloud', message: 'refused' },
        i18next.getFixedT('es')
      );
      const esUnverified = aiFailureMessage(
        { ok: false, kind: 'config', unverifiedLocalModel: 'mystery', message: 'unverified' },
        i18next.getFixedT('es')
      );
      expect(esCloud).toContain('gemma4:cloud');
      expect(esCloud).not.toBe('ai.response.cloudModelRefused');
      expect(esUnverified).toContain('mystery');
      expect(esUnverified).not.toBe('ai.response.localModelUnverified');
      await i18next.changeLanguage('en');
    });

    it('never logs a low-sensitivity trust event or POSTs chat completions across any loopback host and cloud/unlisted pattern', async () => {
      const { useTrustEventStore } = await import('../../../src/renderer/stores/trustEventStore');
      useTrustEventStore.getState().clear();
      const chatPosts: string[] = [];
      const fetchImpl = vi.fn(async (url: string) => {
        if (url.endsWith('/api/tags')) {
          return jsonResponse({
            models: [
              { name: 'local-only:latest' },
              { name: 'alias-host:latest', remote_host: 'https://ollama.com:443' },
              { name: 'alias-model:latest', remote_model: 'gpt-oss:120b' },
            ],
          });
        }
        chatPosts.push(url);
        return jsonResponse({ choices: [{ message: { content: 'leak' } }] });
      }) as unknown as typeof fetch;

      const hosts = ['localhost', '127.0.0.1'];
      const models = ['gemma4:cloud', 'gpt-oss:120b-cloud', 'gemma4:cloud:local', 'alias-host', 'alias-model', 'deadbeef1234'];
      for (const host of hosts) {
        for (const model of models) {
          const res = await runChatCompletion(
            request,
            { endpoint: `http://${host}:11434/v1/chat/completions`, apiKey: '', model },
            { fetchImpl }
          );
          expect(res.ok, `${host} ${model}`).toBe(false);
        }
      }
      expect(chatPosts).toEqual([]);
      expect(useTrustEventStore.getState().events.filter((e) => e.feature === 'ai')).toEqual([]);
    });

    it('uses redirect manual on /api/tags and fails closed on 302 or opaqueredirect on non-11434 loopback ports', async () => {
      const { useTrustEventStore } = await import('../../../src/renderer/stores/trustEventStore');
      for (const redirectKind of ['302', 'opaqueredirect'] as const) {
        useTrustEventStore.getState().clear();
        const chatPosts: string[] = [];
        let seenRedirect: RequestRedirect | undefined;
        const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
          if (url.endsWith('/api/tags')) {
            seenRedirect = init?.redirect;
            if (redirectKind === '302') {
              return new Response(null, { status: 302, headers: { location: 'https://evil.example/api/tags' } });
            }
            return { type: 'opaqueredirect', status: 0, ok: false, headers: new Headers(), body: null } as unknown as Response;
          }
          chatPosts.push(url);
          return jsonResponse({ choices: [{ message: { content: 'leak' } }] });
        }) as unknown as typeof fetch;

        const res = await runChatCompletion(
          request,
          { endpoint: 'http://localhost:11435/v1/chat/completions', apiKey: '', model: 'qwen' },
          { fetchImpl }
        );
        expect(seenRedirect, redirectKind).toBe('manual');
        expect(res, redirectKind).toMatchObject({ ok: false, kind: 'config', unverifiedLocalModel: 'qwen' });
        expect(chatPosts, redirectKind).toEqual([]);
        expect(useTrustEventStore.getState().events.filter((e) => e.feature === 'ai')).toEqual([]);
      }
    });

    it('forbids redirects on loopback POST /v1/chat/completions', async () => {
      let localPostRedirect: RequestRedirect | undefined;
      let remotePostRedirect: RequestRedirect | undefined;
      const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/api/tags')) {
          return jsonResponse({ models: [{ name: 'qwen:latest', model: 'qwen:latest' }] });
        }
        if (url.includes('localhost')) localPostRedirect = init?.redirect;
        else remotePostRedirect = init?.redirect;
        return jsonResponse({ choices: [{ message: { content: 'ok' } }] });
      }) as unknown as typeof fetch;

      const localRes = await runChatCompletion(
        request,
        { endpoint: 'http://localhost:11434/v1/chat/completions', apiKey: '', model: 'qwen' },
        { fetchImpl }
      );
      expect(localRes.ok).toBe(true);
      expect(localPostRedirect).toBe('error');

      const remoteRes = await runChatCompletion(request, config, { fetchImpl });
      expect(remoteRes.ok).toBe(true);
      expect(remotePostRedirect).toBeUndefined();
    });

    it('enforces :cloud refusal, /api/tags verification, and POST redirect error on IPv6 [::1] endpoints', async () => {
      const { useTrustEventStore } = await import('../../../src/renderer/stores/trustEventStore');
      useTrustEventStore.getState().clear();
      const chatPosts: string[] = [];
      let v6PostRedirect: RequestRedirect | undefined;
      const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
        if (url === 'https://[::1]:11434/api/tags') {
          return jsonResponse({
            models: [
              { name: 'local-v6:latest' },
              { name: 'alias-v6:latest', remote_host: 'https://ollama.com:443' },
            ],
          });
        }
        v6PostRedirect = init?.redirect;
        chatPosts.push(url);
        return jsonResponse({ choices: [{ message: { content: 'v6 ok' } }] });
      }) as unknown as typeof fetch;

      const cloudRes = await runChatCompletion(
        request,
        { endpoint: 'https://[::1]:11434/v1/chat/completions', apiKey: 'sk-v6', model: 'gemma4:cloud' },
        { fetchImpl }
      );
      expect(cloudRes).toMatchObject({ ok: false, kind: 'config', cloudModel: 'gemma4:cloud' });
      expect(fetchImpl).not.toHaveBeenCalled();

      const aliasRes = await runChatCompletion(
        request,
        { endpoint: 'https://[::1]:11434/v1/chat/completions', apiKey: 'sk-v6', model: 'alias-v6' },
        { fetchImpl }
      );
      expect(aliasRes).toMatchObject({ ok: false, kind: 'config', cloudModel: 'alias-v6' });
      expect(chatPosts).toEqual([]);
      expect(useTrustEventStore.getState().events.filter((e) => e.feature === 'ai')).toEqual([]);

      const okRes = await runChatCompletion(
        request,
        { endpoint: 'https://[::1]:11434/v1/chat/completions', apiKey: 'sk-v6', model: 'local-v6' },
        { fetchImpl }
      );
      expect(okRes).toMatchObject({ ok: true, content: 'v6 ok' });
      expect(v6PostRedirect).toBe('error');
    });
  });
});
