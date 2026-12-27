#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const electronBinary = require('electron');

function resolveElectronAppPath(binaryPath) {
  // The `electron` package returns either the executable inside Electron.app or
  // a platform binary path. Walk upward first so macOS LaunchServices can open
  // the .app bundle; fall back to the package's historical four-level layout.
  let current = binaryPath;
  while (current !== path.dirname(current)) {
    if (path.basename(current).endsWith('.app')) {
      return current;
    }
    current = path.dirname(current);
  }

  return path.dirname(path.dirname(path.dirname(path.dirname(binaryPath))));
}

const electronAppPath = resolveElectronAppPath(electronBinary);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const viteBin = path.join(repoRoot, 'node_modules', 'vite', 'bin', 'vite.js');
const esbuildBin = path.join(repoRoot, 'node_modules', 'esbuild', 'bin', 'esbuild');
const builtMainPath = path.join(repoRoot, '.vite', 'build', 'main.js');
const builtPreloadPath = path.join(repoRoot, '.vite', 'build', 'preload.js');
const builtJsRunnerPreloadPath = path.join(repoRoot, '.vite', 'build', 'jsRunnerPreload.js');
const builtSqlHostPath = path.join(repoRoot, '.vite', 'build', 'sqlHost.js');
const builtSqlLocalPath = path.join(repoRoot, '.vite', 'build', 'sqlLocal.js');
const rendererConfigPath = path.join(repoRoot, 'vite.renderer.config.mts');
const defaultRendererUrl = 'http://localhost:5174';
const serverReadyTimeoutMs = 30_000;
const shutdownTimeoutMs = 5_000;

function parseArgs(argv) {
  const options = {
    rendererUrl: process.env.LINGUA_RENDERER_URL ?? null,
    syncMain: false,
    reuseServer: false,
    exitAfterMs: null,
    electronArgs: [],
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg) continue;

    if (arg === '--') {
      options.electronArgs = argv.slice(index + 1);
      break;
    }

    if (arg === '--sync-main') {
      options.syncMain = true;
      continue;
    }

    if (arg === '--reuse-server') {
      options.reuseServer = true;
      continue;
    }

    if (arg.startsWith('--renderer-url=')) {
      options.rendererUrl = arg.slice('--renderer-url='.length);
      continue;
    }

    if (arg === '--renderer-url') {
      options.rendererUrl = argv[index + 1] ?? null;
      index += 1;
      continue;
    }

    if (arg.startsWith('--exit-after-ms=')) {
      options.exitAfterMs = Number.parseInt(arg.slice('--exit-after-ms='.length), 10);
      continue;
    }

    if (arg === '--exit-after-ms') {
      options.exitAfterMs = Number.parseInt(argv[index + 1] ?? '', 10);
      index += 1;
      continue;
    }

    throw new Error(`Unknown argument: ${arg}`);
  }

  return options;
}

async function fileExists(filePath) {
  try {
    await access(filePath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function extractRendererUrlFromBuiltMain(filePath) {
  if (!(await fileExists(filePath))) {
    return null;
  }

  // Keep the dev launcher pointed at the same renderer URL baked into the
  // cached main bundle unless the caller overrides it. This avoids the common
  // "server on 5174, main bundle still loads 5173" split-brain during local
  // desktop iteration.
  const source = await readFile(filePath, 'utf8');
  const match = source.match(/mainWindow\.loadURL\((["'`])([^"'`]+)\1\)/);
  return match?.[2] ?? null;
}

async function waitForServer(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;

  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { redirect: 'manual' });
      // Vite may answer 404 for a deep path before the SPA fallback kicks in;
      // the important signal is that the dev server accepted TCP/HTTP.
      if (response.ok || response.status === 404) {
        return;
      }

      lastError = new Error(`Unexpected response ${response.status} from ${url}`);
    } catch (error) {
      lastError = error;
    }

    await new Promise((resolve) => {
      setTimeout(resolve, 250);
    });
  }

  const detail =
    lastError instanceof Error ? lastError.message : 'renderer dev server did not become ready';
  throw new Error(`Timed out waiting for ${url}: ${detail}`);
}

function spawnManagedProcess(command, args, options = {}) {
  return spawn(command, args, {
    cwd: repoRoot,
    stdio: options.stdio ?? 'inherit',
    env: {
      ...process.env,
      ...options.env,
    },
    detached: process.platform !== 'win32',
  });
}

function resolveElectronLaunchMode() {
  const configuredMode = process.env.LINGUA_ELECTRON_LAUNCHER;
  if (configuredMode === 'direct' || configuredMode === 'open') {
    return configuredMode;
  }

  // Codex Desktop launches commands from a sandboxed GUI app. On macOS 26,
  // spawning Electron.app/Contents/MacOS/Electron directly from that context
  // can crash inside AppKit/HIServices while the app registers itself. Going
  // through LaunchServices gives the process a normal foreground app role.
  if (process.platform === 'darwin' && process.env.CODEX_SANDBOX) {
    return 'open';
  }

  return 'direct';
}

function spawnElectronProcess(args, options = {}) {
  const launchMode = resolveElectronLaunchMode();
  if (launchMode === 'open') {
    console.log('[desktop] Launching Electron via macOS LaunchServices');
    return spawnManagedProcess('open', ['-W', '-n', electronAppPath, '--args', ...args], options);
  }

  return spawnManagedProcess(electronBinary, args, options);
}

function waitForExit(child) {
  return new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      resolve({ code, signal });
    });
  });
}

