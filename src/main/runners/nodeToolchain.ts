import { access, readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { resolveHostExecutable } from './hostExecutable';

const DARWIN_SYSTEM_NODE_FALLBACK_PATHS = [
  '/opt/homebrew/bin/node',
  '/usr/local/bin/node',
  '/opt/local/bin/node',
  '/usr/bin/node',
] as const;

const LINUX_SYSTEM_NODE_FALLBACK_PATHS = [
  '/usr/local/bin/node',
  '/usr/bin/node',
  '/bin/node',
  '/snap/bin/node',
  '/opt/node/bin/node',
  '/opt/nodejs/bin/node',
] as const;

const WINDOWS_DRIVE_OR_UNC_RE = /^[A-Za-z]:[\\/]|^\\\\/;

let cachedDetectedNodeBinary: string | null = null;

function envValue(
  key: string,
  userEnv?: Record<string, string>,
  fallbackToHost = true
): string | undefined {
  return userEnv?.[key] || (fallbackToHost ? process.env[key] : undefined);
}

export function homeDirForNodeCandidates(
  userEnv?: Record<string, string>,
  fallbackToHost = true
): string | undefined {
  return (
    envValue('HOME', userEnv, fallbackToHost) ||
    envValue('USERPROFILE', userEnv, fallbackToHost) ||
    (fallbackToHost ? homedir() : undefined)
  );
}

async function pathExists(candidate: string): Promise<boolean> {
  try {
    await access(candidate);
    return true;
  } catch {
    return false;
  }
}

function normalizeVersionLabel(label: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(label);
  if (!match) return null;
  return [
    Number.parseInt(match[1] ?? '0', 10),
    Number.parseInt(match[2] ?? '0', 10),
    Number.parseInt(match[3] ?? '0', 10),
  ];
}

function compareVersionLabels(a: string, b: string): number {
  const parsedA = normalizeVersionLabel(a);
  const parsedB = normalizeVersionLabel(b);
  if (!parsedA && !parsedB) return a.localeCompare(b);
  if (!parsedA) return -1;
  if (!parsedB) return 1;
  const [majorA, minorA, patchA] = parsedA;
  const [majorB, minorB, patchB] = parsedB;
  for (const [left, right] of [
    [majorA, majorB],
    [minorA, minorB],
    [patchA, patchB],
  ] as const) {
    const delta = left - right;
    if (delta !== 0) return delta;
  }
  return 0;
}

async function installedNodeVersionCandidates(
  root: string,
  nodePathFromVersion: (version: string) => string
): Promise<string[]> {
  try {
    return (await readdir(root))
      .filter((entry) => normalizeVersionLabel(entry) !== null)
      .sort((a, b) => compareVersionLabels(b, a))
      .map(nodePathFromVersion);
  } catch {
    return [];
  }
}

async function nvmDefaultNodeCandidate(root: string): Promise<string | null> {
  const aliasPath = path.join(root, 'alias', 'default');
  try {
    const alias = (await readFile(aliasPath, 'utf-8')).trim();
    if (!alias || alias === 'node' || alias === 'stable') return null;
    const version = alias.startsWith('v') ? alias : `v${alias}`;
    return path.join(root, 'versions', 'node', version, 'bin', 'node');
  } catch {
    return null;
  }
}

function appendNodeExecutable(
  directory: string | undefined,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (!directory) return null;
  return path.join(
    directory,
    platform === 'win32' ? 'node.exe' : 'node'
  );
}

async function posixNodeBinaryCandidates(
  userEnv?: Record<string, string>,
  fallbackToHost = true,
  platform: NodeJS.Platform = process.platform
): Promise<Array<string | null>> {
  const home = homeDirForNodeCandidates(userEnv, fallbackToHost);
  const nvmRoot =
    envValue('NVM_DIR', userEnv, fallbackToHost) ||
    (home ? path.join(home, '.nvm') : undefined);
  const xdgDataHome =
    envValue('XDG_DATA_HOME', userEnv, fallbackToHost) ||
    (home ? path.join(home, '.local', 'share') : undefined);
  const fnmRoots = [
    envValue('FNM_DIR', userEnv, fallbackToHost),
    xdgDataHome ? path.join(xdgDataHome, 'fnm') : undefined,
    home ? path.join(home, '.local', 'share', 'fnm') : undefined,
    home ? path.join(home, 'Library', 'Application Support', 'fnm') : undefined,
    home ? path.join(home, '.fnm') : undefined,
  ].filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);
  const nodenvRoot =
    envValue('NODENV_ROOT', userEnv, fallbackToHost) ||
    (home ? path.join(home, '.nodenv') : undefined);
  const voltaHome =
    envValue('VOLTA_HOME', userEnv, fallbackToHost) ||
    (home ? path.join(home, '.volta') : undefined);
  const [nvmDefault, fnmInstalled, nvmInstalled, nodenvInstalled] =
    await Promise.all([
      nvmRoot ? nvmDefaultNodeCandidate(nvmRoot) : Promise.resolve(null),
      Promise.all(
        fnmRoots.map((root) =>
          installedNodeVersionCandidates(
            path.join(root, 'node-versions'),
            (version) =>
              path.join(
                root,
                'node-versions',
                version,
                'installation',
                'bin',
                'node'
              )
          )
        )
      ),
      nvmRoot
        ? installedNodeVersionCandidates(
            path.join(nvmRoot, 'versions', 'node'),
            (version) => path.join(nvmRoot, 'versions', 'node', version, 'bin', 'node')
          )
        : Promise.resolve([]),
      nodenvRoot
        ? installedNodeVersionCandidates(
            path.join(nodenvRoot, 'versions'),
            (version) => path.join(nodenvRoot, 'versions', version, 'bin', 'node')
          )
        : Promise.resolve([]),
    ]);

  return [
    voltaHome ? path.join(voltaHome, 'bin', 'node') : null,
    ...fnmRoots.map((root) => path.join(root, 'aliases', 'default', 'bin', 'node')),
    nvmDefault,
    home ? path.join(home, '.asdf', 'shims', 'node') : null,
    home ? path.join(home, '.local', 'share', 'mise', 'shims', 'node') : null,
    nodenvRoot ? path.join(nodenvRoot, 'shims', 'node') : null,
    home ? path.join(home, '.nodebrew', 'current', 'bin', 'node') : null,
    home ? path.join(home, '.local', 'bin', 'node') : null,
    ...(fallbackToHost && platform === 'darwin' ? DARWIN_SYSTEM_NODE_FALLBACK_PATHS : []),
    ...(fallbackToHost && platform === 'linux' ? LINUX_SYSTEM_NODE_FALLBACK_PATHS : []),
    ...fnmInstalled.flat(),
    ...nvmInstalled,
    ...nodenvInstalled,
  ];
}

