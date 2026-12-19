import { createInterface } from 'node:readline';
import {
  readLocalMcpSessionFile,
  resolveLocalMcpSessionPath,
} from '../runtime/localMcpSessionFile';
import type { LocalMcpSessionDescriptor } from '../../shared/localMcpSession';
import { CLI_EXIT_CODES, type CliExitCode } from '../exit-codes';
import type { CliIo } from '../io';

const PROTOCOL_VERSION_META_KEY = 'io.modelcontextprotocol/protocolVersion';
const SUBSCRIPTION_ID_META_KEY = 'io.modelcontextprotocol/subscriptionId';
const MCP_NAME_HEADER_SOURCE: Record<string, string> = {
  'tools/call': 'name',
  'prompts/get': 'name',
  'resources/read': 'uri',
  'tasks/get': 'taskId',
  'tasks/update': 'taskId',
  'tasks/cancel': 'taskId',
};

const BASE64_SENTINEL_PREFIX = '=?base64?';
const BASE64_SENTINEL_SUFFIX = '?=';

function isPlainHeaderValue(value: string): boolean {
  if (value.length === 0 || value !== value.trim()) return false;
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (code !== 9 && (code < 32 || code > 126)) return false;
  }
  return true;
}

// Same sentinel encoding as the SDK client, which does not export its helper.
function encodeMcpHeaderValue(value: string): string {
  const sentinelShaped = value.startsWith(BASE64_SENTINEL_PREFIX) && value.endsWith(BASE64_SENTINEL_SUFFIX);
  if (isPlainHeaderValue(value) && !sentinelShaped) return value;
  return `${BASE64_SENTINEL_PREFIX}${Buffer.from(value, 'utf8').toString('base64')}${BASE64_SENTINEL_SUFFIX}`;
}

// MCP 2026-07-28 requires HTTP headers mirroring the body envelope on modern requests.
function buildModernMcpHeaders(parsed: JsonRpcMessage): Record<string, string> {
  if (!parsed.params || typeof parsed.params !== 'object' || Array.isArray(parsed.params)) {
    return {};
  }
  const params = parsed.params as Record<string, unknown>;
  const meta = params._meta;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return {};
  const protocolVersion = (meta as Record<string, unknown>)[PROTOCOL_VERSION_META_KEY];
  // A value fetch cannot send would throw locally and read as Desktop gone; let the server reject it.
  if (typeof protocolVersion !== 'string' || !isPlainHeaderValue(protocolVersion)) return {};

  const headers: Record<string, string> = { 'mcp-protocol-version': protocolVersion };
  if (typeof parsed.method === 'string' && isPlainHeaderValue(parsed.method)) {
    headers['mcp-method'] = parsed.method;
    if (Object.hasOwn(MCP_NAME_HEADER_SOURCE, parsed.method)) {
      const field = MCP_NAME_HEADER_SOURCE[parsed.method]!;
      const value = params[field];
      if (typeof value === 'string' && value.length > 0) headers['mcp-name'] = encodeMcpHeaderValue(value);
    }
  }
  return headers;
}

const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const REQUEST_TIMEOUT_MS = 30_000;

const LINGUA_STATUS_TOOL = {
  name: 'lingua_status',
  description:
    'Check whether Lingua Desktop Local MCP server is currently running and sharing context.',
  inputSchema: { type: 'object', properties: {} },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
} as const;

interface JsonRpcMessage {
  readonly jsonrpc?: unknown;
  readonly id?: unknown;
  readonly method?: unknown;
  readonly params?: unknown;
}

function compactJsonRpcMessage(candidate: string): string | null {
  try {
    const parsed = JSON.parse(candidate) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    return JSON.stringify(parsed);
  } catch {
    return null;
  }
}

export function extractJsonRpcMessagesFromHttpResponse(
  contentType: string,
  body: string
): string[] {
  const trimmed = body.trim();
  if (!trimmed) return [];
  if (!contentType.toLowerCase().includes('text/event-stream')) {
    const compacted = compactJsonRpcMessage(trimmed);
    return compacted ? [compacted] : [];
  }
  const messages: string[] = [];
  let dataLines: string[] = [];
  const flush = () => {
    if (dataLines.length === 0) return;
    const joined = dataLines.join('\n').trim();
    dataLines = [];
    if (!joined) return;
    const compacted = compactJsonRpcMessage(joined);
    if (compacted) messages.push(compacted);
  };
  for (const rawLine of body.split(/\r?\n/u)) {
    if (rawLine === '') {
      flush();
      continue;
    }
    if (rawLine.startsWith('data:')) {
      dataLines.push(rawLine.startsWith('data: ') ? rawLine.slice(6) : rawLine.slice(5));
    }
  }
  flush();
  return messages;
}

function stoppedErrorResult(message: string) {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
  };
}

const STOPPED_INSTRUCTIONS =
  'Lingua Desktop Local MCP server is currently stopped. Start it in Lingua Desktop under Settings > Integrations > Local MCP server, then retry tool calls (no bridge restart needed).';

