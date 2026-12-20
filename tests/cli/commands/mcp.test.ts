import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { isPackaged: false },
}));

import {
  extractJsonRpcMessagesFromHttpResponse,
  runMcpBridgeCommand,
} from '../../../src/cli/commands/mcp';
import { CLI_EXIT_CODES } from '../../../src/cli/exit-codes';
import type { CliIo } from '../../../src/cli/io';
import { clearRegistryForTests, mintRootCapability } from '../../../src/main/ipc/projectCapabilities';
import {
  _resetLocalMcpForTests,
  startLocalMcpServer,
  stopLocalMcpServer,
} from '../../../src/main/localMcp';

let workspace: string;
let sessionFile: string;

beforeEach(async () => {
  clearRegistryForTests();
  workspace = await mkdtemp(path.join(process.cwd(), '.tmp-mcp-bridge-'));
  await mkdir(path.join(workspace, 'src'), { recursive: true });
  await writeFile(path.join(workspace, 'src', 'hello.ts'), 'export const hello = 1;\n', 'utf8');
  sessionFile = path.join(workspace, 'local-mcp-session.json');
});

afterEach(async () => {
  await _resetLocalMcpForTests();
  clearRegistryForTests();
  await rm(workspace, { recursive: true, force: true });
});

function collectIo() {
  const lines: string[] = [];
  let buffer = '';
  const waiters: Array<(line: string) => void> = [];
  const io: CliIo = {
    stdoutSupportsColor: false,
    stderrSupportsColor: false,
    writeStdout(chunk) {
      buffer += chunk;
      let nl = buffer.indexOf('\n');
      while (nl !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        const waiter = waiters.shift();
        if (waiter) waiter(line);
        else lines.push(line);
        nl = buffer.indexOf('\n');
      }
    },
    writeStderr() {},
    readFile: async () => '',
    readFileBytes: async () => new Uint8Array(),
    writeFile: async () => {},
    realPath: async p => p,
    readStdin: async () => '',
    getEnvironmentValue: () => undefined,
    confirm: async () => false,
  };
  const nextJson = () =>
    new Promise<Record<string, unknown>>(resolve => {
      if (lines.length > 0) {
        resolve(JSON.parse(lines.shift()!) as Record<string, unknown>);
        return;
      }
      waiters.push(line => resolve(JSON.parse(line) as Record<string, unknown>));
    });
  return { io, nextJson };
}

