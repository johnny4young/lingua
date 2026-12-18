#!/usr/bin/env node
// Drive the local MCP workbench tools through a real Electron main/preload/renderer seam.
// Pass --keep-alive <file> to leave Lingua running and write the connection there, so an
// AI client can be pointed at the seeded workbench.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { _electron } from 'playwright';
import { isolatedCredentialStoreArgs } from './lib/electronLaunchArgs.mjs';

const { values } = parseArgs({ options: { 'keep-alive': { type: 'string' } } });
const keepAlivePath = values['keep-alive'] ? path.resolve(values['keep-alive']) : null;
const root = process.cwd();

async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      if (!address || typeof address === 'string') {
        probe.close(() => reject(new Error('Could not determine free loopback port')));
        return;
      }
      probe.close(err => (err ? reject(err) : resolve(address.port)));
    });
  });
}

const port = await getFreePort();
const url = `http://127.0.0.1:${port}`;
// Project capabilities reject OS temp paths, so the fixture lives under the repo.
const fixture = await mkdtemp(path.join(process.env.LINGUA_SMOKE_FIXTURE_DIR ?? root, '.tmp-lingua-mcp-workbench-'));
const profile = await mkdtemp(path.join(os.tmpdir(), 'lingua-mcp-workbench-profile-'));
const sessionFile = path.join(profile, 'local-mcp-session.json');
// A fresh value per run that only redaction or withholding can keep inside main.
const SECRET = `fixture-${randomUUID()}`;
const STDIN = `sku,quantity,unit_price\nMUG-01,−2,12.50\nMUG-01,"1,200",12.50\n# password=${SECRET}\n`;
let server;
let app;
let bridge;
let keepAliveWritten = false;
let cleanedUp = false;
let waitingKeepAlive = false;
const openClients = new Set();
const errors = [];