function isModernProtocolRequest(params: unknown): boolean {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return false;
  const meta = (params as Record<string, unknown>)._meta;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false;
  const version = (meta as Record<string, unknown>)[PROTOCOL_VERSION_META_KEY];
  return typeof version === 'string' && version.length > 0;
}

// 2026-07-28 results must carry resultType, and list results a cache hint, or SDK clients reject them.
function modernResult(cliVersion: string, cacheable = false, meta: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    resultType: 'complete',
    ...(cacheable && { ttlMs: 0, cacheScope: 'private' }),
    _meta: {
      'io.modelcontextprotocol/serverInfo': { name: 'lingua-mcp-bridge', version: cliVersion },
      ...meta,
    },
  };
}

function stoppedMeta(params: unknown, cliVersion: string, cacheable = false): Record<string, unknown> {
  return isModernProtocolRequest(params) ? modernResult(cliVersion, cacheable) : {};
}

// The bridge owns listen streams: Desktop's would hold the forwarding queue open, and it restarts.
function handleListenRequest(id: unknown, params: unknown, cliVersion: string, open: Set<unknown>): string[] {
  const filter = params && typeof params === 'object' ? (params as Record<string, unknown>).notifications : undefined;
  if (!filter || typeof filter !== 'object' || Array.isArray(filter)) {
    return [JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: notifications is required' } })];
  }
  const honored = (filter as Record<string, unknown>).toolsListChanged === true ? { toolsListChanged: true } : {};
  const ack = JSON.stringify({
    jsonrpc: '2.0',
    method: 'notifications/subscriptions/acknowledged',
    params: { notifications: honored, _meta: { [SUBSCRIPTION_ID_META_KEY]: id } },
  });
  if (!honored.toolsListChanged) {
    const result = modernResult(cliVersion, false, { [SUBSCRIPTION_ID_META_KEY]: id });
    return [ack, JSON.stringify({ jsonrpc: '2.0', id, result })];
  }
  open.add(id);
  return [ack];
}

function handleStoppedRequest(
  id: unknown,
  method: string,
  params: unknown,
  cliVersion: string
): string {
  if (method === 'initialize') {
    const requestedVersion =
      params && typeof params === 'object' && typeof (params as Record<string, unknown>).protocolVersion === 'string'
        ? ((params as Record<string, unknown>).protocolVersion as string)
        : DEFAULT_PROTOCOL_VERSION;
    return JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: requestedVersion,
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'lingua-mcp-bridge', version: cliVersion },
        instructions: STOPPED_INSTRUCTIONS,
      },
    });
  }
  if (method === 'server/discover') {
    return JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: {
        supportedVersions: ['2026-07-28'],
        capabilities: { tools: { listChanged: true } },
        instructions: STOPPED_INSTRUCTIONS,
        ...modernResult(cliVersion, true),
      },
    });
  }
  if (method === 'ping') {
    return JSON.stringify({ jsonrpc: '2.0', id, result: { ...stoppedMeta(params, cliVersion) } });
  }
  if (method === 'tools/list') {
    return JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: { tools: [LINGUA_STATUS_TOOL], ...stoppedMeta(params, cliVersion, true) },
    });
  }
  if (method === 'tools/call') {
    const toolName =
      params && typeof params === 'object' && typeof (params as Record<string, unknown>).name === 'string'
        ? ((params as Record<string, unknown>).name as string)
        : '';
    if (toolName === 'lingua_status') {
      return JSON.stringify({
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                status: 'stopped',
                message:
                  'Lingua Desktop Local MCP server is not running. Start it in Settings > Integrations > Local MCP server.',
              }),
            },
          ],
          ...stoppedMeta(params, cliVersion),
        },
      });
    }
    return JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: {
        ...stoppedErrorResult(
          'Lingua Desktop Local MCP server is not running. Start it in Settings > Integrations > Local MCP server and try again.'
        ),
        ...stoppedMeta(params, cliVersion),
      },
    });
  }
  return JSON.stringify({
    jsonrpc: '2.0',
    id,
    error: {
      code: -32001,
      message: 'Lingua Desktop Local MCP server is not running.',
    },
  });
}

async function postToSession(
  session: LocalMcpSessionDescriptor,
  rawLine: string,
  extraHeaders: Record<string, string>
): Promise<{ status: number; messages: string[] } | null> {
  try {
    const response = await fetch(session.endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${session.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...extraHeaders,
      },
      body: rawLine,
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status === 401 || response.status === 404 || response.status === 503) {
      return { status: response.status, messages: [] };
    }
    if (response.status === 202) {
      return { status: 202, messages: [] };
    }
    const contentType = response.headers.get('content-type') ?? '';
    const text = await response.text();
    return {
      status: response.status,
      messages: extractJsonRpcMessagesFromHttpResponse(contentType, text),
    };
  } catch {
    return null;
  }
}