describe('lingua mcp stdio bridge', () => {
  it('parses SSE and plain JSON HTTP payloads cleanly as single-line NDJSON', () => {
    expect(
      extractJsonRpcMessagesFromHttpResponse(
        'text/event-stream',
        'event: message\ndata: {"jsonrpc":"2.0","id":1,\ndata: "result":{"text":"  keep"}}\n\nevent: message\ndata: {"jsonrpc":"2.0","id":2,"result":{}}\n\n'
      )
    ).toEqual([
      '{"jsonrpc":"2.0","id":1,"result":{"text":"  keep"}}',
      '{"jsonrpc":"2.0","id":2,"result":{}}',
    ]);
    expect(
      extractJsonRpcMessagesFromHttpResponse('application/json', '{\n  "jsonrpc": "2.0",\n  "id": 1\n}')
    ).toEqual(['{"jsonrpc":"2.0","id":1}']);
    expect(extractJsonRpcMessagesFromHttpResponse('application/json', '   ')).toEqual([]);
  });

  it('handles stopped state gracefully, reports parse errors, and reconnects across Desktop restarts without restarting stdin', async () => {
    const input = new PassThrough();
    const { io, nextJson } = collectIo();
    const bridgeDone = runMcpBridgeCommand({ sessionFile, cliVersion: '2.6.0-test' }, io, input);

    // 1. Stopped mode: initialize, tools/list -> lingua_status, tools/call on other tool -> isError, malformed JSON -> -32700.
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })}\n`);
    const initStopped = await nextJson();
    expect(initStopped).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: { serverInfo: { name: 'lingua-mcp-bridge' } },
    });

    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
    const listStopped = await nextJson();
    expect((listStopped.result as { tools: Array<{ name: string }> }).tools.map(t => t.name)).toEqual([
      'lingua_status',
    ]);

    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'lingua_workbench' } })}\n`);
    const callStopped = await nextJson();
    expect((callStopped.result as { isError?: boolean }).isError).toBe(true);

    input.write('not valid json\n');
    const parseErr = await nextJson();
    expect(parseErr).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32700 } });

    // 2. Start Desktop server (session #1): bridge discovers it transparently and emits list_changed.
    const cap1 = mintRootCapability(workspace);
    const s1 = await startLocalMcpServer({
      rootId: cap1.rootId,
      ownerId: 101,
      appVersion: '2.6.0-test',
      acknowledged: true,
      isOwnerAlive: () => true,
      onStateChanged: vi.fn(),
      sessionFilePath: sessionFile,
    });
    expect(s1.ok).toBe(true);

    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'vitest-client', version: '1.0.0' },
        },
      })}\n`
    );
    const initLive1 = await nextJson();
    expect((initLive1.result as { serverInfo?: { name: string } }).serverInfo?.name).toBe('lingua-local');
    const listChanged1 = await nextJson();
    expect(listChanged1).toMatchObject({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });

    input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'lingua_project_info', arguments: {} } })}\n`);
    const info1 = await nextJson();
    expect((info1.result as { structuredContent: { projectName: string } }).structuredContent.projectName).toBe(
      path.basename(workspace)
    );

    // 3. Stop and restart Desktop server with workbench enabled (new port + new token): bridge reconnects automatically!
    await stopLocalMcpServer(101);
    const s2 = await startLocalMcpServer({
      rootId: cap1.rootId,
      ownerId: 101,
      appVersion: '2.6.0-test',
      acknowledged: true,
      isOwnerAlive: () => true,
      onStateChanged: vi.fn(),
      sessionFilePath: sessionFile,
      queryWorkbench: async () => ({
        ok: true,
        tabs: [
          {
            id: 't1',
            title: 'hello.ts',
            kind: 'code',
            language: 'typescript',
            file: 'src/hello.ts',
            rootId: cap1.rootId,
            unsaved: false,
            active: true,
          },
        ],
      }),
    });
    expect(s2.ok).toBe(true);
    if (s1.ok && s2.ok) expect(s2.state.accessToken).not.toBe(s1.state.accessToken);

    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/list' })}\n`);
    const listLive2 = await nextJson();
    const names = (listLive2.result as { tools: Array<{ name: string }> }).tools.map(t => t.name);
    expect(names).toContain('lingua_workbench');
    expect(names).toContain('lingua_tests');

    const listChanged2 = await nextJson();
    expect(listChanged2).toMatchObject({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });

    input.end();
    await expect(bridgeDone).resolves.toBe(CLI_EXIT_CODES.ok);
  });

  it('serves native MCP 2026-07-28 stopped discovery and forwards SEP-2243 HTTP headers when live', async () => {
    const input = new PassThrough();
    const { io, nextJson } = collectIo();
    const bridgeDone = runMcpBridgeCommand({ sessionFile, cliVersion: '2.7.0-test' }, io, input);

    const modernMeta = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: 'codex-mcp-client', version: '0.178.0' },
      'io.modelcontextprotocol/clientCapabilities': {},
    };

    // Stopped mode answers server/discover natively and stamps _meta on modern responses.
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: modernMeta } })}\n`);
    await expect(nextJson()).resolves.toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: {
        supportedVersions: ['2026-07-28'],
        capabilities: { tools: { listChanged: true } },
        resultType: 'complete',
        ttlMs: 0,
        cacheScope: 'private',
        _meta: {
          'io.modelcontextprotocol/serverInfo': { name: 'lingua-mcp-bridge', version: '2.7.0-test' },
        },
      },
    });

    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list', params: { _meta: modernMeta } })}\n`);
    await expect(nextJson()).resolves.toMatchObject({
      jsonrpc: '2.0',
      id: 10,
      result: {
        tools: [{ name: 'lingua_status' }],
        resultType: 'complete',
        ttlMs: 0,
        cacheScope: 'private',
        _meta: {
          'io.modelcontextprotocol/serverInfo': { name: 'lingua-mcp-bridge', version: '2.7.0-test' },
        },
      },
    });

    const cap = mintRootCapability(workspace);
    const started = await startLocalMcpServer({
      rootId: cap.rootId,
      ownerId: 202,
      appVersion: '2.6.0-test',
      acknowledged: true,
      isOwnerAlive: () => true,
      onStateChanged: vi.fn(),
      sessionFilePath: sessionFile,
    });
    expect(started.ok).toBe(true);

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'server/discover', params: { _meta: modernMeta } })}\n`);
      const discover = await nextJson();
      expect((discover.result as { supportedVersions?: string[] }).supportedVersions).toContain('2026-07-28');
      await nextJson(); // notifications/tools/list_changed

      input.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'lingua_project_info', arguments: {}, _meta: modernMeta },
        })}\n`
      );
      const info = await nextJson();
      expect((info.result as { structuredContent: { projectName: string } }).structuredContent.projectName).toBe(
        path.basename(workspace)
      );

      input.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'lingua_project_info', arguments: {} },
        })}\n`
      );
      await nextJson();

      const discoverHeaders = (fetchSpy.mock.calls[0]?.[1]?.headers ?? {}) as Record<string, string>;
      expect(discoverHeaders).toMatchObject({
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'server/discover',
      });
      expect(discoverHeaders['mcp-name']).toBeUndefined();

      const modernCallHeaders = (fetchSpy.mock.calls[1]?.[1]?.headers ?? {}) as Record<string, string>;
      expect(modernCallHeaders).toMatchObject({
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/call',
        'mcp-name': 'lingua_project_info',
      });

      const legacyCallHeaders = (fetchSpy.mock.calls[2]?.[1]?.headers ?? {}) as Record<string, string>;
      expect(legacyCallHeaders['mcp-protocol-version']).toBeUndefined();
      expect(legacyCallHeaders['mcp-method']).toBeUndefined();
      expect(legacyCallHeaders['mcp-name']).toBeUndefined();
    } finally {
      fetchSpy.mockRestore();
      input.end();
      await expect(bridgeDone).resolves.toBe(CLI_EXIT_CODES.ok);
    }
  });

  it('holds subscriptions/listen in the bridge and stamps list_changed when Desktop starts', async () => {
    const input = new PassThrough();
    const { io, nextJson } = collectIo();
    const bridgeDone = runMcpBridgeCommand({ sessionFile, cliVersion: '2.7.0-test' }, io, input);
    const _meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' };
    const send = (message: Record<string, unknown>) => input.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    const subscriptionMeta = (id: number) => ({ 'io.modelcontextprotocol/subscriptionId': id });

    send({ id: 1, method: 'subscriptions/listen', params: { notifications: { toolsListChanged: true }, _meta } });
    await expect(nextJson()).resolves.toEqual({
      jsonrpc: '2.0',
      method: 'notifications/subscriptions/acknowledged',
      params: { notifications: { toolsListChanged: true }, _meta: subscriptionMeta(1) },
    });
    send({ id: 2, method: 'tools/list', params: { _meta } });
    await expect(nextJson()).resolves.toMatchObject({ id: 2, result: { tools: [{ name: 'lingua_status' }] } });

    const cap = mintRootCapability(workspace);
    const started = await startLocalMcpServer({
      rootId: cap.rootId,
      ownerId: 203,
      appVersion: '2.7.0-test',
      acknowledged: true,
      isOwnerAlive: () => true,
      onStateChanged: vi.fn(),
      sessionFilePath: sessionFile,
    });
    expect(started.ok).toBe(true);

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      send({ id: 3, method: 'tools/list', params: { _meta } });
      await expect(nextJson()).resolves.toMatchObject({ id: 3 });
      await expect(nextJson()).resolves.toEqual({
        jsonrpc: '2.0',
        method: 'notifications/tools/list_changed',
        params: { _meta: subscriptionMeta(1) },
      });

      // A second listen while Desktop runs is answered locally, never held open over HTTP.
      send({ id: 4, method: 'subscriptions/listen', params: { notifications: { promptsListChanged: true }, _meta } });
      await expect(nextJson()).resolves.toMatchObject({ method: 'notifications/subscriptions/acknowledged', params: { notifications: {} } });
      await expect(nextJson()).resolves.toMatchObject({ id: 4, result: { resultType: 'complete', _meta: subscriptionMeta(4) } });
      expect(fetchSpy.mock.calls.some(([, init]) => String(init?.body).includes('subscriptions/listen'))).toBe(false);
    } finally {
      fetchSpy.mockRestore();
      input.end();
      await expect(bridgeDone).resolves.toBe(CLI_EXIT_CODES.ok);
    }
  });

  it('encodes non-ASCII and space-padded Mcp-Name values instead of dropping the session', async () => {
    const cap = mintRootCapability(workspace);
    const started = await startLocalMcpServer({
      rootId: cap.rootId,
      ownerId: 203,
      appVersion: '2.6.0-test',
      acknowledged: true,
      isOwnerAlive: () => true,
      onStateChanged: vi.fn(),
      sessionFilePath: sessionFile,
    });
    expect(started.ok).toBe(true);

    const input = new PassThrough();
    const { io, nextJson } = collectIo();
    const bridgeDone = runMcpBridgeCommand({ sessionFile, cliVersion: '2.6.0-test' }, io, input);
    const modernMeta = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: 'codex-mcp-client', version: '0.178.0' },
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    const send = (id: number, method: string, params: Record<string, unknown>) =>
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...params, _meta: modernMeta } })}\n`);

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      send(1, 'tools/call', { name: '项目_tool', arguments: {} });
      const nonAscii = await nextJson();
      expect(nonAscii).toMatchObject({ id: 1, error: { code: -32602 } });

      send(2, 'tools/call', { name: ' lingua_project_info ', arguments: {} });
      const padded = await nextJson();
      expect(padded).toMatchObject({ id: 2, error: { code: -32602 } });

      send(3, 'tools/call', { name: 'lingua_project_info', arguments: {} });
      // A dropped session would surface here as notifications/tools/list_changed.
      const info = await nextJson();
      expect(info.id).toBe(3);
      expect((info.result as { structuredContent: { projectName: string } }).structuredContent.projectName).toBe(
        path.basename(workspace)
      );

      const headerOf = (call: number) =>
        ((fetchSpy.mock.calls[call]?.[1]?.headers ?? {}) as Record<string, string>)['mcp-name'];
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(headerOf(0)).toBe(`=?base64?${Buffer.from('项目_tool').toString('base64')}?=`);
      expect(headerOf(1)).toBe(`=?base64?${Buffer.from(' lingua_project_info ').toString('base64')}?=`);
      expect(headerOf(2)).toBe('lingua_project_info');
    } finally {
      fetchSpy.mockRestore();
      input.end();
      await expect(bridgeDone).resolves.toBe(CLI_EXIT_CODES.ok);
    }
  });
});
