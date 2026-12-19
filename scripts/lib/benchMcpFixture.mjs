// Starts the real Local MCP server + 0600 session file against a benchmark
// work tree, backed by a static workbench.json fixture.

import { build } from 'esbuild';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(import.meta.url);

let cachedBundle = null;
let cachedBundleDir = null;

async function loadLocalMcpModule() {
  if (cachedBundle) return cachedBundle;
  cachedBundleDir = mkdtempSync(path.join(os.tmpdir(), 'lingua-bench-mcp-bundle-'));
  const outfile = path.join(cachedBundleDir, 'localMcpFixture.cjs');
  const entrySource = [
    `export { startLocalMcpServer, stopLocalMcpServer } from ${JSON.stringify(path.join(repoRoot, 'src/main/localMcp.ts'))};`,
    `export { mintRootCapability, clearRegistryForTests } from ${JSON.stringify(path.join(repoRoot, 'src/main/ipc/projectCapabilities.ts'))};`,
  ].join('\n');

  await build({
    stdin: { contents: entrySource, resolveDir: repoRoot, loader: 'ts' },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile,
    plugins: [
      {
        name: 'mock-electron',
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'mock-electron' }));
          pluginBuild.onLoad({ filter: /.*/, namespace: 'mock-electron' }, () => ({
            contents: 'module.exports = { app: { isPackaged: false } };',
            loader: 'js',
          }));
        },
      },
    ],
  });

  cachedBundle = require(outfile);
  return cachedBundle;
}

function hydrateRootId(value, rootId) {
  return JSON.parse(JSON.stringify(value).replaceAll('"__ROOT_ID__"', JSON.stringify(rootId)));
}

export function loadWorkbenchFixture(caseDir) {
  return JSON.parse(readFileSync(path.join(caseDir, 'workbench.json'), 'utf8'));
}

export async function startBenchMcpFixture({ caseDir, workDir, sessionFile }) {
  const mod = await loadLocalMcpModule();
  const rawFixture = loadWorkbenchFixture(caseDir);
  const { rootId } = mod.mintRootCapability(workDir);
  const fixture = hydrateRootId(rawFixture, rootId);
  const ownerId = 1;
  const tabs = Array.isArray(fixture.tabs) ? fixture.tabs : [];
  const tabDetails = Array.isArray(fixture.tabDetails) ? fixture.tabDetails : [];

  const result = await mod.startLocalMcpServer({
    rootId,
    ownerId,
    appVersion: 'bench',
    acknowledged: true,
    isOwnerAlive: () => true,
    onStateChanged: () => undefined,
    sessionFilePath: sessionFile,
    queryWorkbench: async request => {
      if (request.kind === 'tabs') {
        return {
          ok: true,
          tabs,
          ...(fixture.testsSummary ? { tests: fixture.testsSummary } : {}),
        };
      }
      if (request.kind === 'tab') {
        const match = request.tabId
          ? tabDetails.find(tab => tab.id === request.tabId)
          : tabDetails.find(tab => tab.active) ?? tabDetails[0];
        if (!match) return { ok: false, reason: 'no-tab' };
        return { ok: true, tab: match };
      }
      if (request.kind === 'tests') {
        if (!fixture.tests) return { ok: false, reason: 'unavailable' };
        return { ok: true, tests: fixture.tests };
      }
      return { ok: false, reason: 'unavailable' };
    },
  });

  if (!result.ok) {
    throw new Error(`Failed to start bench MCP fixture: ${result.reason}`);
  }

  const close = async () => {
    await mod.stopLocalMcpServer(ownerId).catch(() => undefined);
    mod.clearRegistryForTests();
  };
  // Without the descriptor the bridge answers in stopped mode and the run measures nothing.
  if (!existsSync(sessionFile)) {
    await close();
    throw new Error(`Bench MCP fixture did not write its session file at ${sessionFile}`);
  }

  return { sessionFile, endpoint: result.state.endpoint, close };
}

export function disposeBenchMcpBundle() {
  if (cachedBundleDir) {
    rmSync(cachedBundleDir, { recursive: true, force: true });
    cachedBundleDir = null;
    cachedBundle = null;
  }
}