export interface McpBridgeOptions {
  readonly sessionFile?: string;
  readonly cliVersion: string;
}

export async function runMcpBridgeCommand(
  options: McpBridgeOptions,
  io: CliIo,
  inputStream: NodeJS.ReadableStream = process.stdin
): Promise<CliExitCode> {
  const sessionPath = options.sessionFile ?? resolveLocalMcpSessionPath();
  let cachedSession: LocalMcpSessionDescriptor | null = null;
  let lastSessionKey: string | null = null;
  const listenSubscriptions = new Set<unknown>();

  // A null sessionKey leaves the Desktop transition state untouched.
  async function forwardLine(rawLine: string): Promise<{
    messages: string[];
    sessionKey: string | null;
  } | null> {
    let parsed: JsonRpcMessage;
    try {
      parsed = JSON.parse(rawLine) as JsonRpcMessage;
    } catch {
      return {
        messages: [
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' },
          }),
        ],
        sessionKey: lastSessionKey ?? 'stopped',
      };
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        messages: [
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Invalid Request' },
          }),
        ],
        sessionKey: lastSessionKey ?? 'stopped',
      };
    }

    const hasId = Object.hasOwn(parsed, 'id') && parsed.id !== undefined;
    const method = typeof parsed.method === 'string' ? parsed.method : '';

    if (method === 'subscriptions/listen' && hasId) {
      return {
        messages: handleListenRequest(parsed.id, parsed.params, options.cliVersion, listenSubscriptions),
        sessionKey: null,
      };
    }
    if (method === 'notifications/cancelled') {
      const requestId = (parsed.params as Record<string, unknown> | undefined)?.requestId;
      if (listenSubscriptions.delete(requestId)) return null;
    }

    if (!cachedSession) {
      cachedSession = await readLocalMcpSessionFile(sessionPath);
    }

    const extraHeaders = buildModernMcpHeaders(parsed);
    let posted: { status: number; messages: string[] } | null = null;
    if (cachedSession) {
      posted = await postToSession(cachedSession, rawLine, extraHeaders);
      if (!posted || posted.status === 401 || posted.status === 404 || posted.status === 503) {
        const prevEndpoint = cachedSession.endpoint;
        const prevToken = cachedSession.token;
        cachedSession = await readLocalMcpSessionFile(sessionPath);
        if (
          cachedSession &&
          (cachedSession.endpoint !== prevEndpoint || cachedSession.token !== prevToken)
        ) {
          posted = await postToSession(cachedSession, rawLine, extraHeaders);
          if (!posted || posted.status === 401 || posted.status === 404 || posted.status === 503) {
            cachedSession = null;
            posted = null;
          }
        } else {
          cachedSession = null;
          posted = null;
        }
      }
    }

    if (!hasId || method === '') {
      return null;
    }

    if (posted && cachedSession) {
      if (posted.status === 202) {
        return null;
      }
      if (posted.messages.length > 0) {
        return {
          messages: posted.messages,
          sessionKey: `${cachedSession.endpoint}|${String(cachedSession.sharesWorkbench)}`,
        };
      }
      return {
        messages: [
          JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            error: {
              code: -32603,
              message: `Lingua Desktop Local MCP returned HTTP ${posted.status} without a JSON-RPC payload.`,
            },
          }),
        ],
        sessionKey: `${cachedSession.endpoint}|${String(cachedSession.sharesWorkbench)}`,
      };
    }

    return {
      messages: [handleStoppedRequest(parsed.id, method, parsed.params, options.cliVersion)],
      sessionKey: 'stopped',
    };
  }

  let queue: Promise<void> = Promise.resolve();
  const rl = createInterface({ input: inputStream, crlfDelay: Infinity });

  rl.on('line', rawLine => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    queue = queue.then(async () => {
      try {
        const outcome = await forwardLine(trimmed);
        if (!outcome) return;
        for (const msg of outcome.messages) {
          const line = msg.endsWith('\n') ? msg : `${msg}\n`;
          io.writeStdout(line);
        }
        if (outcome.sessionKey === null) return;
        if (lastSessionKey !== null && lastSessionKey !== outcome.sessionKey) {
          const notices =
            listenSubscriptions.size === 0
              ? [{ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }]
              : [...listenSubscriptions].map(id => ({
                  jsonrpc: '2.0',
                  method: 'notifications/tools/list_changed',
                  params: { _meta: { [SUBSCRIPTION_ID_META_KEY]: id } },
                }));
          for (const notice of notices) io.writeStdout(`${JSON.stringify(notice)}\n`);
        }
        lastSessionKey = outcome.sessionKey;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        io.writeStderr(`lingua mcp: error forwarding message: ${detail}\n`);
      }
    });
  });

  await new Promise<void>(resolve => {
    rl.once('close', () => resolve());
  });
  await queue;
  return CLI_EXIT_CODES.ok;
}