async function terminateChild(label, child, options = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  const { graceful = false } = options;

  if (process.platform === 'win32') {
    await new Promise((resolve) => {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
        stdio: 'ignore',
      });
      killer.once('exit', () => resolve());
    });
    return;
  }

  try {
    if (graceful) {
      child.kill('SIGTERM');
    } else {
      // Server children can spawn their own subprocesses. When possible, kill
      // the detached process group so Vite/esbuild descendants do not linger.
      process.kill(-child.pid, 'SIGTERM');
    }
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      return;
    }
  }

  const exitResult = await Promise.race([
    waitForExit(child),
    new Promise((resolve) => {
      setTimeout(() => resolve(null), shutdownTimeoutMs);
    }),
  ]);

  if (exitResult !== null) {
    return;
  }

  console.warn(`[desktop] ${label} did not exit after SIGTERM; forcing shutdown`);

  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // Process already exited.
    }
  }
}

async function runEsbuild(args) {
  // internal / esbuild 0.28 — `node_modules/esbuild/bin/esbuild` is now
  // the platform binary directly (not a Node JS shim), so it must be
  // spawned without `process.execPath`. The binary is self-contained
  // and resolves its own runtime.
  const buildProcess = spawnManagedProcess(esbuildBin, args);

  const result = await waitForExit(buildProcess);
  if (result.code !== 0) {
    throw new Error('Standalone Electron bundle build failed');
  }
}