async function cleanup() {
  if (cleanedUp) return;
  cleanedUp = true;
  await Promise.all([...openClients].map(client => client.close().catch(() => {})));
  openClients.clear();
  if (bridge && bridge.exitCode === null && bridge.signalCode === null) {
    bridge.kill('SIGTERM');
    await new Promise(resolve => {
      const timer = setTimeout(() => {
        if (bridge.exitCode === null && bridge.signalCode === null) {
          bridge.kill('SIGKILL');
        }
        resolve();
      }, 2_000);
      timer.unref?.();
      bridge.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  await app?.close().catch(() => {});
  if (server && server.exitCode === null && server.signalCode === null) {
    server.kill('SIGTERM');
    await new Promise(resolve => {
      const timer = setTimeout(() => {
        if (server.exitCode === null && server.signalCode === null) {
          server.kill('SIGKILL');
        }
        resolve();
      }, 5_000);
      timer.unref?.();
      server.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  if (keepAlivePath && keepAliveWritten) {
    await rm(keepAlivePath, { force: true }).catch(() => {});
  }
  await rm(fixture, { recursive: true, force: true }).catch(() => {});
  await rm(profile, { recursive: true, force: true }).catch(() => {});
}

const onEarlySignal = () => {
  if (waitingKeepAlive) return;
  void cleanup().finally(() => process.exit(130));
};
process.once('SIGINT', onEarlySignal);
process.once('SIGTERM', onEarlySignal);

async function connect(state) {
  const client = new Client({ name: 'lingua-workbench-smoke', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(state.endpoint), {
      authProvider: { token: async () => state.accessToken },
    })
  );
  openClients.add(client);
  return client;
}

const read = result => JSON.parse(result.content[0].text);

try {
  await writeFile(
    path.join(fixture, 'parse_orders.py'),
    [
      'import sys',
      '',
      'total = 0.0',
      'for raw in sys.stdin:',
      '    if raw.startswith(("sku,", "#")):',
      '        continue',
      '    sku, quantity, price = raw.strip().split(",")',
      '    total += int(quantity) * float(price)',
      'print(f"TOTAL {total:.2f}")',
      '',
    ].join('\n')
  );
  await writeFile(path.join(fixture, '.env'), `API_TOKEN=${SECRET}\n`);

  server = spawn(
    process.execPath,
    ['node_modules/vite/bin/vite.js', '--config', 'vite.renderer.config.mts', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    { cwd: root, stdio: ['ignore', 'ignore', 'pipe'] }
  );
  server.stderr.on('data', chunk => process.stderr.write(chunk));
  let ready = false;
  for (let attempt = 0; attempt < 150 && !ready; attempt += 1) {
    if (server.exitCode !== null) throw new Error('Renderer server exited');
    ready = await fetch(url).then(response => response.ok, () => false);
    if (!ready) await new Promise(resolve => setTimeout(resolve, 200));
  }
  assert(ready, 'Renderer server ready');

  app = await _electron.launch({
    executablePath: createRequire(import.meta.url)('electron'),
    args: [...isolatedCredentialStoreArgs(), root],
    cwd: root,
    env: {
      ...process.env,
      LINGUA_SMOKE_USER_DATA_DIR: profile,
      LINGUA_RENDERER_URL: url,
      LINGUA_LOCAL_MCP_SESSION_FILE: sessionFile,
      ELECTRON_RUN_AS_NODE: undefined,
    },
    timeout: 60_000,
  });
  const page = await app.firstWindow();
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => message.type() === 'error' && errors.push(message.text()));
  await page.locator('[data-testid="app-chrome"]').waitFor({ timeout: 120_000 });
  await app.evaluate(({ dialog }, selected) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selected] });
    dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false });
  }, fixture);

  const seeded = await page.evaluate(
    async ({ fixture, stdin, secret }) => {
      const { useSettingsStore } = await import('/src/renderer/stores/settingsStore.ts');
      useSettingsStore.setState({
        suppressTourAutoStart: true,
        hasCompletedOnboardingFirstRun: true,
        telemetryConsent: 'declined',
        restoreSessionMode: 'never',
        nativeExecutionAcknowledged: true,
      });
      await window.lingua.fs.selectDirectory();
      const { useProjectStore } = await import('/src/renderer/stores/projectStore.ts');
      await useProjectStore.getState().openProject(fixture);
      const rootId = useProjectStore.getState().currentProject.rootId;
      const { useEditorStore } = await import('/src/renderer/stores/editorStore.ts');
      await useEditorStore.getState().openFile(rootId, '.env', '.env', 'plaintext');
      await useEditorStore.getState().openFile(rootId, 'parse_orders.py', 'parse_orders.py', 'python');
      const tab = useEditorStore.getState().tabs.find(candidate => candidate.relativePath === 'parse_orders.py');
      useEditorStore.setState(state => ({
        activeTabId: tab.id,
        tabs: state.tabs.map(candidate =>
          candidate.id === tab.id
            ? {
                ...candidate,
                inputSets: [{ id: 'march', name: 'March export', stdin, args: ['--password', secret] }],
                activeInputSetId: 'march',
                stdinBuffer: stdin,
                inputArgs: ['--password', secret],
              }
            : candidate
        ),
      }));
      const { runActiveTab } = await import('/src/renderer/runtime/manualRunController.ts');
      await runActiveTab(() => {});
      const { useResultStore } = await import('/src/renderer/stores/resultStore.ts');
      for (let attempt = 0; attempt < 300 && !useResultStore.getState().tabRuns[tab.id]; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      return { rootId, run: useResultStore.getState().tabRuns[tab.id]?.runs.at(-1)?.kind };
    },
    { fixture, stdin: STDIN, secret: SECRET }
  );
  assert.equal(seeded.run, 'error', 'The seeded run fails on the March input');

  // Without the second opt-in the workbench tools are not registered.
  const plain = await page.evaluate(rootId => window.lingua.localMcp.start(rootId, { readOnlySourceAccess: true }), seeded.rootId);
  assert(plain.ok, 'Server starts with read access only');
  assert(!plain.state.tools.includes('lingua_workbench'));
  const plainClient = await connect(plain.state);
  const plainTools = (await plainClient.listTools()).tools.map(tool => tool.name);
  assert(!plainTools.includes('lingua_read_tab'), 'No workbench tool without the opt-in');
  await plainClient.close();
  openClients.delete(plainClient);
  await page.evaluate(() => window.lingua.localMcp.stop());

  const started = await page.evaluate(
    rootId => window.lingua.localMcp.start(rootId, { readOnlySourceAccess: true, shareWorkbench: true }),
    seeded.rootId
  );
  assert(started.ok, 'Server starts with workbench sharing');
  const client = await connect(started.state);
  if (process.platform !== 'win32') {
    const sessionStat = await lstat(sessionFile);
    assert.equal(sessionStat.mode & 0o777, 0o600, 'Session descriptor stays user-only (0600)');
  }
  const caps = spawnSync(
    process.execPath,
    ['dist/cli/lingua.cjs', 'capabilities', '--json'],
    { cwd: root, env: { ...process.env, LINGUA_LOCAL_MCP_SESSION_FILE: sessionFile }, encoding: 'utf8' }
  );
  assert.equal(caps.status, 0, `capabilities exits 0: ${caps.stderr}`);
  assert(!caps.stdout.includes(started.state.accessToken), 'capabilities never prints session token');
  assert(!caps.stderr.includes(started.state.accessToken), 'capabilities stderr never prints session token');
  assert.equal(JSON.parse(caps.stdout).desktopMcp.available, true);

  const { tabs } = read(await client.callTool({ name: 'lingua_workbench', arguments: {} }));
  const script = tabs.find(tab => tab.file === 'parse_orders.py');
  const secretTab = tabs.find(tab => tab.title === '.env');
  assert.equal(script?.lastRun?.status, 'error');
  assert.equal(secretTab?.withheld, 'sensitive-path');
  assert.equal(secretTab?.lastRun, undefined);

  const activeRaw = await client.callTool({ name: 'lingua_read_tab', arguments: {} });
  const activeText = activeRaw.content[0].text;
  assert(!activeText.startsWith('{\n  '), 'Tool responses use compact JSON');
  const active = JSON.parse(activeText);
  assert.equal(active.schemaVersion, 1);
  assert.equal(typeof active.redaction?.version, 'string');
  assert(active.redaction.count > 0, 'Redactions are tracked in envelope');
  assert(Array.isArray(active.untrusted), 'Untrusted fields list is present');
  assert.equal(active.truncated, false);
  assert.equal(active.tab.file, 'parse_orders.py');
  assert.match(active.tab.content, /int\(quantity\)/u);
  assert.match(active.tab.input.stdin, /MUG-01,−2,12\.50/u);
  assert.equal(active.tab.input.inputSet, 'March export');
  assert.deepEqual(active.tab.input.args, ['--password', '<redacted>']);
  assert.match(active.tab.run.error.message, /ValueError/u);
  assert(active.redactions > 0, 'Redactions are counted');

  const slicedRaw = await client.callTool({ name: 'lingua_read_tab', arguments: { sections: ['run', 'input'] } });
  const slicedText = slicedRaw.content[0].text;
  const sliced = JSON.parse(slicedText);
  assert.equal(sliced.tab.content, undefined);
  assert.match(sliced.tab.run.error.message, /ValueError/u);
  assert.match(sliced.tab.input.stdin, /MUG-01,−2,12\.50/u);
  assert(slicedText.length < activeText.length, 'Section filter shrinks payload');

  const lineSliced = read(await client.callTool({ name: 'lingua_read_tab', arguments: { startLine: 1, endLine: 3 } }));
  assert.deepEqual(lineSliced.tab.contentRange, { startLine: 1, endLine: 3, totalLines: 10 });
  assert.equal(lineSliced.tab.content.split('\n').length, 3);

  const invalidSlice = await client.callTool({ name: 'lingua_read_tab', arguments: { startLine: 5, endLine: 2 } });
  assert.equal(invalidSlice.isError, true);

  const envTab = read(await client.callTool({ name: 'lingua_read_tab', arguments: { tabId: secretTab.id } }));
  assert.equal(envTab.tab.withheld, 'sensitive-path');
  assert.equal(envTab.tab.content, undefined);

  const missing = await client.callTool({ name: 'lingua_read_tab', arguments: { tabId: 'no-such-tab' } });
  assert.equal(missing.isError, true);

  const everything = JSON.stringify([tabs, active, sliced, lineSliced, envTab]);
  assert(!everything.includes(SECRET), 'No secret leaves main');
  assert(!everything.includes(seeded.rootId), 'No rootId leaves main');
  const hostCandidates = [
    fixture,
    await realpath(fixture).catch(() => fixture),
    os.homedir(),
    await realpath(os.homedir()).catch(() => os.homedir()),
  ].filter(candidate => candidate.length > 2);
  for (const hostPath of hostCandidates) {
    const jsonEscaped = JSON.stringify(hostPath).slice(1, -1);
    const posix = hostPath.replace(/\\/g, '/');
    for (const needle of [hostPath, jsonEscaped, posix]) {
      assert(!everything.includes(needle), `No host path leaves main (${needle})`);
    }
  }
  await client.close();
  openClients.delete(client);

  // Verify the single-config stdio bridge (`lingua mcp`) forwards requests and reconnects across port/token rotation.
  bridge = spawn(
    process.execPath,
    ['dist/cli/lingua.cjs', 'mcp', '--session-file', sessionFile],
    { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] }
  );
  let bridgeBuf = '';
  let bridgeStderr = '';
  const bridgeMessages = [];
  const bridgeWaiters = new Set();
  const rejectAllBridgeWaiters = err => {
    for (const waiter of [...bridgeWaiters]) {
      bridgeWaiters.delete(waiter);
      waiter.reject(err);
    }
  };
  bridge.stderr.setEncoding('utf8');
  bridge.stderr.on('data', chunk => {
    bridgeStderr = (bridgeStderr + chunk).slice(-8_192);
  });
  bridge.on('error', err => rejectAllBridgeWaiters(err));
  bridge.on('exit', (code, signal) => {
    rejectAllBridgeWaiters(new Error(`Bridge exited early (code=${code}, signal=${signal}): ${bridgeStderr}`));
  });
  bridge.stdout.setEncoding('utf8');
  bridge.stdout.on('data', chunk => {
    bridgeBuf += chunk;
    let nl = bridgeBuf.indexOf('\n');
    while (nl !== -1) {
      const line = bridgeBuf.slice(0, nl).trim();
      bridgeBuf = bridgeBuf.slice(nl + 1);
      if (line.length > 0) {
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch (err) {
          rejectAllBridgeWaiters(
            new Error(`Invalid JSON from bridge stdout (${err.message}): ${line.slice(0, 200)} | stderr=${bridgeStderr}`)
          );
          return;
        }
        let matched = false;
        for (const waiter of [...bridgeWaiters]) {
          if (parsed.id === waiter.targetId) {
            bridgeWaiters.delete(waiter);
            waiter.resolve(parsed);
            matched = true;
            break;
          }
        }
        if (!matched && parsed.id !== undefined) {
          bridgeMessages.push(parsed);
        }
      }
      nl = bridgeBuf.indexOf('\n');
    }
  });
  const nextBridgeMsg = targetId =>
    new Promise((resolve, reject) => {
      const hitIdx = bridgeMessages.findIndex(msg => msg.id === targetId);
      if (hitIdx !== -1) {
        resolve(bridgeMessages.splice(hitIdx, 1)[0]);
        return;
      }
      const waiter = {
        targetId,
        resolve: msg => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: err => {
          clearTimeout(timer);
          reject(err);
        },
      };
      const timer = setTimeout(() => {
        bridgeWaiters.delete(waiter);
        reject(new Error(`Timed out waiting for bridge message ${targetId} (stderr=${bridgeStderr})`));
      }, 15_000);
      bridgeWaiters.add(waiter);
    });

  bridge.stdin.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 101,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'smoke-bridge', version: '1.0' } },
    })}\n`
  );
  const initResp = await nextBridgeMsg(101);
  assert(!initResp.error, `bridge initialize succeeded: ${JSON.stringify(initResp.error)}`);
  assert.equal(initResp.result.serverInfo.name, 'lingua-local');
  bridge.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  bridge.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 102, method: 'tools/call', params: { name: 'lingua_tests', arguments: {} } })}\n`);
  const testsResp = await nextBridgeMsg(102);
  assert(!testsResp.error && !testsResp.result?.isError, `lingua_tests succeeded: ${JSON.stringify(testsResp)}`);
  assert.equal(JSON.parse(testsResp.result.content[0].text).schemaVersion, 1);

  // Rotate Desktop MCP port + token without restarting `lingua mcp`.
  await page.evaluate(() => window.lingua.localMcp.stop());
  await assert.rejects(lstat(sessionFile), { code: 'ENOENT' }, 'Stopping server deletes session descriptor');
  const restarted = await page.evaluate(
    rootId => window.lingua.localMcp.start(rootId, { readOnlySourceAccess: true, shareWorkbench: true }),
    seeded.rootId
  );
  assert(restarted.ok && restarted.state.accessToken !== started.state.accessToken, 'Restart rotates token');
  bridge.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 103, method: 'tools/call', params: { name: 'lingua_workbench', arguments: {} } })}\n`);
  const wbAfterRotate = await nextBridgeMsg(103);
  assert(!wbAfterRotate.error && !wbAfterRotate.result?.isError, `lingua_workbench succeeded after rotate: ${JSON.stringify(wbAfterRotate)}`);
  assert(JSON.parse(wbAfterRotate.result.content[0].text).tabs.length >= 2, 'Same bridge process survives port/token rotation');
  bridge.stdin.end();
  if (bridge.exitCode === null && bridge.signalCode === null) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Bridge did not exit on stdin EOF: ${bridgeStderr}`)), 5_000);
      bridge.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  assert.equal(bridge.exitCode, 0, `Bridge exits cleanly on EOF (stderr=${bridgeStderr})`);
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify(
      {
        tabs: tabs.length,
        redactions: active.redactions,
        fullBytes: Buffer.byteLength(activeText),
        slicedBytes: Buffer.byteLength(slicedText),
        rendererErrors: errors.length,
      },
      null,
      2
    )
  );

  if (keepAlivePath) {
    await rm(keepAlivePath, { force: true }).catch(() => {});
    await writeFile(
      keepAlivePath,
      JSON.stringify({ endpoint: started.state.endpoint, token: started.state.accessToken, project: fixture }, null, 2),
      { mode: 0o600 }
    );
    await chmod(keepAlivePath, 0o600);
    keepAliveWritten = true;
    console.log(`Lingua is running with the seeded workbench; connection written to ${keepAlivePath} (0600). Press Ctrl+C to stop.`);
    waitingKeepAlive = true;
    await new Promise(resolve => {
      process.once('SIGINT', resolve);
      process.once('SIGTERM', resolve);
    });
  }
} finally {
  process.removeListener('SIGINT', onEarlySignal);
  process.removeListener('SIGTERM', onEarlySignal);
  await cleanup();
}