async function windowsNodeBinaryCandidates(
  userEnv?: Record<string, string>,
  fallbackToHost = true
): Promise<Array<string | null>> {
  const home = homeDirForNodeCandidates(userEnv, fallbackToHost);
  const appData = envValue('APPDATA', userEnv, fallbackToHost);
  const localAppData = envValue('LOCALAPPDATA', userEnv, fallbackToHost);
  const programFiles = envValue('ProgramFiles', userEnv, fallbackToHost);
  const programFilesX86 = envValue('ProgramFiles(x86)', userEnv, fallbackToHost);
  const rawProgramData = envValue('ProgramData', userEnv, fallbackToHost);
  const programData = rawProgramData || (fallbackToHost ? 'C:\\ProgramData' : undefined);
  const chocolateyInstall = envValue('ChocolateyInstall', userEnv, fallbackToHost);
  const nvmHome =
    envValue('NVM_HOME', userEnv, fallbackToHost) ||
    (appData ? path.join(appData, 'nvm') : undefined);
  const nvmSymlink = envValue('NVM_SYMLINK', userEnv, fallbackToHost);
  const voltaHome = envValue('VOLTA_HOME', userEnv, fallbackToHost);
  const fnmRoots = [
    envValue('FNM_DIR', userEnv, fallbackToHost),
    localAppData ? path.join(localAppData, 'fnm') : undefined,
    appData ? path.join(appData, 'fnm') : undefined,
  ].filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);
  const [fnmInstalled, nvmInstalled] = await Promise.all([
    Promise.all(
      fnmRoots.map(async (root) => [
        path.join(root, 'aliases', 'default', 'node.exe'),
        path.join(root, 'aliases', 'default', 'bin', 'node.exe'),
        ...(await installedNodeVersionCandidates(
          path.join(root, 'node-versions'),
          (version) =>
            path.join(root, 'node-versions', version, 'installation', 'node.exe')
        )),
        ...(await installedNodeVersionCandidates(
          path.join(root, 'node-versions'),
          (version) =>
            path.join(
              root,
              'node-versions',
              version,
              'installation',
              'bin',
              'node.exe'
            )
        )),
      ])
    ),
    nvmHome
      ? installedNodeVersionCandidates(
          nvmHome,
          (version) => path.join(nvmHome, version, 'node.exe')
        )
      : Promise.resolve([]),
  ]);

  return [
    appendNodeExecutable(nvmSymlink, 'win32'),
    appendNodeExecutable(
      voltaHome
        ? path.join(voltaHome, 'bin')
        : localAppData
          ? path.join(localAppData, 'Volta', 'bin')
          : undefined,
      'win32'
    ),
    appendNodeExecutable(programFiles ? path.join(programFiles, 'nodejs') : undefined, 'win32'),
    appendNodeExecutable(programFilesX86 ? path.join(programFilesX86, 'nodejs') : undefined, 'win32'),
    appendNodeExecutable(localAppData ? path.join(localAppData, 'Programs', 'nodejs') : undefined, 'win32'),
    appendNodeExecutable(chocolateyInstall ? path.join(chocolateyInstall, 'bin') : undefined, 'win32'),
    appendNodeExecutable(programData ? path.join(programData, 'chocolatey', 'bin') : undefined, 'win32'),
    appendNodeExecutable(home ? path.join(home, 'scoop', 'shims') : undefined, 'win32'),
    appendNodeExecutable(programData ? path.join(programData, 'scoop', 'shims') : undefined, 'win32'),
    appendNodeExecutable(localAppData ? path.join(localAppData, 'mise', 'shims') : undefined, 'win32'),
    appendNodeExecutable(home ? path.join(home, '.asdf', 'shims') : undefined, 'win32'),
    appendNodeExecutable(localAppData ? path.join(localAppData, 'Nodist', 'bin') : undefined, 'win32'),
    appendNodeExecutable(programFiles ? path.join(programFiles, 'Nodist', 'bin') : undefined, 'win32'),
    ...fnmInstalled.flat(),
    ...nvmInstalled,
  ];
}