async function ensureMainArtifacts(rendererUrl, syncMain) {
  const mainExists = await fileExists(builtMainPath);
  const preloadExists = await fileExists(builtPreloadPath);
  const jsRunnerPreloadExists = await fileExists(builtJsRunnerPreloadPath);
  const sqlHostExists = await fileExists(builtSqlHostPath);
  const sqlLocalExists = await fileExists(builtSqlLocalPath);
  const needsBootstrap =
    !mainExists || !preloadExists || !jsRunnerPreloadExists || !sqlHostExists || !sqlLocalExists;

  if (!needsBootstrap && !syncMain) {
    return;
  }

  const modeLabel = needsBootstrap ? 'Bootstrapping' : 'Syncing';
  console.log(`[desktop] ${modeLabel} Electron main/preload bundles`);

  // The production desktop Vite config injects these defines. This faster
  // managed launcher must mirror the defines that main/preload expect,
  // including env-derived license/update URLs for production-parity dev modes.
  await runEsbuild([
    path.join(repoRoot, 'src', 'main', 'index.ts'),
    '--bundle',
    '--platform=node',
    '--format=cjs',
    '--sourcemap',
    '--outfile=.vite/build/main.js',
    '--external:electron',
    '--external:electron-updater',
    '--define:MAIN_WINDOW_VITE_DEV_SERVER_URL=' + JSON.stringify(rendererUrl),
    '--define:MAIN_WINDOW_VITE_NAME=' + JSON.stringify('main_window'),
    '--define:__LINGUA_LICENSE_PUBLIC_KEY_JWK__=' + JSON.stringify(
      process.env.LINGUA_LICENSE_PUBLIC_KEY_JWK ??
        process.env.VITE_LINGUA_LICENSE_PUBLIC_KEY_JWK ??
        '',
    ),
  ]);

  await runEsbuild([
    path.join(repoRoot, 'src', 'main', 'sqlHost', 'hostEntry.ts'),
    '--bundle',
    '--platform=node',
    '--format=cjs',
    '--sourcemap',
    '--outfile=.vite/build/sqlHost.js',
    '--external:electron',
    '--external:pg',
    '--external:pg-cursor',
    '--external:pg-native',
    '--external:mysql2',
    '--external:ssh2',
    '--external:tedious',
    '--external:@clickhouse/client',
    '--external:@duckdb/node-api',
  ]);

  await runEsbuild([
    path.join(repoRoot, 'src', 'main', 'sqlLocal', 'localEntry.ts'),
    '--bundle',
    '--platform=node',
    '--format=cjs',
    '--sourcemap',
    '--outfile=.vite/build/sqlLocal.js',
    '--external:electron',
    '--external:@duckdb/node-api',
  ]);

  await runEsbuild([
    path.join(repoRoot, 'src', 'preload', 'index.ts'),
    '--bundle',
    '--platform=node',
    '--format=cjs',
    '--sourcemap',
    '--outfile=.vite/build/preload.js',
    '--external:electron',
  ]);

  await runEsbuild([
    path.join(repoRoot, 'src', 'preload', 'jsRunner.ts'),
    '--bundle',
    '--platform=node',
    '--format=cjs',
    '--sourcemap',
    '--outfile=.vite/build/jsRunnerPreload.js',
    '--external:electron',
  ]);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const builtRendererUrl =
    options.rendererUrl ?? (await extractRendererUrlFromBuiltMain(builtMainPath));
  const rendererUrl = builtRendererUrl ?? defaultRendererUrl;
  const parsedRendererUrl = new URL(rendererUrl);

  await ensureMainArtifacts(parsedRendererUrl.toString(), options.syncMain);

  let serverProcess = null;
  let serverOwned = false;
  let electronProcess = null;
  let shuttingDown = false;
  let exitAfterTimer = null;

  const cleanup = async (exitCode = 0) => {
    if (shuttingDown) {
      return;
    }

    shuttingDown = true;

    if (exitAfterTimer !== null) {
      clearTimeout(exitAfterTimer);
    }

    await Promise.all([
      terminateChild('electron', electronProcess, { graceful: true }),
      serverOwned
        ? terminateChild('renderer dev server', serverProcess, { graceful: true })
        : Promise.resolve(),
    ]);

    // Exit explicitly after child cleanup so signal handlers and async fatal
    // paths all converge on the same process status.
    process.exit(exitCode);
  };

  const handleFatalError = async (error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[desktop] ${message}`);
    await cleanup(1);
  };

  process.on('SIGINT', () => {
    void cleanup(130);
  });
  process.on('SIGTERM', () => {
    void cleanup(143);
  });
  process.on('uncaughtException', (error) => {
    void handleFatalError(error);
  });
  process.on('unhandledRejection', (error) => {
    void handleFatalError(error);
  });

  try {
    if (options.reuseServer) {
      console.log(`[desktop] Reusing renderer server at ${parsedRendererUrl.toString()}`);
      await waitForServer(parsedRendererUrl.toString(), serverReadyTimeoutMs);
    } else {
      serverProcess = spawnManagedProcess(process.execPath, [
        viteBin,
        'serve',
        '--config',
        rendererConfigPath,
        '--host',
        parsedRendererUrl.hostname,
        '--port',
        parsedRendererUrl.port || '80',
        '--strictPort',
      ]);
      serverOwned = true;

      serverProcess.once('exit', (code) => {
        if (!shuttingDown) {
          console.error(
            `[desktop] Renderer dev server exited unexpectedly with code ${code ?? 'unknown'}`
          );
          void cleanup(code ?? 1);
        }
      });

      await waitForServer(parsedRendererUrl.toString(), serverReadyTimeoutMs);
    }

    console.log(`[desktop] Launching Electron against ${parsedRendererUrl.toString()}`);
    electronProcess = spawnElectronProcess([repoRoot, ...options.electronArgs], {
      env: {
        LINGUA_RENDERER_URL: parsedRendererUrl.toString(),
      },
      stdio: 'inherit',
    });

    electronProcess.once('exit', (code, signal) => {
      if (!shuttingDown) {
        const normalizedExitCode =
          typeof code === 'number' ? code : signal ? 0 : 1;
        void cleanup(normalizedExitCode);
      }
    });

    if (typeof options.exitAfterMs === 'number' && Number.isFinite(options.exitAfterMs)) {
      exitAfterTimer = setTimeout(() => {
        console.log(
          `[desktop] exit-after-ms reached (${options.exitAfterMs}ms); closing Electron`
        );
        void terminateChild('electron', electronProcess, { graceful: true });
      }, options.exitAfterMs);
    }
  } catch (error) {
    await handleFatalError(error);
  }
}

await main();
