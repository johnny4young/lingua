#!/usr/bin/env node
// Packaged desktop smoke for opt-in Local MCP execution tools (lingua_verify_capsule & lingua_run_sql_readonly).
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createHash } from 'node:crypto';
import { _electron } from 'playwright';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { isolatedCredentialStoreArgs } from './lib/electronLaunchArgs.mjs';
import { selectPackagedMacArtifact } from './lib/packagedMacArtifact.mjs';

const root = process.cwd();
const packagedArgIndex = process.argv.indexOf('--against-packaged');
const packagedDir =
  packagedArgIndex >= 0 ? (process.argv[packagedArgIndex + 1] ?? 'out-builder') : null;

async function resolveExecutable() {
  if (packagedDir) {
    const resolvedDir = path.resolve(root, packagedDir);
    if (process.platform === 'darwin') {
      const artifact = await selectPackagedMacArtifact(resolvedDir);
      return { executablePath: artifact.executablePath, args: [...isolatedCredentialStoreArgs()] };
    }
    throw new Error(`Unsupported packaged platform: ${process.platform}`);
  }
  const electronBinary = createRequire(import.meta.url)('electron');
  return { executablePath: electronBinary, args: [...isolatedCredentialStoreArgs(), root] };
}

const fixtureParent = process.env.LINGUA_SMOKE_FIXTURE_DIR ?? root;
const fixture = await mkdtemp(path.join(fixtureParent, '.tmp-lingua-mcp-packaged-'));
const profile = await mkdtemp(path.join(os.tmpdir(), 'lingua-mcp-packaged-profile-'));

const source = 'console.log(21 * 2);';
const contentHash = createHash('sha256').update(source).digest('hex');
const capsule = {
  version: 1,
  capsuleId: '00000000-0000-4000-8000-000000000001',
  createdAt: '2026-08-01T12:00:00.000Z',
  appVersion: '2.8.0',
  tab: { name: 'math.js', language: 'javascript', runtimeMode: 'worker', workflowMode: 'run' },
  source: { content: source, contentHash },
  input: {},
  result: {
    status: 'success',
    durationMs: 4,
    stdout: '42\n',
    lineResults: [{ line: 1, value: '42', type: 'log' }],
    richOutputs: [{ kind: 'primitive', type: 'number', repr: '42', origin: { line: 1 } }],
  },
  environment: { platform: 'desktop', runner: 'javascript', runtime: 'web-worker' },
  privacy: { redactionVersion: '1', omittedFields: [] },
};

let app;
let client;
const errors = [];

try {
  await mkdir(path.join(fixture, 'capsules'), { recursive: true });
  await writeFile(
    path.join(fixture, 'capsules', 'math.capsule.json'),
    JSON.stringify(capsule, null, 2),
    'utf8'
  );

  const launch = await resolveExecutable();
  app = await _electron.launch({
    executablePath: launch.executablePath,
    args: launch.args,
    cwd: root,
    env: {
      ...process.env,
      LINGUA_SMOKE_USER_DATA_DIR: profile,
      ELECTRON_RUN_AS_NODE: undefined,
    },
    timeout: 60_000,
  });

  const page = await app.firstWindow();
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  await page.locator('[data-testid="app-chrome"]').waitFor({ timeout: 60_000 });

  await app.evaluate(({ dialog }, selectedPath) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selectedPath] });
  }, fixture);

  const started = await page.evaluate(async () => {
    const selected = await window.lingua.fs.selectDirectory();
    if (selected.canceled) throw new Error('Directory selection canceled');
    const localReply = await window.lingua.sqlLocal?.open(false);
    if (!localReply?.ok) throw new Error(`Local DuckDB open failed: ${localReply?.error?.message}`);
    const res = await window.lingua.localMcp?.start(
      selected.rootId,
      { readOnlySourceAccess: true },
      { verifyCapsule: true, runSqlReadonly: true }
    );
    if (!res?.ok) throw new Error(`Local MCP start failed: ${res?.reason}`);
    return res.state;
  });

  client = new Client({ name: 'packaged-smoke', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(started.endpoint), {
      authProvider: { token: async () => started.accessToken },
    })
  );

  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name);
  assert(names.includes('lingua_verify_capsule'), 'lingua_verify_capsule registered');
  assert(names.includes('lingua_run_sql_readonly'), 'lingua_run_sql_readonly registered');

  // 1) Deny capsule call through the real in-app dialog.
  const deniedCapsulePromise = client.callTool({
    name: 'lingua_verify_capsule',
    arguments: { path: 'capsules/math.capsule.json' },
  });
  await page.getByTestId('local-mcp-approval-deny').waitFor({ timeout: 15_000 });
  await page.getByTestId('local-mcp-approval-deny').click();
  const deniedCapsule = await deniedCapsulePromise;
  assert.equal(deniedCapsule.isError, true);
  assert.equal(deniedCapsule.structuredContent?.reason, 'user-denied');

  // 2) Allow capsule verification and expect verdict: 'pass'.
  const allowedCapsulePromise = client.callTool({
    name: 'lingua_verify_capsule',
    arguments: { path: 'capsules/math.capsule.json' },
  });
  await page.getByTestId('local-mcp-approval-allow').waitFor({ timeout: 15_000 });
  await page.getByTestId('local-mcp-approval-allow').click();
  const allowedCapsule = await allowedCapsulePromise;
  assert.notEqual(allowedCapsule.isError, true);
  assert.equal(
    allowedCapsule.structuredContent?.verdict,
    'pass',
    `Expected pass, got: ${JSON.stringify(allowedCapsule.structuredContent)}`
  );

  // 3) Deny SQL call through the real in-app dialog.
  const deniedSqlPromise = client.callTool({
    name: 'lingua_run_sql_readonly',
    arguments: { sql: 'SELECT 42 AS answer' },
  });
  await page.getByTestId('local-mcp-approval-deny').waitFor({ timeout: 15_000 });
  await page.getByTestId('local-mcp-approval-deny').click();
  const deniedSql = await deniedSqlPromise;
  assert.equal(deniedSql.isError, true);
  assert.equal(deniedSql.structuredContent?.reason, 'user-denied');

  // 4) Allow SQL call against Local DuckDB and verify result.
  const allowedSqlPromise = client.callTool({
    name: 'lingua_run_sql_readonly',
    arguments: { sql: 'SELECT 42 AS answer' },
  });
  await page.getByTestId('local-mcp-approval-allow').waitFor({ timeout: 15_000 });
  await page.getByTestId('local-mcp-approval-allow').click();
  const allowedSql = await allowedSqlPromise;
  assert.notEqual(allowedSql.isError, true);
  assert.equal(allowedSql.structuredContent?.rowCount, 1);

  // 5) Stop server and verify endpoint closes cleanly.
  const stopped = await page.evaluate(() => window.lingua.localMcp?.stop());
  assert.equal(stopped?.status, 'stopped');
  assert.deepEqual(errors, [], `Renderer console errors: ${errors.join('; ')}`);

  console.log('[smoke-local-mcp-packaged] PASS: deny/allow/stop verified for capsule & SQL tools.');
} finally {
  await client?.close().catch(() => undefined);
  await app?.close().catch(() => undefined);
  await rm(fixture, { recursive: true, force: true }).catch(() => undefined);
  await rm(profile, { recursive: true, force: true }).catch(() => undefined);
}
