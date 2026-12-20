import { app } from 'electron';
import { spawn } from 'node:child_process';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  extractPackageNameFromSpec,
  isValidScratchpadPackageName,
  isValidScratchpadPackageSpec,
  type ScratchpadPackageFailureReason,
  type ScratchpadPackageInfo,
  type ScratchpadPackageMutationResult,
  type ScratchpadPackagesState,
} from '../shared/scratchpadPackages';
import {
  NODE_TOOLCHAIN_KEYS,
  buildNativeRunnerEnv,
  combinedAllowlist,
} from './runners/nativeEnv';
import { detachedSpawnOptions, killProcessTree } from './runners/processTree';
import { trackNativeRunProcess } from './runners/nativeRunLifecycle';
import { resolveNodeBinaryForNpm, withDetectedNodeOnPath } from './runners/nodeToolchain';
import { resolveHostExecutable, resolveWindowsLaunch } from './runners/hostExecutable';

const SCRATCHPAD_DIR_NAME = 'scratchpad-packages';
const INSTALL_TIMEOUT_MS = 120_000;
const KILL_ESCALATION_DELAY_MS = 200;
const POST_SIGKILL_SETTLE_MS = 1_000;

export interface ScratchpadNpmCommandOptions {
  readonly userDataDir?: string;
  readonly spawnImpl?: typeof spawn;
  readonly platform?: NodeJS.Platform;
  readonly timeoutMs?: number;
  readonly hostEnv?: NodeJS.ProcessEnv;
}

// Per-cache-dir promise queue so concurrent install/remove/clear calls never contend on package.json.
const cacheQueues = new Map<string, Promise<void>>();

function enqueueCacheOp<T>(cacheDir: string, operation: () => Promise<T>): Promise<T> {
  const previous = cacheQueues.get(cacheDir) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  cacheQueues.set(cacheDir, tail);

  return previous
    .then(operation)
    .finally(() => {
      release();
      if (cacheQueues.get(cacheDir) === tail) {
        cacheQueues.delete(cacheDir);
      }
    });
}

function defaultUserDataDir(): string | null {
  try {
    return typeof app?.getPath === 'function' ? app.getPath('userData') : null;
  } catch {
    return null;
  }
}

export function resolveScratchpadPackagesDir(userDataDir?: string): string | null {
  const base = userDataDir ?? defaultUserDataDir();
  return base ? path.join(base, SCRATCHPAD_DIR_NAME) : null;
}

export function resolveScratchpadNodeModulesDir(userDataDir?: string): string | null {
  const dir = resolveScratchpadPackagesDir(userDataDir);
  return dir ? path.join(dir, 'node_modules') : null;
}

/**
 * Build a Node `--import` data URL that registers a lightweight ESM resolve hook
 * falling back to `<cacheDir>/node_modules` without altering process `cwd`.
 */
export function buildScratchpadEsmImportArg(cacheDir: string): string {
  const anchorUrl = pathToFileURL(path.join(cacheDir, 'package.json')).href;
  const loaderCode = [
    `const anchor = ${JSON.stringify(anchorUrl)};`,
    'function shouldFallback(specifier) {',
    '  return Boolean(specifier) && !specifier.startsWith(".") && !specifier.startsWith("/") && !specifier.startsWith("node:") && !specifier.startsWith("file:");',
    '}',
    'export async function resolve(specifier, context, nextResolve) {',
    '  try {',
    // Async hooks get a promise back; awaiting is what routes a rejection into the catch.
    '    return await nextResolve(specifier, context);',
    '  } catch (err) {',
    '    if (!shouldFallback(specifier)) throw err;',
    '    return nextResolve(specifier, { ...context, parentURL: anchor });',
    '  }',
    '}',
  ].join('\n');
  const loaderDataUrl = `data:text/javascript;base64,${Buffer.from(loaderCode, 'utf-8').toString('base64')}`;
  const bootstrap = [
    `import * as mod from 'node:module';`,
    `const anchor = ${JSON.stringify(anchorUrl)};`,
    `if (typeof mod.registerHooks === 'function') {`,
    `  mod.registerHooks({`,
    `    resolve(specifier, context, nextResolve) {`,
    `      try { return nextResolve(specifier, context); } catch (err) {`,
    `        if (!specifier || specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('node:') || specifier.startsWith('file:')) throw err;`,
    `        return nextResolve(specifier, { ...context, parentURL: anchor });`,
    `      }`,
    `    }`,
    `  });`,
    `} else if (typeof mod.register === 'function') {`,
    `  mod.register(${JSON.stringify(loaderDataUrl)});`,
    `}`,
  ].join('\n');
  return `data:text/javascript;base64,${Buffer.from(bootstrap, 'utf-8').toString('base64')}`;
}