export async function nodeBinaryCandidates(
  userEnv?: Record<string, string>,
  signal?: AbortSignal,
  platform: NodeJS.Platform = process.platform,
  fallbackToHost = true
): Promise<string[]> {
  if (signal?.aborted) return [];
  const candidates =
    platform === 'win32'
      ? await windowsNodeBinaryCandidates(userEnv, fallbackToHost)
      : await posixNodeBinaryCandidates(userEnv, fallbackToHost, platform);
  const seen = new Set<string>();
  const unique = candidates.filter((candidate): candidate is string => {
    if (typeof candidate !== 'string' || candidate.length === 0) return false;
    if (seen.has(candidate)) return false;
    seen.add(candidate);
    return true;
  });
  const existing = await Promise.all(unique.map(pathExists));
  if (signal?.aborted) return [];
  return unique.filter((_candidate, index) => existing[index] === true);
}

function isQualifiedNodeBinaryForPlatform(
  candidate: string,
  platform: NodeJS.Platform
): boolean {
  if (!candidate) return false;
  if (platform === 'win32') {
    return (
      WINDOWS_DRIVE_OR_UNC_RE.test(candidate) ||
      (process.platform !== 'win32' && path.posix.isAbsolute(candidate))
    );
  }
  return path.posix.isAbsolute(candidate);
}

export function setCachedDetectedNodeBinary(binary: string | null | undefined): void {
  cachedDetectedNodeBinary =
    typeof binary === 'string' && isQualifiedNodeBinaryForPlatform(binary, process.platform)
      ? binary
      : null;
}

export function getCachedDetectedNodeBinary(): string | null {
  return cachedDetectedNodeBinary;
}

/**
 * Prepend the directory of a detected `node` binary onto `env`'s `PATH`/`Path`
 * without introducing duplicate case-insensitive `PATH` keys or relative entries.
 */
