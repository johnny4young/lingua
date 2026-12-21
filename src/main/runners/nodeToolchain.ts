import { access, readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { resolveHostExecutable } from './hostExecutable';
import { detectNativeRuntimeVersion } from './nativeRuntimeDetection';
import { withBinaryDirOnPath } from './toolchainBinary';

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

async function hasNodeAndNpmBeside(
  nodeBinary: string,
  platform: NodeJS.Platform,
  pathext: string | undefined
): Promise<boolean> {
  const dir = (platform === 'win32' ? path.win32 : path.posix).dirname(nodeBinary);
  const isolatedEnv: NodeJS.ProcessEnv = { PATH: dir, ...(pathext ? { PATHEXT: pathext } : {}) };
  const [node, npm] = await Promise.all([
    resolveHostExecutable(['node'], isolatedEnv, platform),
    resolveHostExecutable(['npm'], isolatedEnv, platform),
  ]);
  return node !== null && npm !== null;
}

/**
 * A GUI launch can miss the version manager's PATH, and npm's launcher needs
 * `node` beside it, so prepend the first install folder holding both whose
 * `node` answers `--version` (stale version-manager shims exist but fail).
 */
export async function withNodeToolchainOnPath(
  env: NodeJS.ProcessEnv,
  options: { platform?: NodeJS.Platform; hostEnv?: NodeJS.ProcessEnv } = {}
): Promise<NodeJS.ProcessEnv> {
  const platform = options.platform ?? process.platform;
  const [npm, node] = await Promise.all([
    resolveHostExecutable(['npm'], env, platform),
    resolveHostExecutable(['node'], env, platform),
  ]);
  if (npm !== null && node !== null) return env;
  const lookupEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...env, ...options.hostEnv })) {
    if (typeof value === 'string') lookupEnv[key] = value;
  }
  const fallbackToHost = options.hostEnv === undefined && platform === process.platform;
  const pathext = lookupEnv.PATHEXT;
  for (const candidate of await nodeBinaryCandidates(lookupEnv, undefined, platform, fallbackToHost)) {
    if (!(await hasNodeAndNpmBeside(candidate, platform, pathext))) continue;
    const candidateEnv = withBinaryDirOnPath(env, candidate, platform);
    const probe = await detectNativeRuntimeVersion({
      command: candidate,
      env: candidateEnv,
      killEscalationMs: 200,
    });
    if (probe.version !== null) return candidateEnv;
  }
  return env;
}