async function pathExists(candidate: string): Promise<boolean> {
  try {
    await access(candidate);
    return true;
  } catch {
    return false;
  }
}

function packageDirIn(cacheDir: string, name: string): string | null {
  if (!isValidScratchpadPackageName(name)) return null;
  const nodeModulesRoot = path.join(cacheDir, 'node_modules');
  const candidate = name.startsWith('@')
    ? path.join(nodeModulesRoot, ...name.split('/', 2))
    : path.join(nodeModulesRoot, name);
  const rel = path.relative(nodeModulesRoot, candidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return candidate;
}

export async function ensureScratchpadManifest(cacheDir: string): Promise<void> {
  await mkdir(cacheDir, { recursive: true });
  const manifestPath = path.join(cacheDir, 'package.json');
  if (await pathExists(manifestPath)) return;
  const manifest = {
    name: 'lingua-scratchpad-cache',
    private: true,
    dependencies: {},
  };
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf-8');
}

export async function hasInstalledScratchpadPackage(
  name: string,
  userDataDir?: string
): Promise<boolean> {
  const cacheDir = resolveScratchpadPackagesDir(userDataDir);
  if (!cacheDir) return false;
  const target = packageDirIn(cacheDir, name);
  if (!target) return false;
  return pathExists(target);
}

export async function listScratchpadPackages(
  userDataDir?: string
): Promise<ScratchpadPackagesState> {
  const cacheDir = resolveScratchpadPackagesDir(userDataDir);
  if (!cacheDir) return { cacheDir: '', packages: [] };
  const manifestPath = path.join(cacheDir, 'package.json');
  let raw: string;
  try {
    raw = await readFile(manifestPath, 'utf-8');
  } catch {
    return { cacheDir, packages: [] };
  }
  let parsed: { dependencies?: unknown };
  try {
    parsed = JSON.parse(raw) as { dependencies?: unknown };
  } catch {
    return { cacheDir, packages: [] };
  }
  if (!parsed.dependencies || typeof parsed.dependencies !== 'object' || Array.isArray(parsed.dependencies)) {
    return { cacheDir, packages: [] };
  }
  const entries = Object.entries(parsed.dependencies as Record<string, unknown>);
  const packages: ScratchpadPackageInfo[] = [];
  for (const [name, version] of entries) {
    if (!isValidScratchpadPackageName(name)) continue;
    const pkgDir = packageDirIn(cacheDir, name);
    if (!pkgDir || !(await pathExists(pkgDir))) continue;
    packages.push({
      name,
      version: typeof version === 'string' ? version : '*',
    });
  }
  packages.sort((a, b) => a.name.localeCompare(b.name));
  return { cacheDir, packages };
}

interface NpmLaunch {
  readonly binary: string;
  readonly args: readonly string[];
  readonly windowsVerbatimArguments?: boolean;
}

async function resolveNpmCommand(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform
): Promise<NpmLaunch | null> {
  if (platform === 'win32') {
    let launch: Awaited<ReturnType<typeof resolveWindowsLaunch>>;
    try {
      launch = await resolveWindowsLaunch('npm', args, env, { escapeShimArgs: true });
    } catch {
      return null;
    }
    if (!launch) return null;
    return {
      binary: launch.command,
      args: launch.args,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
    };
  }
  const npmBin = await resolveHostExecutable(['npm'], env, platform);
  if (!npmBin) return null;
  return { binary: npmBin, args };
}

type NpmRunResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: ScratchpadPackageFailureReason; readonly detail?: string };