export function withDetectedNodeOnPath(
  env: NodeJS.ProcessEnv,
  nodeBinary: string,
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
  if (!isQualifiedNodeBinaryForPlatform(nodeBinary, platform)) return env;
  const isWinPath = WINDOWS_DRIVE_OR_UNC_RE.test(nodeBinary);
  const pathMod = isWinPath ? path.win32 : path.posix;
  const dir = pathMod.dirname(nodeBinary);
  if (isWinPath ? !WINDOWS_DRIVE_OR_UNC_RE.test(dir) : !path.posix.isAbsolute(dir)) {
    return env;
  }
  const delimiter = isWinPath ? ';' : path.delimiter;
  const pathKeys = Object.keys(env).filter((name) => name.toUpperCase() === 'PATH');
  const primaryKey =
    platform === 'win32'
      ? (pathKeys.find((name) => typeof env[name] === 'string' && env[name]!.length > 0) ??
        pathKeys[0] ??
        'PATH')
      : 'PATH';
  const raw =
    platform === 'win32'
      ? (env[primaryKey] ?? '')
      : (env.PATH ?? '');
  const parts = raw.split(delimiter).filter(Boolean);
  const hasDir =
    platform === 'win32'
      ? parts.some((part) => part.toLowerCase() === dir.toLowerCase())
      : parts.includes(dir);
  const nextValue = hasDir ? parts.join(delimiter) : [dir, ...parts].join(delimiter);
  const nextEnv: NodeJS.ProcessEnv = { ...env };
  if (platform === 'win32') {
    for (const key of pathKeys) {
      if (key !== primaryKey) delete nextEnv[key];
    }
  }
  nextEnv[primaryKey] = nextValue;
  return nextEnv;
}

async function hasNodeAndNpmInBinaryDir(
  nodeBinary: string,
  platform: NodeJS.Platform,
  pathext?: string
): Promise<boolean> {
  if (!isQualifiedNodeBinaryForPlatform(nodeBinary, platform)) return false;
  const isWinPath = WINDOWS_DRIVE_OR_UNC_RE.test(nodeBinary);
  const dir = (isWinPath ? path.win32 : path.posix).dirname(nodeBinary);
  const isolatedEnv: NodeJS.ProcessEnv = {
    PATH: dir,
    ...(typeof pathext === 'string' ? { PATHEXT: pathext } : {}),
  };
  const [hasNode, hasNpm] = await Promise.all([
    resolveHostExecutable(['node'], isolatedEnv, platform),
    resolveHostExecutable(['npm'], isolatedEnv, platform),
  ]);
  return hasNode !== null && hasNpm !== null;
}

/**
 * Locate the detected Node binary so `npm install` can prepend its sibling
 * toolchain directory onto `PATH` without spawning a version probe child.
 */
export async function resolveNodeBinaryForNpm(options: {
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  hostEnv?: NodeJS.ProcessEnv;
}): Promise<string | null> {
  const platform = options.platform ?? process.platform;
  const explicitHostEnv = options.hostEnv !== undefined;
  if (
    (await resolveHostExecutable(['npm'], options.env, platform)) &&
    (await resolveHostExecutable(['node'], options.env, platform))
  ) {
    return null;
  }
  const pathext =
    typeof options.env.PATHEXT === 'string'
      ? options.env.PATHEXT
      : typeof options.hostEnv?.PATHEXT === 'string'
        ? options.hostEnv.PATHEXT
        : undefined;
  if (!explicitHostEnv && platform === process.platform) {
    const cached = getCachedDetectedNodeBinary();
    if (cached && (await hasNodeAndNpmInBinaryDir(cached, platform, pathext))) {
      return cached;
    }
  }
  const mergedLookupSource = options.hostEnv
    ? { ...options.env, ...options.hostEnv }
    : options.env;
  const lookupEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(mergedLookupSource)) {
    if (typeof value === 'string') lookupEnv[key] = value;
  }
  const fallbackToHost = !explicitHostEnv && platform === process.platform;
  const candidates = await nodeBinaryCandidates(
    lookupEnv,
    undefined,
    platform,
    fallbackToHost
  );
  for (const candidate of candidates) {
    if (await hasNodeAndNpmInBinaryDir(candidate, platform, pathext)) {
      return candidate;
    }
  }
  return null;
}
