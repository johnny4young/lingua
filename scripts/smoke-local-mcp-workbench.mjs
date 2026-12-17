#!/usr/bin/env node
// Drive the local MCP workbench tools through a real Electron main/preload/renderer seam.
// Pass --keep-alive <file> to leave Lingua running and write the connection there, so an
// AI client can be pointed at the seeded workbench.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { _electron } from 'playwright';
import { isolatedCredentialStoreArgs } from './lib/electronLaunchArgs.mjs';

const { values } = parseArgs({ options: { 'keep-alive': { type: 'string' } } });
const root = process.cwd();
const url = 'http://127.0.0.1:5193';
// Project capabilities reject OS temp paths, so the fixture lives under the repo.
const fixture = await mkdtemp(path.join(process.env.LINGUA_SMOKE_FIXTURE_DIR ?? root, '.tmp-lingua-mcp-workbench-'));
const profile = await mkdtemp(path.join(os.tmpdir(), 'lingua-mcp-workbench-profile-'));
// A fresh value per run that only redaction or withholding can keep inside main.
const SECRET = `fixture-${randomUUID()}`;
const STDIN = `sku,quantity,unit_price\nMUG-01,3,12.50\nMUG-01,−2,12.50\n# password=${SECRET}\n`;
let server;
let app;
const errors = [];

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

async function connect(state) {
  const client = new Client({ name: 'lingua-workbench-smoke', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(state.endpoint), {
      authProvider: { token: async () => state.accessToken },
    })
  );
  return client;
}

const read = result => JSON.parse(result.content[0].text);

try {
  server = spawn(
    process.execPath,
    ['node_modules/vite/bin/vite.js', '--config', 'vite.renderer.config.mts', '--host', '127.0.0.1', '--port', '5193', '--strictPort'],
    { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }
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
    env: { ...process.env, LINGUA_SMOKE_USER_DATA_DIR: profile, LINGUA_RENDERER_URL: url, ELECTRON_RUN_AS_NODE: undefined },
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
            ? { ...candidate, inputSets: [{ id: 'march', name: 'March export', stdin, args: ['--password', secret] }], activeInputSetId: 'march', stdinBuffer: stdin }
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
  await page.evaluate(() => window.lingua.localMcp.stop());

  const started = await page.evaluate(
    rootId => window.lingua.localMcp.start(rootId, { readOnlySourceAccess: true, shareWorkbench: true }),
    seeded.rootId
  );
  assert(started.ok, 'Server starts with workbench sharing');
  const client = await connect(started.state);
  const { tabs } = read(await client.callTool({ name: 'lingua_workbench', arguments: {} }));
  const script = tabs.find(tab => tab.file === 'parse_orders.py');
  const secretTab = tabs.find(tab => tab.title === '.env');
  assert.equal(script?.lastRun?.status, 'error');
  assert.equal(secretTab?.withheld, 'sensitive-path');

  const active = read(await client.callTool({ name: 'lingua_read_tab', arguments: {} }));
  assert.equal(active.tab.file, 'parse_orders.py');
  assert.match(active.tab.content, /int\(quantity\)/u);
  assert.match(active.tab.input.stdin, /MUG-01,−2,12\.50/u);
  assert.equal(active.tab.input.inputSet, 'March export');
  assert.deepEqual(active.tab.input.args, ['--password', '<redacted>']);
  assert.match(active.tab.run.error.message, /ValueError/u);
  assert(active.redactions > 0, 'Redactions are counted');

  const envTab = read(await client.callTool({ name: 'lingua_read_tab', arguments: { tabId: secretTab.id } }));
  assert.equal(envTab.tab.withheld, 'sensitive-path');
  assert.equal(envTab.tab.content, undefined);

  const missing = await client.callTool({ name: 'lingua_read_tab', arguments: { tabId: 'no-such-tab' } });
  assert.equal(missing.isError, true);

  const everything = JSON.stringify([tabs, active, envTab]);
  assert(!everything.includes(SECRET), 'No secret leaves main');
  assert(!everything.includes(fixture), 'No absolute project path leaves main');
  assert(!everything.includes(seeded.rootId), 'No rootId leaves main');
  await client.close();
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ tabs: tabs.length, redactions: active.redactions, rendererErrors: errors.length }, null, 2));

  if (values['keep-alive']) {
    await writeFile(
      values['keep-alive'],
      JSON.stringify({ endpoint: started.state.endpoint, token: started.state.accessToken, project: fixture }, null, 2)
    );
    console.log(`Lingua is running with the seeded workbench; connection written to ${values['keep-alive']}. Press Ctrl+C to stop.`);
    await new Promise(resolve => {
      process.once('SIGINT', resolve);
      process.once('SIGTERM', resolve);
    });
  }
} finally {
  await app?.close().catch(() => {});
  if (server && server.exitCode === null && server.signalCode === null) {
    server.kill('SIGTERM');
    await new Promise(resolve => server.once('exit', resolve));
  }
  await rm(fixture, { recursive: true, force: true });
  await rm(profile, { recursive: true, force: true });
}