async function runNpmInCache(
  cacheDir: string,
  npmArgs: readonly string[],
  options: ScratchpadNpmCommandOptions
): Promise<NpmRunResult> {
  const platform = options.platform ?? process.platform;
  let env = buildNativeRunnerEnv(
    combinedAllowlist(NODE_TOOLCHAIN_KEYS, platform),
    undefined,
    {},
    options.hostEnv
  );
  const detectedNode = await resolveNodeBinaryForNpm({
    env,
    platform,
    ...(options.hostEnv !== undefined
      ? { hostEnv: options.hostEnv }
      : platform === process.platform
        ? { hostEnv: process.env }
        : {}),
  });
  if (detectedNode) {
    env = withDetectedNodeOnPath(env, detectedNode, platform);
  }
  if (platform === 'win32') {
    // npm's own children must not resolve bare names against the cache cwd.
    env.NoDefaultCurrentDirectoryInExePath = '1';
  }
  const resolved = await resolveNpmCommand(npmArgs, env, platform);
  if (!resolved) {
    return { ok: false, reason: 'npm-not-found' };
  }

  const spawnFn = options.spawnImpl ?? spawn;
  const timeoutMs = options.timeoutMs ?? INSTALL_TIMEOUT_MS;

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stderr = '';
    let escalationTimer: NodeJS.Timeout | null = null;
    let forceSettleTimer: NodeJS.Timeout | null = null;
    const finish = (result: NpmRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      if (escalationTimer) clearTimeout(escalationTimer);
      if (forceSettleTimer) clearTimeout(forceSettleTimer);
      releaseChild();
      resolve(result);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawnFn(resolved.binary, resolved.args, {
        cwd: cacheDir,
        env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        ...detachedSpawnOptions(),
      });
    } catch (err) {
      resolve({
        ok: false,
        reason: 'npm-failed',
        detail: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const releaseChild = trackNativeRunProcess(child);
    // Wait for child `close` after SIGTERM→SIGKILL so queued ops never touch files mid-exit.
    const killTimer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child, 'SIGTERM');
      escalationTimer = setTimeout(() => {
        killProcessTree(child, 'SIGKILL');
        forceSettleTimer = setTimeout(
          () => finish({ ok: false, reason: 'timeout' }),
          POST_SIGKILL_SETTLE_MS
        );
      }, KILL_ESCALATION_DELAY_MS);
    }, timeoutMs);

    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < 8192) {
        stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
      }
    });
    child.on('error', (err) => {
      const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
      finish({ ok: false, reason: missing ? 'npm-not-found' : 'npm-failed', detail: err.message });
    });
    child.on('close', (code) => {
      if (timedOut) {
        finish({ ok: false, reason: 'timeout' });
        return;
      }
      if (code === 0) {
        finish({ ok: true });
        return;
      }
      finish({
        ok: false,
        reason: 'npm-failed',
        detail: stderr.trim() || `npm exited with code ${code ?? -1}`,
      });
    });
  });
}

export async function installScratchpadPackages(
  rawSpecs: readonly unknown[],
  options: ScratchpadNpmCommandOptions = {}
): Promise<ScratchpadPackageMutationResult> {
  const validSpecs = rawSpecs
    .filter((entry): entry is string => isValidScratchpadPackageSpec(entry))
    .map((entry) => entry.trim());

  // All or nothing: a partial install would still report every requested name as installed.
  if (validSpecs.length === 0 || validSpecs.length !== rawSpecs.length) {
    const current = await listScratchpadPackages(options.userDataDir);
    return { ok: false, packages: current.packages, reason: 'invalid-spec' };
  }

  const cacheDir = resolveScratchpadPackagesDir(options.userDataDir);
  if (!cacheDir) {
    return { ok: false, packages: [], reason: 'unavailable' };
  }

  return enqueueCacheOp(cacheDir, async () => {
    await ensureScratchpadManifest(cacheDir);
    // --ignore-scripts blocks postinstall scripts from ad-hoc scratchpad packages.
    const run = await runNpmInCache(
      cacheDir,
      ['install', '--no-audit', '--no-fund', '--ignore-scripts', '--save', '--', ...validSpecs],
      options
    );
    const state = await listScratchpadPackages(options.userDataDir);
    if (!run.ok) {
      return { ok: false, packages: state.packages, reason: run.reason, detail: run.detail };
    }
    return {
      ok: true,
      installed: validSpecs.map(extractPackageNameFromSpec),
      packages: state.packages,
    };
  });
}

export async function removeScratchpadPackage(
  rawName: unknown,
  options: ScratchpadNpmCommandOptions = {}
): Promise<ScratchpadPackageMutationResult> {
  if (!isValidScratchpadPackageName(rawName)) {
    const current = await listScratchpadPackages(options.userDataDir);
    return { ok: false, packages: current.packages, reason: 'invalid-spec' };
  }
  const name = rawName.trim();
  const cacheDir = resolveScratchpadPackagesDir(options.userDataDir);
  if (!cacheDir) {
    return { ok: true, removed: name, packages: [] };
  }

  return enqueueCacheOp(cacheDir, async () => {
    if (!(await pathExists(path.join(cacheDir, 'package.json')))) {
      return { ok: true, removed: name, packages: [] };
    }
    const run = await runNpmInCache(
      cacheDir,
      ['uninstall', '--no-audit', '--no-fund', '--ignore-scripts', '--', name],
      options
    );
    const state = await listScratchpadPackages(options.userDataDir);
    if (!run.ok) {
      return { ok: false, packages: state.packages, reason: run.reason, detail: run.detail };
    }
    return { ok: true, removed: name, packages: state.packages };
  });
}

export async function clearScratchpadPackagesCache(
  userDataDir?: string
): Promise<ScratchpadPackageMutationResult> {
  const cacheDir = resolveScratchpadPackagesDir(userDataDir);
  if (!cacheDir) return { ok: true, packages: [] };
  return enqueueCacheOp(cacheDir, async () => {
    await rm(cacheDir, { recursive: true, force: true });
    return { ok: true, packages: [] };
  });
}
