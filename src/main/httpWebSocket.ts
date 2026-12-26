/** SSRF-guarded desktop WebSocket client with bounded live output. */

import { lookup as dnsLookup } from 'node:dns/promises';
import WebSocket, { type RawData } from 'ws';
import { composeRequestHeaders } from '../shared/httpWorkspaceHeaders';
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  MAX_REQUEST_BODY_BYTES,
  MAX_REQUEST_TIMEOUT_MS,
  MAX_RESPONSE_BODY_BYTES,
  MAX_STREAM_MESSAGES,
  utf8ByteLength,
  type HttpRequestV1,
  type HttpResponseV1,
} from '../shared/httpWorkspaceSchema';
import {
  resolveGuardedNetworkTarget,
  type NetworkTargetOptions,
  type LookupImpl,
} from '../node/networkTargetPolicy';
import { createPinnedLookup } from '../node/pinnedLookup';

const WEBSOCKET_PROTOCOLS = new Set(['ws:', 'wss:']);

export interface WebSocketProxyOptions extends NetworkTargetOptions {
  /** Caller-owned cancellation; independent of HTTP redirect/body handling. */
  signal?: AbortSignal;
  /** Test seam: override the per-message and cumulative stream byte cap. */
  maxResponseBodyBytes?: number;
  onProgress?: (progress: {
    body: string;
    sizeBytes: number;
    messageCount: number;
    opened: boolean;
    appended?: string;
  }) => void;
  webSocketFactory?: typeof WebSocket;
}

function failure(
  request: HttpRequestV1,
  kind: 'network-error' | 'timeout' | 'too-large',
  message: string,
  startedAt: number,
  body = '',
  sizeBytes = 0,
  messageCount = 0
): HttpResponseV1 {
  return {
    version: 1,
    transport: 'websocket',
    kind,
    status: 0,
    statusText: '',
    url: request.url,
    finalUrl: request.url,
    headers: [],
    body,
    contentType: 'application/websocket',
    sizeBytes,
    durationMs: Math.max(0, Date.now() - startedAt),
    tooLarge: kind === 'too-large',
    redactedHeaders: [],
    recordedAt: new Date(startedAt).toISOString(),
    errorMessage: message,
    messageCount,
  };
}

function toHeaderRecord(request: HttpRequestV1): Record<string, string> {
  // No prototype: a header named `__proto__` must stay a header.
  const headers: Record<string, string> = Object.create(null);
  for (const entry of composeRequestHeaders(request)) {
    if (!entry.name.trim()) continue;
    if (/\r|\n/u.test(entry.name) || /\r|\n/u.test(entry.value)) continue;
    headers[entry.name] = entry.value;
  }
  return headers;
}

function rawDataBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

