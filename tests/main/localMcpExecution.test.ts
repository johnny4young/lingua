import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createHost, inProcessTransport } from '@electron-stagewright/host-supervisor';

vi.mock('electron', () => ({
  app: { isPackaged: false },
}));

import {
  _resetLocalMcpForTests,
  disposeLocalMcpServerForRoot,
  getLocalMcpState,
  respondLocalMcpApproval,
  respondLocalMcpCapsuleVerify,
  startLocalMcpServer,
  stopLocalMcpServer,
} from '../../src/main/localMcp';
import { clearRegistryForTests, mintRootCapability } from '../../src/main/ipc/projectCapabilities';
import { findBlockedDuckDbIntrospection, redactDuckDbSqlOutput } from '../../src/main/localMcpSql';
import { buildRunCapsule } from '../../src/shared/runCapsule';
import {
  DEFAULT_LOCAL_MCP_CAPABILITIES,
  LOCAL_MCP_TOOL_NAMES,
  type LocalMcpApprovalRequest,
  type LocalMcpCapsuleVerifyRequest,
  type LocalMcpCapsuleVerifyResponse,
} from '../../src/shared/localMcp';
import { createSqlDbService, type SqlDbService } from '../../src/main/sqlDbService';
import { createConnectionCatalog } from '../../src/main/sqlConnectionCatalog';
import { createSqlHost } from '../../src/main/sqlHost/host';
import { openSqlite } from '../../src/main/sqlHost/sqlite';
import { reviveSqlHostError, SQL_HOST_ERROR_DETAIL } from '../../src/main/sqlHost/hostError';
import { SQL_HOST_OPERATIONS, type SqlHostOps } from '../../src/main/sqlHost/protocol';
import type { SecretStore } from '../../src/main/secretStore';
import { createSqlLocalService, type SqlLocalService } from '../../src/main/sqlLocal/service';

let projectRoot: string;

beforeEach(async () => {
  clearRegistryForTests();
  projectRoot = await mkdtemp(path.join(process.cwd(), '.tmp-local-mcp-exec-'));
  await mkdir(path.join(projectRoot, 'src'), { recursive: true });
  await mkdir(path.join(projectRoot, 'capsules'), { recursive: true });
  await writeFile(path.join(projectRoot, '.env'), 'SECRET_KEY=do-not-expose\n', 'utf8');
});

afterEach(async () => {
  await _resetLocalMcpForTests();
  clearRegistryForTests();
  await rm(projectRoot, { recursive: true, force: true });
});

async function writeJsCapsule(
  relPath: string,
  source: string,
  overrides?: {
    stdout?: string;
    lineResults?: unknown[];
    runtime?: string;
    args?: string[];
    tamperHash?: boolean;
  }
) {
  const capsule = await buildRunCapsule({
    appVersion: '2.8.0-test',
    tab: { name: 'app.js', language: 'javascript', runtimeMode: 'worker', workflowMode: 'run' },
    source: { content: source },
    input: overrides?.args ? { args: overrides.args } : {},
    result: {
      status: 'success',
      durationMs: 5,
      stdout: overrides?.stdout ?? 'ok\n',
      ...(overrides?.lineResults ? { lineResults: overrides.lineResults } : {}),
    },
    environment: {
      platform: 'desktop',
      runner: 'javascript',
      runtime: overrides?.runtime ?? 'web-worker',
    },
  });
  if (overrides?.tamperHash) {
    capsule.source.contentHash = '0'.repeat(64);
  }
  await writeFile(path.join(projectRoot, relPath), JSON.stringify(capsule, null, 2), 'utf8');
  return capsule;
}

