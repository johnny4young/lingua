#!/usr/bin/env node

import { spawn, spawnSync } from 'node:child_process';
import { mkdir, readFile, readdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import {
  assertMacBinarySupportsArch,
  selectPackagedMacArtifact,
} from './lib/packagedMacArtifact.mjs';
import { assertPackagedMacProjectTerminalRuntime } from './lib/packagedProjectTerminal.mjs';
import { inspectDesktopSmokeResult } from './lib/desktopSmokeSummary.mjs';
import { isDirectInvocation } from './lib/isDirectInvocation.mjs';
import { readPeMachine } from './lib/peArchitecture.mjs';
import { mintDevLicense } from './dev-license-shared.mjs';
import { isolatedCredentialStoreArgs } from './lib/electronLaunchArgs.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const artifactDir = path.join(repoRoot, 'output', 'playwright', 'desktop-smoke');
const progressPath = path.join(artifactDir, 'desktop-smoke-progress.json');
const summaryPath = path.join(artifactDir, 'desktop-smoke-summary.json');
const smokeUserDataDir = path.join(artifactDir, 'user-data');
// Default 180s covers the dev-server smoke flow. CI runs against a
// freshly notarized .app (`--against-packaged`) on macos-14 M1 with
// 7 GB RAM, where first-boot Gatekeeper ticket validation + JIT warm-up
// + Pyodide WASM init add enough latency that 180s timed out. Allow
// CI to override via env var without changing the local default.
const DEFAULT_SMOKE_RUNTIME_MS = 180_000;
const parsedTimeoutEnv = Number(process.env.LINGUA_SMOKE_TIMEOUT_MS);
const maxSmokeRuntimeMs =
  Number.isFinite(parsedTimeoutEnv) && parsedTimeoutEnv > 0
    ? parsedTimeoutEnv
    : DEFAULT_SMOKE_RUNTIME_MS;

const AGAINST_PACKAGED_FLAG = '--against-packaged';

function terminateChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  if (process.platform === 'win32') {
    child.kill('SIGTERM');
    return;
  }

  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    child.kill('SIGTERM');
  }
}