/** Connect, optionally send one opening message, and settle when closed. */
export async function executeWebSocketProxyRequest(
  request: HttpRequestV1,
  options: WebSocketProxyOptions = {}
): Promise<HttpResponseV1> {
  const startedAt = Date.now();
  const allowPrivateHosts = options.allowPrivateHosts ?? false;
  const cap = options.maxResponseBodyBytes ?? MAX_RESPONSE_BODY_BYTES;
  const timeoutMs = Math.min(
    request.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    MAX_REQUEST_TIMEOUT_MS
  );
  const lookupImpl: LookupImpl =
    options.lookupImpl ?? ((hostname) => dnsLookup(hostname, { all: true }));

  // The connection below owns its own Stop and timeout; the lookup needs both too.
  const lookupController = new AbortController();
  const lookupTimer = setTimeout(() => lookupController.abort('timeout'), timeoutMs);
  const abortLookup = (): void => lookupController.abort('cancelled');
  if (options.signal?.aborted) abortLookup();
  else options.signal?.addEventListener('abort', abortLookup, { once: true });
  let target;
  try {
    target = await resolveGuardedNetworkTarget(
      request.url,
      WEBSOCKET_PROTOCOLS,
      allowPrivateHosts,
      lookupImpl,
      lookupController.signal
    );
  } catch (error) {
    if (lookupController.signal.reason === 'timeout') {
      return failure(request, 'timeout', 'Request timed out', startedAt);
    }
    if (lookupController.signal.aborted) {
      return failure(request, 'network-error', 'Request cancelled', startedAt);
    }
    return failure(
      request,
      'network-error',
      error instanceof Error ? error.message : String(error),
      startedAt
    );
  } finally {
    clearTimeout(lookupTimer);
    options.signal?.removeEventListener('abort', abortLookup);
  }

  const openingMessage = request.body?.content ?? '';
  if (utf8ByteLength(openingMessage) > MAX_REQUEST_BODY_BYTES) {
    return failure(
      request,
      'network-error',
      'Opening message exceeds 1 MiB cap',
      startedAt
    );
  }

  return new Promise<HttpResponseV1>((resolve) => {
    const WebSocketImpl = options.webSocketFactory ?? WebSocket;
    let settled = false;
    let opened = false;
    let totalBytes = 0;
    let messageCount = 0;
    const session: {
      socket?: WebSocket;
      timer?: ReturnType<typeof setTimeout>;
    } = {};
    let body = '';
    const decoder = new TextDecoder('utf-8', { fatal: false });
    const finish = (response: HttpResponseV1): void => {
      if (settled) return;
      settled = true;
      if (session.timer) clearTimeout(session.timer);
      options.signal?.removeEventListener('abort', abort);
      resolve(response);
    };
    const emit = (appended?: string): void => {
      options.onProgress?.({
        body,
        sizeBytes: totalBytes,
        messageCount,
        opened,
        ...(appended !== undefined ? { appended } : {}),
      });
    };
    const closeOrTerminate = (code: number, reason: string): void => {
      const targetSocket = session.socket;
      if (!targetSocket) return;
      try {
        targetSocket.close(code, reason);
      } catch {
        targetSocket.terminate();
        return;
      }
      const forceTimer = setTimeout(() => {
        targetSocket.terminate();
      }, 1_000);
      forceTimer.unref?.();
      targetSocket.once('close', () => clearTimeout(forceTimer));
    };
    const abort = (): void => {
      closeOrTerminate(1000, 'cancelled');
      finish(failure(request, 'network-error', 'Request cancelled', startedAt));
    };
    try {
      session.socket = new WebSocketImpl(target.url, {
        headers: toHeaderRecord(request),
        followRedirects: false,
        handshakeTimeout: timeoutMs,
        lookup: createPinnedLookup(target.addresses),
        maxPayload: cap,
        perMessageDeflate: false,
      });
    } catch (error) {
      finish(
        failure(
          request,
          'network-error',
          error instanceof Error ? error.message : String(error),
          startedAt
        )
      );
      return;
    }
    const socket = session.socket;
    session.timer = setTimeout(() => {
      socket.terminate();
      finish(
        failure(
          request,
          'timeout',
          'Request timed out',
          startedAt,
          body,
          totalBytes,
          messageCount
        )
      );
    }, timeoutMs);

    if (options.signal?.aborted) abort();
    else options.signal?.addEventListener('abort', abort, { once: true });

    socket.once('open', () => {
      if (settled) return;
      opened = true;
      emit();
      if (openingMessage.length > 0) socket.send(openingMessage);
    });
    socket.on('message', (data, isBinary) => {
      if (settled) return;
      const bytes = rawDataBytes(data);
      totalBytes += bytes.byteLength;
      messageCount += 1;
      if (totalBytes > cap || messageCount > MAX_STREAM_MESSAGES) {
        closeOrTerminate(1009, 'Lingua stream limit reached');
        finish(
          failure(
            request,
            'too-large',
            messageCount > MAX_STREAM_MESSAGES
              ? `Stream exceeds ${MAX_STREAM_MESSAGES} message cap`
              : 'Stream exceeds 4 MiB cap',
            startedAt,
            body,
            totalBytes,
            messageCount
          )
        );
        return;
      }
      const frame = isBinary
        ? `[binary message: ${bytes.byteLength} bytes]`
        : decoder.decode(bytes);
      const appended = messageCount > 1 ? `\n${frame}` : frame;
      body += appended;
      emit(appended);
    });
    socket.on('error', (error) => {
      finish(failure(request, 'network-error', error.message, startedAt));
    });
    socket.once('unexpected-response', (_request, response) => {
      finish(
        failure(
          request,
          'network-error',
          `WebSocket upgrade rejected with HTTP ${response.statusCode}`,
          startedAt
        )
      );
      response.destroy();
    });
    socket.once('close', (code, reason) => {
      if (!opened) {
        finish(
          failure(request, 'network-error', 'WebSocket closed before opening', startedAt)
        );
        return;
      }
      finish({
        version: 1,
        transport: 'websocket',
        kind: 'success',
        status: 101,
        statusText: 'Switching Protocols',
        url: request.url,
        finalUrl: request.url,
        headers: [],
        body,
        contentType: 'application/websocket',
        sizeBytes: totalBytes,
        durationMs: Math.max(0, Date.now() - startedAt),
        tooLarge: false,
        redactedHeaders: [],
        recordedAt: new Date(startedAt).toISOString(),
        messageCount,
        closeCode: code,
        closeReason: reason.toString('utf8'),
      });
    });
  });
}