describe('local MCP opt-in execution tools', () => {
  it('keeps opt-in tools off by default and exposes each capability independently with accurate annotations', async () => {
    const { rootId } = mintRootCapability(projectRoot);

    const baseStarted = await startLocalMcpServer({
      rootId,
      ownerId: 10,
      appVersion: '2.8.0-test',
      acknowledged: true,
      isOwnerAlive: () => true,
      onStateChanged: vi.fn(),
    });
    expect(baseStarted.ok).toBe(true);
    if (!baseStarted.ok) return;
    expect(baseStarted.state.capabilities).toEqual(DEFAULT_LOCAL_MCP_CAPABILITIES);
    expect(baseStarted.state.tools).toEqual(LOCAL_MCP_TOOL_NAMES);

    const optInStarted = await startLocalMcpServer({
      rootId,
      ownerId: 10,
      appVersion: '2.8.0-test',
      acknowledged: true,
      capabilities: { verifyCapsule: true, runSqlReadonly: true },
      isOwnerAlive: () => true,
      onStateChanged: vi.fn(),
      onApprovalRequest: vi.fn(),
      onApprovalCancelled: vi.fn(),
      onCapsuleVerifyRequest: vi.fn(),
      onCapsuleVerifyCancel: vi.fn(),
    });
    expect(optInStarted.ok).toBe(true);
    if (!optInStarted.ok) return;
    expect(optInStarted.state.tools).toEqual([
      ...LOCAL_MCP_TOOL_NAMES,
      'lingua_verify_capsule',
      'lingua_run_sql_readonly',
    ]);

    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(optInStarted.state.endpoint), {
        authProvider: { token: async () => optInStarted.state.accessToken },
      })
    );
    try {
      const { tools } = await client.listTools();
      const verify = tools.find((tool) => tool.name === 'lingua_verify_capsule');
      const sql = tools.find((tool) => tool.name === 'lingua_run_sql_readonly');
      expect(verify?.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      });
      expect(sql?.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      });
    } finally {
      await client.close();
    }
  });

  it('enforces per-call approval, single-flight busy, one-shot consumption, cross-owner rejection, and TOCTOU byte pinning', async () => {
    await writeJsCapsule('capsules/sum.capsule.json', 'console.log(1 + 2);', {
      stdout: '3\n',
      lineResults: [{ line: 1, value: '3', type: 'log' }],
    });
    await writeFile(
      path.join(projectRoot, 'src/sum.js'),
      '// leading comment\nconsole.log(1 + 2);\n',
      'utf8'
    );

    const { rootId } = mintRootCapability(projectRoot);
    const approvals: LocalMcpApprovalRequest[] = [];
    const executedSources: string[] = [];

    const started = await startLocalMcpServer({
      rootId,
      ownerId: 77,
      appVersion: '2.8.0-test',
      acknowledged: true,
      capabilities: { verifyCapsule: true, runSqlReadonly: false },
      isOwnerAlive: () => true,
      onStateChanged: vi.fn(),
      onApprovalRequest: (req) => {
        approvals.push(req);
      },
      onApprovalCancelled: vi.fn(),
      onCapsuleVerifyRequest: (req: LocalMcpCapsuleVerifyRequest) => {
        executedSources.push(req.source);
        const reply: LocalMcpCapsuleVerifyResponse = {
          runId: req.runId,
          status: 'success',
          stdout: '3\n',
          stderr: '',
          lineResults: [{ line: 2, value: '3', type: 'log' }],
          richOutputs: [],
          durationMs: 4,
          runtime: 'web-worker',
        };
        respondLocalMcpCapsuleVerify(77, reply);
      },
      onCapsuleVerifyCancel: vi.fn(),
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(started.state.endpoint), {
        authProvider: { token: async () => started.state.accessToken },
      })
    );
    try {
      const firstCall = client.callTool({
        name: 'lingua_verify_capsule',
        arguments: { path: 'capsules/sum.capsule.json', targetPath: 'src/sum.js' },
      });

      await vi.waitFor(() => expect(approvals.length).toBe(1));
      const reqId = approvals[0]!.requestId;

      // Concurrent privileged call gets structured busy immediately.
      const busyCall = await client.callTool({
        name: 'lingua_verify_capsule',
        arguments: { path: 'capsules/sum.capsule.json' },
      });
      expect(busyCall.isError).toBe(true);
      expect(busyCall.structuredContent).toMatchObject({
        ok: false,
        denied: true,
        reason: 'busy',
        tool: 'lingua_verify_capsule',
      });

      // Cross-owner response rejected.
      expect(respondLocalMcpApproval(999, reqId, true)).toEqual({ ok: false });

      // Modify targetPath on disk BEFORE approving (TOCTOU test).
      await writeFile(
        path.join(projectRoot, 'src/sum.js'),
        'console.log("TAMPERED_AFTER_READ");\n',
        'utf8'
      );

      expect(respondLocalMcpApproval(77, reqId, true)).toEqual({ ok: true });
      // Duplicate settlement rejected (one-shot).
      expect(respondLocalMcpApproval(77, reqId, false)).toEqual({ ok: false });

      const firstResult = await firstCall;
      expect(firstResult.isError).not.toBe(true);
      expect(firstResult.structuredContent).toMatchObject({ verdict: 'pass' });
      expect(executedSources[0]).toBe('// leading comment\nconsole.log(1 + 2);\n');
    } finally {
      await client.close();
    }
  });

  it('refuses invalid/secret/tampered/host-runtime/args capsules before asking for approval', async () => {
    await writeJsCapsule('capsules/tampered.capsule.json', 'console.log(1);', { tamperHash: true });
    await writeJsCapsule('capsules/node.capsule.json', 'console.log(1);', { runtime: 'node' });
    await writeJsCapsule('capsules/args.capsule.json', 'console.log(1);', { args: ['--x'] });
    await writeJsCapsule('capsules/ok.capsule.json', 'console.log(1);');
    await symlink(path.join(projectRoot, '.env'), path.join(projectRoot, 'capsules/link.json'));
    await writeFile(path.join(projectRoot, 'src/wrong.py'), 'print(1)\n', 'utf8');

    const { rootId } = mintRootCapability(projectRoot);
    const onApprovalRequest = vi.fn();
    const started = await startLocalMcpServer({
      rootId,
      ownerId: 12,
      appVersion: '2.8.0-test',
      acknowledged: true,
      capabilities: { verifyCapsule: true, runSqlReadonly: false },
      isOwnerAlive: () => true,
      onStateChanged: vi.fn(),
      onApprovalRequest,
      onApprovalCancelled: vi.fn(),
      onCapsuleVerifyRequest: vi.fn(),
      onCapsuleVerifyCancel: vi.fn(),
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const client = new Client({ name: 'abuse-client', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(started.state.endpoint), {
        authProvider: { token: async () => started.state.accessToken },
      })
    );
    try {
      for (const args of [
        { path: '.env' },
        { path: 'capsules/link.json' },
        { path: 'capsules/tampered.capsule.json' },
        { path: 'capsules/node.capsule.json' },
        { path: 'capsules/args.capsule.json' },
        { path: 'capsules/ok.capsule.json', targetPath: 'src/wrong.py' },
      ]) {
        const res = await client.callTool({ name: 'lingua_verify_capsule', arguments: args });
        expect(res.isError).toBe(true);
      }
      expect(onApprovalRequest).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it('releases the slot on overall watchdog expiry when renderer never replies', async () => {
    await writeJsCapsule('capsules/hang.capsule.json', 'console.log(1);', { stdout: '1\n' });
    const { rootId } = mintRootCapability(projectRoot);
    const cancelVerify = vi.fn();
    const started = await startLocalMcpServer({
      rootId,
      ownerId: 33,
      appVersion: '2.8.0-test',
      acknowledged: true,
      capabilities: { verifyCapsule: true, runSqlReadonly: false },
      approvalTimeoutMs: 500,
      overallDeadlineMs: 150,
      isOwnerAlive: () => true,
      onStateChanged: vi.fn(),
      onApprovalRequest: (req) => {
        respondLocalMcpApproval(33, req.requestId, true);
      },
      onApprovalCancelled: vi.fn(),
      onCapsuleVerifyRequest: () => {
        // Deliberately unresponsive renderer.
      },
      onCapsuleVerifyCancel: cancelVerify,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const client = new Client({ name: 'watchdog-client', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(started.state.endpoint), {
        authProvider: { token: async () => started.state.accessToken },
      })
    );
    try {
      const first = await client.callTool({
        name: 'lingua_verify_capsule',
        arguments: { path: 'capsules/hang.capsule.json' },
      });
      expect(first.structuredContent).toMatchObject({ verdict: 'inconclusive' });
      expect(cancelVerify).toHaveBeenCalledTimes(1);

      // Slot must be released (not stuck busy) for the next call.
      const second = await client.callTool({
        name: 'lingua_verify_capsule',
        arguments: { path: 'capsules/hang.capsule.json' },
      });
      expect(second.structuredContent).not.toMatchObject({ reason: 'busy' });
    } finally {
      await client.close();
    }
  });

  it('aborts pending approvals immediately when server stops or root is revoked', async () => {
    await writeJsCapsule('capsules/stop.capsule.json', 'console.log(1);');
    const { rootId } = mintRootCapability(projectRoot);
    const approvals: LocalMcpApprovalRequest[] = [];
    const cancelled: Array<{ requestId: string; reason: string }> = [];

    const started = await startLocalMcpServer({
      rootId,
      ownerId: 44,
      appVersion: '2.8.0-test',
      acknowledged: true,
      capabilities: { verifyCapsule: true, runSqlReadonly: false },
      isOwnerAlive: () => true,
      onStateChanged: vi.fn(),
      onApprovalRequest: (req) => approvals.push(req),
      onApprovalCancelled: (ev) => cancelled.push(ev),
      onCapsuleVerifyRequest: vi.fn(),
      onCapsuleVerifyCancel: vi.fn(),
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const client = new Client({ name: 'stop-client', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(started.state.endpoint), {
        authProvider: { token: async () => started.state.accessToken },
      })
    );
    const call = client
      .callTool({
        name: 'lingua_verify_capsule',
        arguments: { path: 'capsules/stop.capsule.json' },
      })
      .catch(() => null);

    await vi.waitFor(() => expect(approvals.length).toBe(1));
    await disposeLocalMcpServerForRoot(rootId);
    await call;
    expect(cancelled).toEqual([{ requestId: approvals[0]!.requestId, reason: 'cancelled' }]);
    expect(getLocalMcpState(44).status).toBe('stopped');
    await client.close().catch(() => undefined);
  });

  it('blocks DuckDB introspection functions/views and surgically redacts only known local path prefixes', () => {
    for (const badSql of [
      'SELECT * FROM duckdb_databases',
      'SELECT * FROM duckdb_databases()',
      'SELECT * FROM "DUCKDB_SETTINGS"',
      'SELECT * FROM pragma_database_list',
      'SELECT * FROM pragma_version()',
      "SELECT * FROM query('SELECT 1')",
      "SELECT * FROM query_table('users')",
      "SELECT current_setting('allowed_directories')",
      "SELECT getenv('HOME')",
    ]) {
      expect(findBlockedDuckDbIntrospection(badSql)).not.toBeNull();
    }
    expect(
      findBlockedDuckDbIntrospection("SELECT 'duckdb_databases' AS label, '/api/users' AS route")
    ).toBeNull();

    const redacted = redactDuckDbSqlOutput(
      [
        { name: '/Users/alice/secret.duckdb', type: 'VARCHAR' },
        { name: 'route', type: 'VARCHAR' },
      ],
      [
        {
          '/Users/alice/secret.duckdb': {
            nested: ['/Users/alice/project/data.parquet', '/api/users'],
          },
          route: '/api/users',
        },
      ],
      ['/Users/alice/project', '/Users/alice']
    );
    expect(redacted.redacted).toBe(true);
    expect(redacted.columns[0]?.name).not.toContain('/Users/alice');
    expect(JSON.stringify(redacted.rows)).not.toContain('/Users/alice');
    expect(JSON.stringify(redacted.rows)).toContain('/api/users');
  });

  it('enforces read-only SQL guards, mounted-folder refusal, caps, and #mcp session isolation', async () => {
    const { rootId } = mintRootCapability(projectRoot);
    const onApprovalRequest = vi.fn();
    let mounted: { name: string; readOnly: true } | null = { name: 'mounted-data', readOnly: true };

    const closeRun = vi.fn().mockResolvedValue(undefined);
    const execute = vi.fn().mockResolvedValue({
      status: 'success',
      engine: 'postgres',
      columns: [{ name: 'id', type: 'int4' }],
      rows: [{ id: 1 }, { id: 2 }],
      rowCount: 2,
      tooLarge: false,
      rowCountIsLowerBound: false,
      hasMore: true,
      durationMs: 6,
    });
    const fetchRows = vi.fn().mockResolvedValue({
      rows: [{ id: 3 }],
      done: true,
      bytes: 16,
    });
    const fakeDbService = {
      catalog: vi.fn().mockResolvedValue({
        connections: [
          {
            version: 1,
            id: 'pg-1',
            name: 'prod-pg',
            engine: 'postgres',
            host: 'db.internal',
            readOnly: false,
            passwordMode: 'saved',
            hasPassword: true,
            createdAt: '',
            updatedAt: '',
          },
          {
            version: 1,
            id: 'duck-rw',
            name: 'local-rw-duck',
            engine: 'duckdb',
            path: path.join(projectRoot, 'rw.duckdb'),
            readOnly: false,
            passwordMode: 'none',
            hasPassword: false,
            createdAt: '',
            updatedAt: '',
          },
        ],
        adhoc: [],
        used: 2,
        limit: null,
        vault: 'os-keychain',
      }),
      execute,
      fetch: fetchRows,
      cancel: vi.fn().mockResolvedValue({ cancelled: true }),
      closeRun,
    } as unknown as SqlDbService;

    const fakeLocalService = {
      mountedFolder: vi.fn(() => mounted),
      activeEngineId: vi.fn(() => 'engine-1'),
      connect: vi.fn(),
      stream: vi.fn(),
      next: vi.fn(),
      cancel: vi.fn(),
      closeConnection: vi.fn(),
    } as unknown as SqlLocalService;

    const started = await startLocalMcpServer({
      rootId,
      ownerId: 55,
      appVersion: '2.8.0-test',
      acknowledged: true,
      capabilities: { verifyCapsule: false, runSqlReadonly: true },
      isOwnerAlive: () => true,
      onStateChanged: vi.fn(),
      onApprovalRequest: (req) => {
        onApprovalRequest(req);
        respondLocalMcpApproval(55, req.requestId, true);
      },
      onApprovalCancelled: vi.fn(),
      getSqlDbService: () => fakeDbService,
      getSqlLocalService: () => fakeLocalService,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const client = new Client({ name: 'sql-client', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(started.state.endpoint), {
        authProvider: { token: async () => started.state.accessToken },
      })
    );
    try {
      // Blocked before approval: writes on pg & read-write DuckDB, remote(), mounted Local DuckDB, DuckDB introspection.
      for (const args of [
        { connection: 'prod-pg', sql: 'DELETE FROM users' },
        { connection: 'prod-pg', sql: 'SELECT 1; DROP TABLE users' },
        { connection: 'prod-pg', sql: 'SELECT * FROM users FOR UPDATE' },
        { connection: 'local-rw-duck', sql: 'CREATE TABLE evil (x INT)' },
        { connection: 'local-rw-duck', sql: 'SELECT * FROM duckdb_databases()' },
        { sql: "SELECT * FROM remote('prod-pg', 'SELECT 1')" },
        { sql: 'SELECT 1' }, // Local DuckDB with mounted folder
      ]) {
        const res = await client.callTool({ name: 'lingua_run_sql_readonly', arguments: args });
        expect(res.isError).toBe(true);
      }
      expect(onApprovalRequest).not.toHaveBeenCalled();

      // Allowed read-only query on saved connection uses forceReadOnly + sessionTag: 'mcp' and caps rows + closes run.
      const okRes = await client.callTool({
        name: 'lingua_run_sql_readonly',
        arguments: { connection: 'prod-pg', sql: 'SELECT id FROM users', maxRows: 2 },
      });
      expect(okRes.isError).not.toBe(true);
      expect(okRes.structuredContent).toMatchObject({
        target: 'prod-pg',
        engine: 'postgres',
        rowCount: 2,
        truncated: true,
      });
      expect(execute).toHaveBeenCalledWith(
        55,
        expect.any(String),
        'pg-1',
        'SELECT id FROM users',
        expect.objectContaining({ forceReadOnly: true, sessionTag: 'mcp' })
      );
      expect(closeRun).toHaveBeenCalledTimes(1);

      mounted = null;
      await stopLocalMcpServer(55);
    } finally {
      await client.close();
    }
  });

  it('returns structured user-denied and approval-timeout denials and cancels on HTTP disconnect', async () => {
    await writeJsCapsule('capsules/deny.capsule.json', 'console.log(1);', { stdout: '1\n' });
    const { rootId } = mintRootCapability(projectRoot);
    let mode: 'deny' | 'timeout' | 'hold' = 'deny';
    const approvals: LocalMcpApprovalRequest[] = [];
    const cancelled: Array<{ requestId: string; reason: string }> = [];

    const started = await startLocalMcpServer({
      rootId,
      ownerId: 61,
      appVersion: '2.8.0-test',
      acknowledged: true,
      capabilities: { verifyCapsule: true, runSqlReadonly: false },
      approvalTimeoutMs: 120,
      overallDeadlineMs: 1_000,
      isOwnerAlive: () => true,
      onStateChanged: vi.fn(),
      onApprovalRequest: (req) => {
        approvals.push(req);
        if (mode === 'deny') {
          respondLocalMcpApproval(61, req.requestId, false);
        }
      },
      onApprovalCancelled: (ev) => cancelled.push(ev),
      onCapsuleVerifyRequest: vi.fn(),
      onCapsuleVerifyCancel: vi.fn(),
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const client = new Client({ name: 'denial-client', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(started.state.endpoint), {
        authProvider: { token: async () => started.state.accessToken },
      })
    );
    try {
      const denied = await client.callTool({
        name: 'lingua_verify_capsule',
        arguments: { path: 'capsules/deny.capsule.json' },
      });
      expect(denied.isError).toBe(true);
      expect(denied.structuredContent).toMatchObject({
        ok: false,
        denied: true,
        reason: 'user-denied',
        tool: 'lingua_verify_capsule',
      });

      mode = 'timeout';
      const timedOut = await client.callTool({
        name: 'lingua_verify_capsule',
        arguments: { path: 'capsules/deny.capsule.json' },
      });
      expect(timedOut.isError).toBe(true);
      expect(timedOut.structuredContent).toMatchObject({
        ok: false,
        denied: true,
        reason: 'approval-timeout',
        tool: 'lingua_verify_capsule',
      });
      expect(cancelled.some((ev) => ev.reason === 'approval-timeout')).toBe(true);

      // HTTP disconnect mid-approval cancels the pending dialog immediately.
      mode = 'hold';
      const abortController = new AbortController();
      const rawFetch = fetch(started.state.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${started.state.accessToken}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/call',
          params: {
            name: 'lingua_verify_capsule',
            arguments: { path: 'capsules/deny.capsule.json' },
          },
        }),
        signal: abortController.signal,
      }).catch(() => null);

      await vi.waitFor(() => expect(approvals.length).toBe(3));
      const disconnectReqId = approvals[2]!.requestId;
      abortController.abort();
      await rawFetch;
      await vi.waitFor(() =>
        expect(cancelled).toContainEqual({ requestId: disconnectReqId, reason: 'cancelled' })
      );
    } finally {
      await client.close();
    }
  });

  it('handles Local DuckDB unmounted queries, no-engine refusal without open(), and mid-approval mount recheck', async () => {
    const { rootId } = mintRootCapability(projectRoot);
    let activeEngine: string | null = null;
    let mounted: { name: string; readOnly: true } | null = null;
    const openSpy = vi.fn();
    const closeConnection = vi.fn().mockResolvedValue({ ok: true, value: null });
    let nextCount = 0;

    const fakeLocalService = {
      open: openSpy,
      mountedFolder: vi.fn(() => mounted),
      activeEngineId: vi.fn(() => activeEngine),
      connect: vi.fn().mockResolvedValue({ ok: true, value: 'conn-local-1' }),
      stream: vi.fn().mockResolvedValue({
        ok: true,
        value: {
          streamId: 'stream-1',
          columns: [
            { name: 'path_col', type: 'VARCHAR' },
            { name: 'route', type: 'VARCHAR' },
          ],
        },
      }),
      next: vi.fn(async () => {
        nextCount += 1;
        if (nextCount === 1) {
          return {
            ok: true,
            value: [
              {
                path_col: `${projectRoot}/secret.parquet`,
                route: '/api/users',
              },
            ],
          };
        }
        return { ok: true, value: null };
      }),
      cancel: vi.fn().mockResolvedValue({ ok: true, value: true }),
      closeConnection,
    } as unknown as SqlLocalService;

    const approvals: LocalMcpApprovalRequest[] = [];
    let autoApprove = false;
    const started = await startLocalMcpServer({
      rootId,
      ownerId: 82,
      appVersion: '2.8.0-test',
      acknowledged: true,
      capabilities: { verifyCapsule: false, runSqlReadonly: true },
      isOwnerAlive: () => true,
      onStateChanged: vi.fn(),
      onApprovalRequest: (req) => {
        approvals.push(req);
        if (autoApprove) respondLocalMcpApproval(82, req.requestId, true);
      },
      onApprovalCancelled: vi.fn(),
      getSqlLocalService: () => fakeLocalService,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const client = new Client({ name: 'local-duck-client', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(started.state.endpoint), {
        authProvider: { token: async () => started.state.accessToken },
      })
    );
    try {
      // No open Local DuckDB engine -> refused before approval without calling open().
      const noEngine = await client.callTool({
        name: 'lingua_run_sql_readonly',
        arguments: { sql: 'SELECT 1' },
      });
      expect(noEngine.isError).toBe(true);
      expect(openSpy).not.toHaveBeenCalled();
      expect(approvals).toHaveLength(0);

      // Engine open, unmounted -> approved -> streams rows, scrubs local path prefix, keeps /api/users, closes connection.
      activeEngine = 'eng-82';
      autoApprove = true;
      const ok = await client.callTool({
        name: 'lingua_run_sql_readonly',
        arguments: { sql: "SELECT '/api/users' AS route" },
      });
      expect(ok.isError).not.toBe(true);
      expect(ok.structuredContent).toMatchObject({
        target: 'Local DuckDB',
        engine: 'duckdb',
        rowCount: 1,
        redacted: true,
      });
      expect(JSON.stringify(ok.structuredContent)).not.toContain(projectRoot);
      expect(JSON.stringify(ok.structuredContent)).toContain('/api/users');
      expect(closeConnection).toHaveBeenCalledWith(82, 'conn-local-1');

      // Mounting a folder while approval is pending aborts before execution.
      autoApprove = false;
      const midMountCall = client.callTool({
        name: 'lingua_run_sql_readonly',
        arguments: { sql: 'SELECT 1' },
      });
      await vi.waitFor(() => expect(approvals.length).toBe(2));
      mounted = { name: 'late-mount', readOnly: true };
      respondLocalMcpApproval(82, approvals[1]!.requestId, true);
      const midMountRes = await midMountCall;
      expect(midMountRes.isError).toBe(true);
    } finally {
      await client.close();
    }
  });

  it('isolates #mcp sessions from paging #xro cursors and drops #mcp sessions on connection disconnect', async () => {
    const dbFile = path.join(projectRoot, 'overlap.sqlite');
    const database = new DatabaseSync(dbFile);
    database.exec(
      'CREATE TABLE items(id INTEGER PRIMARY KEY); WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<15000) INSERT INTO items SELECT x FROM n'
    );
    database.close();

    const closedSessions: string[] = [];
    const unexpected = async () => {
      throw new Error('unexpected driver');
    };
    const wrappedSqlite: typeof openSqlite = async (config) => {
      const session = await openSqlite(config);
      return {
        ...session,
        close: async () => {
          closedSessions.push(config.connectionId);
          return session.close();
        },
      };
    };

    const host = createSqlHost({
      sqlite: wrappedSqlite,
      duckdb: unexpected,
      postgres: unexpected,
      mysql: unexpected,
      sqlserver: unexpected,
      clickhouse: unexpected,
      libsql: unexpected,
      neon: unexpected,
      d1: unexpected,
    });
    const supervisor = createHost<SqlHostOps>({
      operations: SQL_HOST_OPERATIONS,
      transport: inProcessTransport<SqlHostOps>({
        operations: SQL_HOST_OPERATIONS,
        start: () => host.handlers,
        errors: SQL_HOST_ERROR_DETAIL,
      }),
      errors: { revive: reviveSqlHostError },
    });
    try {
      const catalog = createConnectionCatalog(path.join(projectRoot, 'connections.json'));
      const saved = await catalog.save({
        name: 'Overlap SQLite',
        engine: 'sqlite',
        path: dbFile,
        readOnly: true,
        passwordMode: 'none',
      });
      if (!saved || typeof saved === 'string') throw new Error('failed to save connection');
      const secrets = {
        get: async () => null,
        has: async () => false,
        delete: async () => undefined,
        status: () => ({ mode: 'memory' as const }),
      } as unknown as SecretStore;
      const dbService = createSqlDbService({
        catalog,
        secrets,
        host: supervisor,
        tier: async () => 'free',
        blockedPath: (candidate) =>
          realpathSync(candidate) === realpathSync(dbFile) ? null : 'fixture-only',
      });

      // Open a paging #xro cursor for owner 1 (15k rows exceeds first window -> 'too-large' with hasMore).
      const xroFirst = await dbService.execute(
        1,
        'xro-run',
        saved.id,
        'SELECT id FROM items ORDER BY id',
        {
          timeoutMs: 5_000,
          forceReadOnly: true,
        }
      );
      expect(xroFirst.status).toBe('too-large');
      expect(xroFirst.hasMore).toBe(true);

      // Run a concurrent #mcp query for the same owner & connection.
      const mcpFirst = await dbService.execute(
        1,
        'mcp-run',
        saved.id,
        'SELECT id FROM items ORDER BY id LIMIT 3',
        {
          timeoutMs: 5_000,
          forceReadOnly: true,
          sessionTag: 'mcp',
        }
      );
      expect(mcpFirst.status).toBe('success');
      expect(mcpFirst.rows).toHaveLength(3);
      await dbService.closeRun(1, 'mcp-run');

      // Also exercise lingua_run_sql_readonly end-to-end against the real SQLite SqlDbService + SqlHost.
      const { rootId } = mintRootCapability(projectRoot);
      const started = await startLocalMcpServer({
        rootId,
        ownerId: 1,
        appVersion: '2.8.0-test',
        acknowledged: true,
        capabilities: { verifyCapsule: false, runSqlReadonly: true },
        isOwnerAlive: () => true,
        onStateChanged: vi.fn(),
        onApprovalRequest: (req) => {
          respondLocalMcpApproval(1, req.requestId, true);
        },
        onApprovalCancelled: vi.fn(),
        getSqlDbService: () => dbService,
      });
      expect(started.ok).toBe(true);
      if (started.ok) {
        const mcpClient = new Client({ name: 'real-sqlite-client', version: '1.0.0' });
        await mcpClient.connect(
          new StreamableHTTPClientTransport(new URL(started.state.endpoint), {
            authProvider: { token: async () => started.state.accessToken },
          })
        );
        try {
          const queryRes = await mcpClient.callTool({
            name: 'lingua_run_sql_readonly',
            arguments: {
              connection: 'Overlap SQLite',
              sql: 'SELECT id FROM items ORDER BY id',
              maxRows: 5,
            },
          });
          expect(queryRes.isError).not.toBe(true);
          expect(queryRes.structuredContent).toMatchObject({
            target: 'Overlap SQLite',
            engine: 'sqlite',
            rowCount: 5,
            truncated: true,
          });
        } finally {
          await mcpClient.close();
        }
        await stopLocalMcpServer(1);
      }

      // The #xro cursor must still be alive and able to fetch its next page.
      const xroPage = await dbService.fetch(1, 'xro-run', 10, 4096);
      expect(xroPage.errorMessage).toBeUndefined();
      expect(xroPage.rows).toHaveLength(10);
      await dbService.closeRun(1, 'xro-run');

      // Removing the connection must disconnect and close the #mcp session cleanly.
      await dbService.remove(saved.id);
      expect(closedSessions).toContain(`${saved.id}#mcp`);
      expect(closedSessions).toContain(`${saved.id}#xro`);
    } finally {
      await supervisor.close();
      await host.dispose();
    }
  });

  it('SqlLocalService.activeEngineId reports open engine without opening or disrupting it', () => {
    const local = createSqlLocalService({
      createHost: () => {
        throw new Error('must not spawn host');
      },
      root: path.join(projectRoot, 'sql-local-test'),
      available: () => true,
    });
    expect(local.activeEngineId(123)).toBeNull();
  });
});
