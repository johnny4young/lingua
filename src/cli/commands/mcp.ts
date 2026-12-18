import { createInterface } from 'node:readline';
import {
  readLocalMcpSessionFile,
  resolveLocalMcpSessionPath,
} from '../runtime/localMcpSessionFile';
import type { LocalMcpSessionDescriptor } from '../../shared/localMcpSession';
import { CLI_EXIT_CODES, type CliExitCode } from '../exit-codes';
import type { CliIo } from '../io';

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
        instructions:
          'Lingua Desktop Local MCP server is currently stopped. Start it in Lingua Desktop under Settings > Integrations > Local MCP server, then retry tool calls (no bridge restart needed).',
      },
    });
  }
  if (method === 'ping') {
    return JSON.stringify({ jsonrpc: '2.0', id, result: {} });
  }
  if (method === 'tools/list') {
    return JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: { tools: [LINGUA_STATUS_TOOL] },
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
        },
      });
    }
    return JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: stoppedErrorResult(
        'Lingua Desktop Local MCP server is not running. Start it in Settings > Integrations > Local MCP server and try again.'
      ),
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
  rawLine: string
): Promise<{ status: number; messages: string[] } | null> {
  try {
    const response = await fetch(session.endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${session.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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

  async function forwardLine(rawLine: string): Promise<{
    messages: string[];
    sessionKey: string;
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

    if (!cachedSession) {
      cachedSession = await readLocalMcpSessionFile(sessionPath);
    }

    let posted: { status: number; messages: string[] } | null = null;
    if (cachedSession) {
      posted = await postToSession(cachedSession, rawLine);
      if (!posted || posted.status === 401 || posted.status === 404 || posted.status === 503) {
        const prevEndpoint = cachedSession.endpoint;
        const prevToken = cachedSession.token;
        cachedSession = await readLocalMcpSessionFile(sessionPath);
        if (
          cachedSession &&
          (cachedSession.endpoint !== prevEndpoint || cachedSession.token !== prevToken)
        ) {
          posted = await postToSession(cachedSession, rawLine);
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
        if (lastSessionKey !== null && lastSessionKey !== outcome.sessionKey) {
          io.writeStdout(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n`);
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
