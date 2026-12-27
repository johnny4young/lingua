import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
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
import {
  executeLocalMcpSql,
  findBlockedDuckDbIntrospection,
  prepareLocalMcpSql,
  redactDuckDbSqlOutput,
} from '../../src/main/localMcpSql';
import { containsRemoteTableCall, validateRemoteSubquery } from '../../src/shared/sqlCrossSource';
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
      'SELECT name, setting FROM pg_settings',
      'SELECT name, setting FROM pg_catalog.pg_settings',
      "SELECT * FROM which_secret('s3://bucket/key', 's3')",
      "SELECT * FROM query('SELECT 1')",
      "SELECT * FROM query_table('users')",
      "SELECT current_setting('allowed_directories')",
      "SELECT getenv('HOME')",
      'SELECT name, value FROM --x\rduckdb_settings()',
      "SELECT --x\rcurrent_setting('temp_directory')",
      "SELECT * FROM --x\rquery('SELECT 1')",
      'SELECT * FROM `duckdb_settings`()',
    ]) {
      expect(findBlockedDuckDbIntrospection(badSql), badSql).not.toBeNull();
    }
    expect(
      findBlockedDuckDbIntrospection("SELECT 'duckdb_databases' AS label, '/api/users' AS route")
    ).toBeNull();
    expect(containsRemoteTableCall("SELECT * FROM --x\rremote('prod', 'SELECT 1')")).toBe(true);

    const tmpPrefix = tmpdir();
    const redacted = redactDuckDbSqlOutput(
      [
        { name: '/Users/alice/secret.duckdb', type: 'VARCHAR' },
        { name: 'route', type: 'VARCHAR' },
      ],
      [
        {
          '/Users/alice/secret.duckdb': {
            nested: ['/Users/alice/project/data.parquet', `${tmpPrefix}/duckdb-temp`, '/api/users'],
          },
          route: '/api/users',
        },
      ],
      ['/Users/alice/project', '/Users/alice', tmpPrefix]
    );
    expect(redacted.redacted).toBe(true);
    expect(redacted.columns[0]?.name).not.toContain('/Users/alice');
    expect(JSON.stringify(redacted.rows)).not.toContain('/Users/alice');
    expect(JSON.stringify(redacted.rows)).not.toContain(tmpPrefix);
    expect(JSON.stringify(redacted.rows)).toContain('/api/users');
  });

  it('blocks backtick-masked multi-statement writes on DuckDB and verifies against live @duckdb/node-api', async () => {
    const exploitSql =
      "SELECT 1 AS `a'`; CREATE TABLE pwned(x INT); INSERT INTO pwned VALUES (42); -- '";
    const escapedBacktickExploit = "SELECT 1 AS `a``b'`; DROP TABLE users -- '";

    expect(validateRemoteSubquery(exploitSql, 'duckdb')).not.toBeNull();
    expect(validateRemoteSubquery(escapedBacktickExploit, 'duckdb')).not.toBeNull();
    expect(validateRemoteSubquery('SELECT 1 AS `safe_alias`', 'duckdb')).toBeNull();

    const fakeLocalService = {
      mountedFolder: () => null,
      activeEngineId: () => 'eng-duck-backtick',
    } as unknown as SqlLocalService;
    const prepared = await prepareLocalMcpSql({
      sql: exploitSql,
      maxRows: 100,
      timeoutMs: 5_000,
      ownerId: 1,
      sqlDbService: null,
      sqlLocalService: fakeLocalService,
    });
    expect(prepared.ok).toBe(false);

    // Confirm live @duckdb/node-api really executes that payload if unblocked, proving the guard is load-bearing.
    const inst = await DuckDBInstance.create(':memory:');
    const conn = await inst.connect();
    try {
      await conn.run(exploitSql);
      const check = await conn.runAndReadAll('SELECT x FROM pwned');
      expect(check.getRowObjects()).toEqual([{ x: 42 }]);
    } finally {
      conn.closeSync();
      inst.closeSync();
    }
  });

  it('blocks non-ASCII dollar-quoted DuckDB introspection and remote() calls and verifies against live @duckdb/node-api', async () => {
    const nonAsciiIntrospection =
      "SELECT $é$' $é$, (SELECT value FROM duckdb_settings() WHERE name = 'access_mode') AS x -- '";
    const emojiIntrospection =
      "SELECT $🔥$' $🔥$, (SELECT value FROM pg_settings LIMIT 1) AS x -- '";
    const nonAsciiRemote = "SELECT $é$' $é$, * FROM remote('prod', 'SELECT 1') -- '";

    expect(findBlockedDuckDbIntrospection(nonAsciiIntrospection)).not.toBeNull();
    expect(findBlockedDuckDbIntrospection(emojiIntrospection)).not.toBeNull();
    expect(findBlockedDuckDbIntrospection("SELECT $é$duckdb_settings()$é$ AS label")).toBeNull();
    expect(containsRemoteTableCall(nonAsciiRemote)).toBe(true);

    const fakeLocalService = {
      mountedFolder: () => null,
      activeEngineId: () => 'eng-duck-dollar',
    } as unknown as SqlLocalService;
    const prepared = await prepareLocalMcpSql({
      sql: nonAsciiIntrospection,
      maxRows: 100,
      timeoutMs: 5_000,
      ownerId: 1,
      sqlDbService: null,
      sqlLocalService: fakeLocalService,
    });
    expect(prepared.ok).toBe(false);

    // Confirm live @duckdb/node-api executes the non-ASCII dollar-quote payload if unblocked.
    const inst = await DuckDBInstance.create(':memory:');
    const conn = await inst.connect();
    try {
      const reader = await conn.runAndReadAll(nonAsciiIntrospection);
      const rows = reader.getRowObjects();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.x).toBe('automatic');
    } finally {
      conn.closeSync();
      inst.closeSync();
    }
  });

  it('blocks DuckDB Unicode-whitespace keyword/dollar-quote bypasses and FROM-string scans and verifies against live @duckdb/node-api', async () => {
    const unicodeSpaces = [
      '\u00A0',
      '\u2000',
      '\u2001',
      '\u200A',
      '\u200B',
      '\u202F',
      '\u205F',
      '\u2060',
      '\u3000',
      '\uFEFF',
    ];
    const fakeLocalService = {
      mountedFolder: () => null,
      activeEngineId: () => 'eng-duck-unicode',
    } as unknown as SqlLocalService;

    for (const sp of unicodeSpaces) {
      const fromSettings = `SELECT * FROM${sp}duckdb_settings() LIMIT 1`;
      const fromPgSettings = `SELECT * FROM${sp}pg_settings LIMIT 1`;
      const fromRemote = `SELECT * FROM${sp}remote('prod', 'SELECT 1')`;
      const remoteBeforeParen = `SELECT * FROM remote${sp}('prod', 'SELECT 1')`;
      const dollarLead = `SELECT ${sp}$$ ' $$, (SELECT value FROM duckdb_settings() WHERE name = 'access_mode') AS x -- '`;
      const dollarInTag = `SELECT $${sp}$ ' $${sp}$, (SELECT value FROM duckdb_settings() WHERE name = 'access_mode') AS x -- '`;
      const dollarSplitWrite = `SELECT ${sp}$$ ' $$; DROP TABLE users; -- '`;

      expect(findBlockedDuckDbIntrospection(fromSettings), fromSettings).not.toBeNull();
      expect(findBlockedDuckDbIntrospection(fromPgSettings), fromPgSettings).not.toBeNull();
      expect(findBlockedDuckDbIntrospection(dollarLead), dollarLead).not.toBeNull();
      expect(findBlockedDuckDbIntrospection(dollarInTag), dollarInTag).not.toBeNull();
      expect(containsRemoteTableCall(fromRemote), fromRemote).toBe(true);
      expect(containsRemoteTableCall(remoteBeforeParen), remoteBeforeParen).toBe(true);
      expect(validateRemoteSubquery(dollarSplitWrite, 'duckdb'), dollarSplitWrite).not.toBeNull();
    }

    // DuckDB also treats single-quoted names after FROM/JOIN/TABLE/comma as table/view scans,
    // while keeping plain SELECT string literals allowed.
    for (const quotedScan of [
      "SELECT * FROM 'duckdb_databases'",
      "SELECT * FROM 'pg_settings' LIMIT 1",
      "SELECT * FROM 'pragma_database_list'",
      "SELECT * FROM (SELECT 1) AS t, 'pg_settings' LIMIT 1",
      "SELECT * FROM (SELECT 1) JOIN 'pg_settings' ON true LIMIT 1",
      "TABLE 'pg_settings' LIMIT 1",
    ]) {
      expect(findBlockedDuckDbIntrospection(quotedScan), quotedScan).not.toBeNull();
    }
    expect(
      findBlockedDuckDbIntrospection("SELECT 'duckdb_databases' AS label, 'pg_settings' AS other")
    ).toBeNull();

    // Non-whitespace Unicode code points (U+2028, U+2029, U+1680) remain DuckDB identifier chars,
    // and `a$\u00A0$$` stays an identifier in DuckDB so `; DROP TABLE` must not be swallowed.
    for (const multiWrite of [
      'SELECT 1 AS \u2028$$; DROP TABLE users; SELECT 1 AS \u2028$$',
      'SELECT 1 AS \u2029$$; DROP TABLE users; SELECT 1 AS \u2029$$',
      'SELECT 1 AS \u1680$$; DROP TABLE users; SELECT 1 AS \u1680$$',
      'SELECT 1 AS a$\u00A0$$; DROP TABLE users; SELECT 1 AS b$\u00A0$$',
      "SELECT \u00A0E'\\''; DROP TABLE users; -- '",
    ]) {
      expect(validateRemoteSubquery(multiWrite, 'duckdb'), multiWrite).not.toBeNull();
    }

    const preparedNbsp = await prepareLocalMcpSql({
      sql: 'SELECT * FROM\u00A0duckdb_settings() LIMIT 1',
      maxRows: 100,
      timeoutMs: 5_000,
      ownerId: 1,
      sqlDbService: null,
      sqlLocalService: fakeLocalService,
    });
    expect(preparedNbsp.ok).toBe(false);

    // Confirm live @duckdb/node-api really executes these payloads when unblocked.
    const inst = await DuckDBInstance.create(':memory:');
    const conn = await inst.connect();
    try {
      const nbspFrom = await conn.runAndReadAll(
        "SELECT value FROM\u00A0duckdb_settings() WHERE name = 'access_mode'"
      );
      expect(nbspFrom.getRowObjects()[0]?.value).toBe('automatic');

      const zwspDollar = await conn.runAndReadAll(
        "SELECT \u200B$$ ' $$, (SELECT value FROM\u2060duckdb_settings() WHERE name = 'access_mode') AS x -- '"
      );
      expect(zwspDollar.getRowObjects()[0]?.x).toBe('automatic');

      const tagNbsp = await conn.runAndReadAll(
        "SELECT $\u00A0$ ' $\u00A0$, (SELECT value FROM duckdb_settings() WHERE name = 'access_mode') AS x -- '"
      );
      expect(tagNbsp.getRowObjects()[0]?.x).toBe('automatic');

      const quotedView = await conn.runAndReadAll("SELECT name FROM 'pg_settings' LIMIT 1");
      expect(quotedView.getRowObjects()).toHaveLength(1);

      await conn.run('CREATE TABLE users(id INT)');
      await conn.run("SELECT \u00A0$$ ' $$; DROP TABLE users; -- '");
      await expect(conn.run('SELECT * FROM users')).rejects.toThrow(/users/i);

      await conn.run('CREATE TABLE users2(id INT)');
      await conn.run('SELECT 1 AS a$\u00A0$$; DROP TABLE users2; SELECT 1 AS b$\u00A0$$');
      await expect(conn.run('SELECT * FROM users2')).rejects.toThrow(/users2/i);
    } finally {
      conn.closeSync();
      inst.closeSync();
    }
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
      // Blocked before approval: generic writes on saved connections, remote(), mounted Local DuckDB, Local DuckDB introspection.
      for (const args of [
        { connection: 'prod-pg', sql: 'DELETE FROM users' },
        { connection: 'prod-pg', sql: 'SELECT 1; DROP TABLE users' },
        { connection: 'prod-pg', sql: 'SELECT * FROM users FOR UPDATE' },
        { connection: 'local-rw-duck', sql: 'CREATE TABLE evil (x INT)' },
        { sql: 'SELECT * FROM duckdb_databases()' },
        { sql: "SELECT * FROM remote('prod-pg', 'SELECT 1')" },
        { sql: 'SELECT 1' }, // Local DuckDB with mounted folder
      ]) {
        const res = await client.callTool({ name: 'lingua_run_sql_readonly', arguments: args });
        expect(res.isError).toBe(true);
      }
      expect(onApprovalRequest).not.toHaveBeenCalled();

      // Saved DuckDB introspection is blocked post-approval before execute() so pre-approval probes cannot infer engine.
      const duckProbe = await client.callTool({
        name: 'lingua_run_sql_readonly',
        arguments: { connection: 'local-rw-duck', sql: 'SELECT * FROM duckdb_databases()' },
      });
      expect(duckProbe.isError).toBe(true);
      expect(execute).not.toHaveBeenCalled();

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

  it('paginates real SqlDbService results between 256 KiB and 512 KiB, blocks SQLite pragma_*, and redacts SQLite host paths', async () => {
    const dbFile = path.join(projectRoot, 'paged-and-redacted.sqlite');
    const database = new DatabaseSync(dbFile);
    database.exec('CREATE TABLE big(id INTEGER PRIMARY KEY, payload TEXT);');
    const insert = database.prepare('INSERT INTO big (id, payload) VALUES (?, ?)');
    const chunk = 'x'.repeat(4_000);
    for (let i = 1; i <= 80; i += 1) {
      insert.run(i, chunk);
    }
    database.close();

    const unexpected = async () => {
      throw new Error('unexpected driver');
    };
    const host = createSqlHost({
      sqlite: openSqlite,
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
      const catalog = createConnectionCatalog(path.join(projectRoot, 'paged-connections.json'));
      const saved = await catalog.save({
        name: 'Paged SQLite',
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

      const { rootId } = mintRootCapability(projectRoot);
      const started = await startLocalMcpServer({
        rootId,
        ownerId: 91,
        appVersion: '2.8.0-test',
        acknowledged: true,
        capabilities: { verifyCapsule: false, runSqlReadonly: true },
        isOwnerAlive: () => true,
        onStateChanged: vi.fn(),
        onApprovalRequest: (req) => {
          respondLocalMcpApproval(91, req.requestId, true);
        },
        onApprovalCancelled: vi.fn(),
        getSqlDbService: () => dbService,
      });
      expect(started.ok).toBe(true);
      if (!started.ok) return;

      const mcpClient = new Client({ name: 'paged-sqlite-client', version: '1.0.0' });
      await mcpClient.connect(
        new StreamableHTTPClientTransport(new URL(started.state.endpoint), {
          authProvider: { token: async () => started.state.accessToken },
        })
      );
      try {
        // ~320 KiB across 80 rows (< maxRows=200 and < 512 KiB MCP cap) must page via fetch() and return truncated: false.
        const pagedRes = await mcpClient.callTool({
          name: 'lingua_run_sql_readonly',
          arguments: {
            connection: 'Paged SQLite',
            sql: 'SELECT id, payload FROM big ORDER BY id',
            maxRows: 200,
          },
        });
        expect(pagedRes.isError).not.toBe(true);
        expect(pagedRes.structuredContent).toMatchObject({
          target: 'Paged SQLite',
          engine: 'sqlite',
          rowCount: 80,
          truncated: false,
        });

        // SQLite pragma_* introspection must be blocked (unquoted, double-quoted, backtick, bracketed,
        // single-quoted table/TVF names, non-nested block comment, and lone-CR line comment).
        const loneCrPragmaSql =
          "SELECT 1 -- a\r '\n, (SELECT name FROM pragma_database_list) AS db_name -- '";
        const singleQuotedPragmaQueries = [
          "SELECT * FROM 'pragma_database_list'",
          "SELECT * FROM main.'pragma_database_list'",
          "SELECT * FROM 'pragma_table_info'('sqlite_master')",
          "SELECT 1 FROM (SELECT 1) NATURAL JOIN 'pragma_database_list'",
        ];
        // Confirm real SQLite executes the lone-CR and single-quoted pragma_* payloads if unblocked.
        const probeDb = new DatabaseSync(':memory:');
        try {
          const probeRows = probeDb.prepare(loneCrPragmaSql).all() as Array<Record<string, unknown>>;
          expect(probeRows[0]?.db_name).toBe('main');
          for (const q of singleQuotedPragmaQueries) {
            expect(probeDb.prepare(q).all().length, q).toBeGreaterThan(0);
          }
        } finally {
          probeDb.close();
        }
        for (const pragmaSql of [
          'SELECT * FROM pragma_database_list',
          'SELECT * FROM "pragma_database_list"',
          'SELECT * FROM `pragma_database_list`',
          'SELECT * FROM [pragma_database_list]',
          "SELECT 'pragma_foo''bar' AS x",
          'SELECT * FROM /* /* */ pragma_database_list',
          loneCrPragmaSql,
          ...singleQuotedPragmaQueries,
        ]) {
          const pragmaRes = await mcpClient.callTool({
            name: 'lingua_run_sql_readonly',
            arguments: { connection: 'Paged SQLite', sql: pragmaSql },
          });
          expect(pragmaRes.isError, pragmaSql).toBe(true);
        }

        // Known host path prefixes in SQLite cells must be redacted while preserving valid paths like /api/users.
        const escapedDbPath = dbFile.replace(/'/g, "''");
        const redactRes = await mcpClient.callTool({
          name: 'lingua_run_sql_readonly',
          arguments: {
            connection: 'Paged SQLite',
            sql: `SELECT '${escapedDbPath}' AS host_path, '/api/users' AS route`,
          },
        });
        expect(redactRes.isError).not.toBe(true);
        expect(redactRes.structuredContent).toMatchObject({
          redacted: true,
          rowCount: 1,
        });
        expect(JSON.stringify(redactRes.structuredContent)).not.toContain(projectRoot);
        expect(JSON.stringify(redactRes.structuredContent)).toContain('/api/users');
      } finally {
        await mcpClient.close();
      }
      await stopLocalMcpServer(91);
    } finally {
      await supervisor.close();
      await host.dispose();
    }
  });

  it('prevents silent pre-approval enumeration of saved connection names and engine dialects', async () => {
    const { rootId } = mintRootCapability(projectRoot);
    const catalogSpy = vi.fn().mockResolvedValue({
      connections: [
        {
          version: 1,
          id: 'pg-enum',
          name: 'secret-pg',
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
          id: 'duck-enum',
          name: 'secret-duck',
          engine: 'duckdb',
          path: path.join(projectRoot, 'enum.duckdb'),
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
    });
    const fakeDbService = {
      catalog: catalogSpy,
      execute: vi.fn(),
      fetch: vi.fn(),
      cancel: vi.fn(),
      closeRun: vi.fn(),
    } as unknown as SqlDbService;

    const approvalRequests: LocalMcpApprovalRequest[] = [];
    const started = await startLocalMcpServer({
      rootId,
      ownerId: 92,
      appVersion: '2.8.0-test',
      acknowledged: true,
      capabilities: { verifyCapsule: false, runSqlReadonly: true },
      isOwnerAlive: () => true,
      onStateChanged: vi.fn(),
      onApprovalRequest: (req) => {
        approvalRequests.push(req);
        respondLocalMcpApproval(92, req.requestId, false);
      },
      onApprovalCancelled: vi.fn(),
      getSqlDbService: () => fakeDbService,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const client = new Client({ name: 'enum-client', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(started.state.endpoint), {
        authProvider: { token: async () => started.state.accessToken },
      })
    );
    try {
      // Invalid SQL must produce identical errors for existing and nonexistent connections without touching catalog().
      const existingInvalid = await client.callTool({
        name: 'lingua_run_sql_readonly',
        arguments: { connection: 'secret-pg', sql: 'DROP TABLE x' },
      });
      const missingInvalid = await client.callTool({
        name: 'lingua_run_sql_readonly',
        arguments: { connection: 'does-not-exist', sql: 'DROP TABLE x' },
      });
      expect(existingInvalid.isError).toBe(true);
      expect(missingInvalid.isError).toBe(true);
      expect(existingInvalid.content).toEqual(missingInvalid.content);
      expect(catalogSpy).not.toHaveBeenCalled();
      expect(approvalRequests).toHaveLength(0);

      // Dialect probes must not leak existence or engine before approval (all reach approval and deny identically).
      const probeResults = [];
      for (const probe of [
        { connection: 'secret-duck', sql: 'SELECT * FROM duckdb_settings()' },
        { connection: 'secret-pg', sql: 'SELECT * FROM duckdb_settings()' },
        { connection: 'does-not-exist', sql: 'SELECT * FROM duckdb_settings()' },
        { connection: 'secret-pg', sql: 'VALUES (1)' },
        { connection: 'does-not-exist', sql: 'SELECT @x := 1' },
      ]) {
        probeResults.push(
          await client.callTool({ name: 'lingua_run_sql_readonly', arguments: probe })
        );
      }
      expect(catalogSpy).not.toHaveBeenCalled();
      expect(approvalRequests).toHaveLength(5);
      for (const res of probeResults) {
        expect(res.isError).toBe(true);
        expect(res.structuredContent).toMatchObject({
          ok: false,
          denied: true,
          reason: 'user-denied',
        });
      }
    } finally {
      await client.close();
    }
    await stopLocalMcpServer(92);
  });

  it('rechecks signal.aborted immediately after awaiting catalog() and local.connect()', async () => {
    // 1) Abort while awaiting db.catalog() must prevent db.execute() from starting.
    const dbController = new AbortController();
    const executeSpy = vi.fn();
    const fakeDb = {
      catalog: vi.fn(async () => {
        dbController.abort();
        return {
          connections: [
            {
              version: 1,
              id: 'pg-abort',
              name: 'pg-abort',
              engine: 'postgres',
              host: 'db.internal',
              readOnly: true,
              passwordMode: 'none',
              hasPassword: false,
              createdAt: '',
              updatedAt: '',
            },
          ],
          adhoc: [],
          used: 1,
          limit: null,
          vault: 'os-keychain',
        };
      }),
      execute: executeSpy,
      fetch: vi.fn(),
      cancel: vi.fn(),
      closeRun: vi.fn(),
    } as unknown as SqlDbService;

    const preparedDb = await prepareLocalMcpSql({
      sql: 'SELECT 1',
      connection: 'pg-abort',
      maxRows: 10,
      timeoutMs: 5_000,
      ownerId: 1,
      sqlDbService: fakeDb,
      sqlLocalService: null,
    });
    expect(preparedDb.ok).toBe(true);
    if (preparedDb.ok) {
      const dbResult = await executeLocalMcpSql({
        plan: preparedDb.plan,
        ownerId: 1,
        signal: dbController.signal,
        remainingMs: () => 5_000,
        sqlDbService: fakeDb,
        sqlLocalService: null,
        localPrefixes: [],
      });
      expect(dbResult.ok).toBe(false);
      expect(executeSpy).not.toHaveBeenCalled();
    }

    // 2) Abort while awaiting local.connect() must prevent local.stream() and still close the connection.
    const localController = new AbortController();
    const streamSpy = vi.fn();
    const closeConnectionSpy = vi.fn().mockResolvedValue({ ok: true, value: null });
    const fakeLocal = {
      mountedFolder: () => null,
      activeEngineId: () => 'eng-abort',
      connect: vi.fn(async () => {
        localController.abort();
        return { ok: true as const, value: 'conn-abort-1' };
      }),
      stream: streamSpy,
      next: vi.fn(),
      cancel: vi.fn(),
      closeConnection: closeConnectionSpy,
    } as unknown as SqlLocalService;

    const preparedLocal = await prepareLocalMcpSql({
      sql: 'SELECT 1',
      maxRows: 10,
      timeoutMs: 5_000,
      ownerId: 1,
      sqlDbService: null,
      sqlLocalService: fakeLocal,
    });
    expect(preparedLocal.ok).toBe(true);
    if (preparedLocal.ok) {
      const localResult = await executeLocalMcpSql({
        plan: preparedLocal.plan,
        ownerId: 1,
        signal: localController.signal,
        remainingMs: () => 5_000,
        sqlDbService: null,
        sqlLocalService: fakeLocal,
        localPrefixes: [],
      });
      expect(localResult.ok).toBe(false);
      expect(streamSpy).not.toHaveBeenCalled();
      expect(closeConnectionSpy).toHaveBeenCalledWith(1, 'conn-abort-1');
    }
  });

  it('rechecks signal.aborted immediately after awaiting db.fetch() and local.next()', async () => {
    // 1) Abort while awaiting db.fetch() that finishes (done: true) or hits rowCap must return cancelled.
    for (const fetchResult of [
      { rows: [{ x: 2 }], done: true },
      { rows: [{ x: 2 }, { x: 3 }], done: false },
    ]) {
      const dbController = new AbortController();
      const closeRunSpy = vi.fn().mockResolvedValue(undefined);
      const fakeDb = {
        catalog: vi.fn().mockResolvedValue({
          connections: [
            {
              version: 1,
              id: 'pg-fetch-abort',
              name: 'pg-fetch-abort',
              engine: 'postgres',
              host: 'db.internal',
              readOnly: true,
              passwordMode: 'none',
              hasPassword: false,
              createdAt: '',
              updatedAt: '',
            },
          ],
          adhoc: [],
          used: 1,
          limit: null,
          vault: 'os-keychain',
        }),
        execute: vi.fn().mockResolvedValue({
          status: 'success',
          columns: [{ name: 'x', type: 'INT' }],
          rows: [{ x: 1 }],
          hasMore: true,
        }),
        fetch: vi.fn(async () => {
          dbController.abort();
          return fetchResult;
        }),
        cancel: vi.fn().mockResolvedValue(undefined),
        closeRun: closeRunSpy,
      } as unknown as SqlDbService;

      const preparedDb = await prepareLocalMcpSql({
        sql: 'SELECT x FROM t',
        connection: 'pg-fetch-abort',
        maxRows: 2,
        timeoutMs: 5_000,
        ownerId: 1,
        sqlDbService: fakeDb,
        sqlLocalService: null,
      });
      expect(preparedDb.ok).toBe(true);
      if (preparedDb.ok) {
        const result = await executeLocalMcpSql({
          plan: preparedDb.plan,
          ownerId: 1,
          signal: dbController.signal,
          remainingMs: () => 5_000,
          sqlDbService: fakeDb,
          sqlLocalService: null,
          localPrefixes: [],
        });
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.message).toContain('cancelled');
        expect(closeRunSpy).toHaveBeenCalledTimes(1);
      }
    }

    // 2) Abort while awaiting local.next() that returns null (EOF) or hits rowCap must return cancelled.
    for (const nextValue of [null, [{ x: 1 }, { x: 2 }, { x: 3 }]]) {
      const localController = new AbortController();
      const closeConnectionSpy = vi.fn().mockResolvedValue({ ok: true, value: null });
      const fakeLocal = {
        mountedFolder: () => null,
        activeEngineId: () => 'eng-next-abort',
        connect: vi.fn().mockResolvedValue({ ok: true as const, value: 'conn-next-abort' }),
        stream: vi.fn().mockResolvedValue({
          ok: true as const,
          value: { streamId: 'stream-next-abort', columns: [{ name: 'x', type: 'INT' }] },
        }),
        next: vi.fn(async () => {
          localController.abort();
          return { ok: true as const, value: nextValue };
        }),
        cancel: vi.fn().mockResolvedValue({ ok: true, value: null }),
        closeConnection: closeConnectionSpy,
      } as unknown as SqlLocalService;

      const preparedLocal = await prepareLocalMcpSql({
        sql: 'SELECT x FROM t',
        maxRows: 2,
        timeoutMs: 5_000,
        ownerId: 1,
        sqlDbService: null,
        sqlLocalService: fakeLocal,
      });
      expect(preparedLocal.ok).toBe(true);
      if (preparedLocal.ok) {
        const result = await executeLocalMcpSql({
          plan: preparedLocal.plan,
          ownerId: 1,
          signal: localController.signal,
          remainingMs: () => 5_000,
          sqlDbService: null,
          sqlLocalService: fakeLocal,
          localPrefixes: [],
        });
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.message).toContain('cancelled');
        expect(closeConnectionSpy).toHaveBeenCalledWith(1, 'conn-next-abort');
      }
    }
  });
});