async function readJsonIfPresent(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function parseAgainstPackaged(argv) {
  const idx = argv.findIndex(
    arg => arg === AGAINST_PACKAGED_FLAG || arg.startsWith(`${AGAINST_PACKAGED_FLAG}=`)
  );
  if (idx === -1) return null;
  const arg = argv[idx];
  if (arg.includes('=')) {
    const value = arg.slice(arg.indexOf('=') + 1);
    if (!value) {
      throw new Error(`${AGAINST_PACKAGED_FLAG} requires a path`);
    }
    return value;
  }
  const value = argv[idx + 1] ?? null;
  if (!value || value.startsWith('--')) {
    throw new Error(`${AGAINST_PACKAGED_FLAG} requires a path`);
  }
  return value;
}

async function exists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

// BFS bound: depth cap + skip list. The default invocation
// (`out/make`) is shallow and clean, but a developer who points
// `--against-packaged` at the repo root would otherwise walk
// `node_modules` / `.git` / `.vite` for tens of thousands of dirs.
const BFS_MAX_DEPTH = 8;
const BFS_SKIP_DIRS = new Set(['node_modules', '.git', '.vite', 'output']);

async function bfsCollect(dir, predicate) {
  const matches = [];
  const queue = [{ path: dir, depth: 0 }];
  while (queue.length > 0) {
    const { path: current, depth } = queue.shift();
    if (depth > BFS_MAX_DEPTH) continue;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (BFS_SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(current, entry.name);
      if (predicate(entry, full)) matches.push(full);
      if (entry.isDirectory() && !entry.name.toLowerCase().endsWith('.app')) {
        queue.push({ path: full, depth: depth + 1 });
      }
    }
  }
  return matches;
}

async function findFirstDarwinZip(dir) {
  const candidates = await bfsCollect(
    dir,
    entry =>
      entry.isFile() &&
      /^lingua-(?:darwin-(?:arm64|x64)-.*|.*-mac-(?:arm64|x64))\.zip$/iu.test(entry.name)
  );
  return selectPackagedMacArtifact(candidates, process.arch);
}

async function findFirstApp(dir) {
  // Collect only the product bundle, excluding helper apps nested under it.
  // electron-builder emits both `mac/lingua.app` (x64) and
  // `mac-arm64/lingua.app`; selecting the first directory silently launches
  // the Intel build under Rosetta on Apple Silicon and makes the packaged smoke
  // validate the wrong artifact.
  const candidates = await bfsCollect(
    dir,
    entry => entry.isDirectory() && entry.name.toLowerCase() === 'lingua.app'
  );
  return selectPackagedMacArtifact(candidates, process.arch);
}

async function resolvePackagedApp(input) {
  // Caller can pass:
  //   - a `.app` directory directly
  //   - a `.zip` file containing the `.app`
  //   - a directory (e.g. `out/make`) we walk to find a darwin zip
  //     or an extracted `.app`
  const stats = await stat(input);
  if (stats.isDirectory() && input.endsWith('.app')) {
    return input;
  }
  if (stats.isFile() && input.endsWith('.zip')) {
    return await extractZipAndFindApp(input);
  }
  if (stats.isDirectory()) {
    const existingApp = await findFirstApp(input);
    if (existingApp) return existingApp;
    const zip = await findFirstDarwinZip(input);
    if (zip) return await extractZipAndFindApp(zip);
  }
  throw new Error(`Could not find a Lingua.app under ${input}`);
}

const SUPPORTED_WINDOWS_SMOKE_ARCHES = new Set(['x64', 'arm64']);

/**
 * Resolve the packaged Windows executable (`lingua.exe`) for `arch` from an
 * electron-builder output root (`out-builder`), an unpacked directory, or a
 * direct `.exe` path.
 *
 * @param {string} inputPath
 * @param {string} [arch]
 * @returns {Promise<string>}
 */
export async function resolvePackagedWindowsBinary(inputPath, arch = process.arch) {
  if (!SUPPORTED_WINDOWS_SMOKE_ARCHES.has(arch)) {
    throw new Error(`Unsupported Windows smoke architecture: ${arch}`);
  }
  const stats = await stat(inputPath);
  if (stats.isFile() && inputPath.toLowerCase().endsWith('.exe')) {
    return inputPath;
  }
  if (stats.isDirectory()) {
    const unpackedDirName = arch === 'x64' ? 'win-unpacked' : `win-${arch}-unpacked`;
    const nestedBinary = path.join(inputPath, unpackedDirName, 'lingua.exe');
    if (await exists(nestedBinary)) return nestedBinary;

    const directBinary = path.join(inputPath, 'lingua.exe');
    if (await exists(directBinary)) return directBinary;
  }
  throw new Error(`Could not find packaged Windows ${arch} lingua.exe under ${inputPath}`);
}

async function extractZipAndFindApp(zipPath) {
  const tempRoot = process.env.RUNNER_TEMP ?? os.tmpdir();
  const extractDir = path.join(tempRoot, 'lingua-packaged-smoke');
  await rm(extractDir, { recursive: true, force: true });
  await mkdir(extractDir, { recursive: true });

  // `ditto -xk --rsrc` is the macOS-native unzipper that preserves
  // codesign metadata and resource forks. `unzip` would mangle the
  // codesign and Gatekeeper would reject the launch.
  const result = spawnSync('ditto', ['-xk', '--rsrc', zipPath, extractDir], {
    stdio: 'inherit',
  });
  if (result.status !== 0) {
    throw new Error(`Failed to extract ${zipPath} (ditto exit ${result.status})`);
  }

  const app = await findFirstApp(extractDir);
  if (!app) {
    throw new Error(`No .app bundle found inside ${zipPath} after extraction`);
  }
  return app;
}

function clearQuarantine(appPath) {
  // CI runners pull the artifact via download-artifact + ditto extract,
  // which preserves the com.apple.quarantine attribute. Remove ONLY
  // that attribute so Gatekeeper does not block the launch in a
  // non-interactive runner. `xattr -cr` would also strip
  // `com.apple.cs.*` notarization-related xattrs and force Gatekeeper
  // to re-verify online on every launch — turning a transient Apple
  // service outage into a smoke failure. The staple ticket itself
  // lives inside the bundle (not as an xattr), so this targeted
  // delete preserves it. Use `|| true` because the attribute may not
  // exist on every file (xattr -d errors when the attr is absent).
  const result = spawnSync(
    'bash',
    ['-c', `xattr -dr com.apple.quarantine "$1" 2>/dev/null || true`, '--', appPath],
    { stdio: 'inherit' }
  );
  if (result.status !== 0) {
    console.warn(
      `[desktop-smoke] xattr -dr com.apple.quarantine exited ${result.status} on ${appPath} — continuing`
    );
  }
}

async function main() {
  // Cross-platform offline-mode flag. The previous shape
  // (`LINGUA_DESKTOP_SMOKE_OFFLINE=1 node ...` in package.json) only
  // worked on POSIX shells — on Windows the var was never set and the
  // offline gate silently no-op'd. Read either the flag or the env
  // var so existing CI invocations keep working.
  const offlineMode =
    process.argv.includes('--offline') || process.env.LINGUA_DESKTOP_SMOKE_OFFLINE === '1';
  if (offlineMode) {
    console.log('[desktop-smoke] offline mode: blocking non-loopback HTTP/HTTPS requests');
  }

  // packaged-mode flag. When set, skip the Vite dev
  // server + run-electron-desktop launcher entirely and run the smoke
  // directly against the produced `Lingua.app`. macOS-only for now.
  // Forces the renderer hook into the 2-runtime-case subset
  // (javascript + python) via LINGUA_DESKTOP_SMOKE_PACKAGED_SUBSET=1.
  let packagedInput;
  try {
    packagedInput = parseAgainstPackaged(process.argv);
  } catch (error) {
    console.error(`[desktop-smoke] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  if (packagedInput && process.platform !== 'darwin' && process.platform !== 'win32') {
    console.error('[desktop-smoke] --against-packaged supports only macOS and Windows.');
    process.exit(1);
  }

  await rm(artifactDir, { recursive: true, force: true });
  await mkdir(artifactDir, { recursive: true });

  let child;

  if (packagedInput) {
    if (!(await exists(packagedInput))) {
      console.error(`[desktop-smoke] --against-packaged path does not exist: ${packagedInput}`);
      process.exit(1);
    }

    let binary;
    if (process.platform === 'win32') {
      try {
        binary = await resolvePackagedWindowsBinary(packagedInput, process.arch);
        const binaryArch = await readPeMachine(binary);
        if (binaryArch !== process.arch) {
          throw new Error(
            `Packaged binary ${binary} targets ${binaryArch}, expected host architecture ${process.arch}`
          );
        }
        const rgPath = path.join(path.dirname(binary), 'resources', 'ripgrep', 'rg.exe');
        if (!(await exists(rgPath))) {
          throw new Error(`Packaged ripgrep binary missing: ${rgPath}`);
        }
        const rgArch = await readPeMachine(rgPath);
        if (rgArch !== process.arch) {
          throw new Error(
            `Packaged ripgrep ${rgPath} targets ${rgArch}, expected host architecture ${process.arch}`
          );
        }
        const rgCheck = spawnSync(rgPath, ['--version'], { encoding: 'utf8' });
        if (rgCheck.status !== 0) {
          throw new Error(
            `Packaged ripgrep failed --version: ${rgCheck.stderr || rgCheck.error?.message || `exit ${rgCheck.status}`}`
          );
        }
      } catch (error) {
        console.error(`[desktop-smoke] ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      }
    } else {
      const resolvedAppPath = await resolvePackagedApp(packagedInput);
      binary = path.join(resolvedAppPath, 'Contents', 'MacOS', 'Lingua');
      if (!(await exists(binary))) {
        console.error(`[desktop-smoke] expected packaged binary missing: ${binary}`);
        process.exit(1);
      }
      const inspection = spawnSync('file', [binary], { encoding: 'utf8' });
      if (inspection.status !== 0) {
        // When `file` cannot be spawned at all (missing from PATH) spawnSync
        // leaves status null and stderr empty but sets `error`; surface it so
        // the failure is actionable instead of a bare "file exit null".
        const detail =
          inspection.stderr ||
          inspection.error?.message ||
          `file exit ${inspection.status}`;
        console.error(
          `[desktop-smoke] failed to inspect packaged binary architecture: ${detail}`
        );
        process.exit(1);
      }
      try {
        assertMacBinarySupportsArch(inspection.stdout, process.arch, binary);
        await assertPackagedMacProjectTerminalRuntime(resolvedAppPath);
      } catch (error) {
        console.error(`[desktop-smoke] ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      }
      clearQuarantine(resolvedAppPath);
    }
    console.log(`[desktop-smoke] packaged mode: launching ${binary}`);
    const launchedAtMs = Date.now();
    child = spawn(
      binary,
      [...isolatedCredentialStoreArgs(), '--lingua-desktop-smoke', `--lingua-smoke-artifact-dir=${artifactDir}`],
      {
        cwd: repoRoot,
        stdio: 'inherit',
        env: {
          ...process.env,
          LINGUA_DESKTOP_SMOKE: '1',
          LINGUA_SMOKE_ARTIFACT_DIR: artifactDir,
          LINGUA_SMOKE_USER_DATA_DIR: smokeUserDataDir,
          LINGUA_SMOKE_LAUNCHED_AT_MS: String(launchedAtMs),
          LINGUA_SMOKE_SECRET: '__lingua_smoke_secret__',
          LINGUA_DESKTOP_SMOKE_PACKAGED_SUBSET: '1',
          // Proves the signed app loads DuckDB's native binding and runs Local SQL on it.
          LINGUA_DESKTOP_SMOKE_SQL_LOCAL: process.env.LINGUA_DESKTOP_SMOKE_SQL_LOCAL ?? 'native',
          ...(offlineMode ? { LINGUA_DESKTOP_SMOKE_OFFLINE: '1' } : {}),
        },
      }
    );
  } else {
    // The full dev-server matrix includes paid Go/Rust language paths. Mint a
    // throwaway signed token instead of adding a test-only entitlement bypass;
    // main verifies it through the same Ed25519 path as a real desktop token.
    // The private key stays in this launcher process and the token is persisted
    // only under the disposable smoke user-data directory.
    const smokeLicense = await mintDevLicense({
      tier: 'pro',
      days: 1,
      issuedTo: 'desktop-smoke@local',
    });
    const launchedAtMs = Date.now();
    child = spawn(
      process.execPath,
      [
        path.join(repoRoot, 'scripts', 'run-electron-desktop.mjs'),
        '--sync-main',
        '--',
        ...isolatedCredentialStoreArgs(),
        '--lingua-desktop-smoke',
        `--lingua-smoke-artifact-dir=${artifactDir}`,
        `--lingua-smoke-license-token=${smokeLicense.token}`,
      ],
      {
        cwd: repoRoot,
        stdio: 'inherit',
        env: {
          ...process.env,
          LINGUA_ELECTRON_LAUNCHER:
            process.platform === 'darwin'
              ? (process.env.LINGUA_ELECTRON_LAUNCHER ?? 'open')
              : process.env.LINGUA_ELECTRON_LAUNCHER,
          LINGUA_DESKTOP_SMOKE: '1',
          LINGUA_SMOKE_ARTIFACT_DIR: artifactDir,
          LINGUA_SMOKE_USER_DATA_DIR: smokeUserDataDir,
          LINGUA_SMOKE_LAUNCHED_AT_MS: String(launchedAtMs),
          VITE_LINGUA_LICENSE_PUBLIC_KEY_JWK: smokeLicense.publicKeyJwk,
          // Sentinel secret seeded into Electron's process.env.
          // The go-env-isolation / rust-env-isolation smoke cases run a
          // user-toolchain subprocess that prints the value of this
          // variable; the smoke harness fails if the captured stdout
          // contains the secret, which would mean the env builder
          // leaked it. Real CI environments do not set this name.
          LINGUA_SMOKE_SECRET: '__lingua_smoke_secret__',
          // Propagate offline mode to the spawned
          // Electron so its main process installs the webRequest
          // filter before any window loads.
          ...(offlineMode ? { LINGUA_DESKTOP_SMOKE_OFFLINE: '1' } : {}),
        },
      }
    );
  }

  const timeoutId = setTimeout(() => {
    console.error(
      `[desktop-smoke] Timed out after ${maxSmokeRuntimeMs}ms; terminating Electron smoke run`
    );
    terminateChild(child);
  }, maxSmokeRuntimeMs);

  const exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => resolve(code ?? 1));
  });
  clearTimeout(timeoutId);

  let summaryOk = false;
  try {
    const summary = JSON.parse(await readFile(summaryPath, 'utf8'));
    const progress = await readJsonIfPresent(progressPath);
    const result = inspectDesktopSmokeResult(
      summary,
      progress,
      packagedInput ? { expectedArch: process.arch } : undefined
    );

    console.log(`[desktop-smoke] Artifacts: ${artifactDir}`);
    console.log(`[desktop-smoke] Cases: ${result.cases.length}, failures: ${result.failedCases.length}`);

    if (result.failedCases.length > 0) {
      for (const failedCase of result.failedCases) {
        console.error(`[desktop-smoke] ${failedCase.language} failed: ${failedCase.message}`);
      }
    }
    for (const problem of result.problems) {
      console.error(`[desktop-smoke] ${problem}`);
    }
    summaryOk = result.ok;
  } catch (error) {
    const progress = await readJsonIfPresent(progressPath);
    console.error(
      `[desktop-smoke] Failed to read smoke summary at ${summaryPath}: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    if (progress) {
      console.error(`[desktop-smoke] Last known progress: ${JSON.stringify(progress)}`);
    }
    process.exit(1);
  }

  process.exit(exitCode === 0 && summaryOk ? 0 : 1);
}

if (isDirectInvocation(import.meta.url)) {
  await main();
}
