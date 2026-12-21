/** User-approved filesystem scope persistence and read-only scope checks. */

import { app } from 'electron';
import { mkdir as mkdirFs, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isPathWithinProject } from '../permissions';

interface FilesystemApprovalsFile {
  version: 1;
  roots: string[];
  files: string[];
}

const FILESYSTEM_APPROVALS_FILENAME = 'filesystem-approvals.json';

// Approval persistence is only a convenience layer for recent projects/files.
// Authority still comes from minting a fresh process-local rootId and routing
// every later operation through resolveCapabilityPath.
let filesystemApprovalsLoaded = false;
let approvedRoots = new Set<string>();
let approvedFiles = new Set<string>();
// Real paths of approved entries, so a lexical miss does not re-resolve every approval.
let realApprovalCache = new Map<string, Promise<string | null>>();

function normalizeApprovalPath(absolutePath: string): string {
  return path.normalize(path.resolve(absolutePath));
}

function approvalsFilePath(): string | null {
  if (typeof app?.getPath !== 'function') return null;
  try {
    return path.join(app.getPath('userData'), FILESYSTEM_APPROVALS_FILENAME);
  } catch {
    return null;
  }
}

async function loadFilesystemApprovals(): Promise<void> {
  if (filesystemApprovalsLoaded) return;
  filesystemApprovalsLoaded = true;
  const filePath = approvalsFilePath();
  if (!filePath) return;

  try {
    const raw = await readFile(filePath, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<FilesystemApprovalsFile>;
    if (parsed.version !== 1) return;
    approvedRoots = new Set(
      (parsed.roots ?? [])
        .filter((entry): entry is string => typeof entry === 'string')
        .map(normalizeApprovalPath)
    );
    approvedFiles = new Set(
      (parsed.files ?? [])
        .filter((entry): entry is string => typeof entry === 'string')
        .map(normalizeApprovalPath)
    );
    realApprovalCache = new Map();
  } catch {
    // Missing or corrupt approval state should degrade to prompting the
    // user again, not to reopening arbitrary paths.
  }
}

async function persistFilesystemApprovals(): Promise<void> {
  const filePath = approvalsFilePath();
  if (!filePath) return;
  try {
    await mkdirFs(path.dirname(filePath), { recursive: true });
    const payload: FilesystemApprovalsFile = {
      version: 1,
      roots: [...approvedRoots].sort(),
      files: [...approvedFiles].sort(),
    };
    await writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8');
  } catch {
    // Persistence is convenience, not authority. The current process
    // still keeps the approval; the next boot will require a fresh pick.
  }
}

export async function rememberApprovedRoot(absolutePath: string): Promise<void> {
  await loadFilesystemApprovals();
  approvedRoots.add(normalizeApprovalPath(absolutePath));
  realApprovalCache = new Map();
  await persistFilesystemApprovals();
}

export async function rememberApprovedFile(absolutePath: string): Promise<void> {
  await loadFilesystemApprovals();
  approvedFiles.add(normalizeApprovalPath(absolutePath));
  realApprovalCache = new Map();
  await persistFilesystemApprovals();
}

/**
 * Real directory to pin on a reopened root capability, or null when the path is
 * not approved. A lexical miss still matches a symlink alias whose real path
 * equals an approved root's real path; it never matches a new location.
 */
export async function approvedRootRealPath(absolutePath: string): Promise<string | null> {
  await loadFilesystemApprovals();
  const normalized = normalizeApprovalPath(absolutePath);
  if (approvedRoots.has(normalized)) return (await realPathOrNull(normalized)) ?? normalized;
  const roots = [...approvedRoots];
  const realRoots = await Promise.all(roots.map(realApprovedRoot));
  const realCandidate = await resolveAliasCandidate(
    absolutePath,
    normalized,
    roots,
    [...roots, ...realRoots],
    realPathOrNull
  );
  if (!realCandidate) return null;
  for (const [index, root] of roots.entries()) {
    const cached = realRoots[index];
    if (!cached || !isSamePath(realCandidate, cached)) continue;
    // The cache only narrows the search; the match is confirmed against the live link.
    const live = refreshCachedRealPath(`root:${root}`, await realPathOrNull(root));
    if (live && isSamePath(realCandidate, live)) return realCandidate;
  }
  return null;
}

/**
 * Real parent directory to pin on a reopened file capability, or null when the
 * file is not approved. Only ancestors resolve: a link on the file itself must
 * be approved under its own path, and a file under an approved root must also
 * resolve inside it.
 */
export async function approvedFileRealParent(absolutePath: string): Promise<string | null> {
  await loadFilesystemApprovals();
  const normalized = normalizeApprovalPath(absolutePath);
  if (approvedFiles.has(normalized)) return (await realParentOf(normalized)) ?? path.dirname(normalized);
  const files = [...approvedFiles];
  const roots = [...approvedRoots];
  const [realFiles, realRoots] = await Promise.all([
    Promise.all(files.map(realApprovedFile)),
    Promise.all(roots.map(realApprovedRoot)),
  ]);
  const realParent = await resolveAliasCandidate(
    absolutePath,
    normalized,
    roots,
    [...files, ...roots, ...realFiles, ...realRoots],
    realParentOf
  );
  if (!realParent) return null;
  const candidate = path.join(realParent, path.basename(normalized));
  for (const [index, file] of files.entries()) {
    const cached = realFiles[index];
    if (!cached || !isSamePath(candidate, cached)) continue;
    const live = refreshCachedRealPath(`file:${file}`, await resolveApprovedFile(file));
    if (live && isSamePath(candidate, live)) return realParent;
  }
  for (const [index, root] of roots.entries()) {
    const cached = realRoots[index];
    if (!cached || !isPathWithinProject(candidate, cached)) continue;
    const [resolvedRoot, realFile] = await Promise.all([realPathOrNull(root), realPathOrNull(candidate)]);
    const liveRoot = refreshCachedRealPath(`root:${root}`, resolvedRoot);
    if (liveRoot && realFile && isPathWithinProject(candidate, liveRoot) && isPathWithinProject(realFile, liveRoot)) {
      return realParent;
    }
  }
  return null;
}

// Outside approved roots, network, device and automount paths stay lexical-only:
// resolving \\host\share or /net/host would reach a remote host before any approval matched.
const NETWORK_OR_DEVICE_PATH = /^[\\/]{2}/u;
const AUTOMOUNT_PATH = /^[\\/](?:net|network|misc)(?:[\\/]|$)/iu;

/**
 * Resolve a lexical miss only when it sits inside an approved root, or is a
 * local path on the volume of some approval.
 */
async function resolveAliasCandidate(
  rawPath: string,
  normalized: string,
  roots: ReadonlyArray<string>,
  anchors: ReadonlyArray<string | null>,
  resolve: (candidate: string) => Promise<string | null>
): Promise<string | null> {
  if (!roots.some(root => isPathWithinProject(normalized, root))) {
    if ([rawPath, normalized].some(value => NETWORK_OR_DEVICE_PATH.test(value) || AUTOMOUNT_PATH.test(value))) {
      return null;
    }
    const volume = volumeOf(normalized);
    if (!anchors.some(anchor => anchor !== null && volumeOf(anchor) === volume)) return null;
  }
  return resolve(normalized);
}

function volumeOf(absolutePath: string): string {
  const root = path.parse(absolutePath).root;
  return process.platform === 'win32' ? root.toLowerCase() : root;
}

// Unresolvable entries are not cached, so an approval that was unmounted at first lookup recovers.
function cachedRealPath(key: string, resolve: () => Promise<string | null>): Promise<string | null> {
  const cache = realApprovalCache;
  const existing = cache.get(key);
  if (existing) return existing;
  const pending: Promise<string | null> = resolve().then(resolved => {
    if (resolved === null && cache.get(key) === pending) cache.delete(key);
    return resolved;
  });
  cache.set(key, pending);
  return pending;
}

function refreshCachedRealPath(key: string, live: string | null): string | null {
  if (live === null) realApprovalCache.delete(key);
  else realApprovalCache.set(key, Promise.resolve(live));
  return live;
}

function realApprovedRoot(root: string): Promise<string | null> {
  return cachedRealPath(`root:${root}`, () => realPathOrNull(root));
}

function realApprovedFile(file: string): Promise<string | null> {
  return cachedRealPath(`file:${file}`, () => resolveApprovedFile(file));
}

async function resolveApprovedFile(file: string): Promise<string | null> {
  const realParent = await realParentOf(file);
  return realParent ? path.join(realParent, path.basename(file)) : null;
}

async function realParentOf(filePath: string): Promise<string | null> {
  return realPathOrNull(path.dirname(filePath));
}

// A path that cannot be resolved (missing, unreadable, looping) never matches.
async function realPathOrNull(absolutePath: string): Promise<string | null> {
  try {
    return path.normalize(await realpath(absolutePath));
  } catch {
    return null;
  }
}

function isSamePath(a: string, b: string): boolean {
  return isPathWithinProject(a, b) && isPathWithinProject(b, a);
}

// A file capability is rooted at the file's own parent, so a symlinked
// directory inside the project would otherwise move the grant outside it.
async function realPathStaysInside(filePath: string, root: string): Promise<boolean> {
  try {
    const [realFile, realRoot] = await Promise.all([realpath(filePath), realpath(root)]);
    return isPathWithinProject(realFile, realRoot);
  } catch {
    return false;
  }
}

/**
 * True when `absolutePath` intersects the user-approved filesystem scope:
 * it IS an approved root (or exactly an approved file), lives INSIDE an
 * approved root, or is an ANCESTOR of an approved root. The ancestor arm
 * exists for the git read-only layer, where the repository toplevel of an
 * approved project subfolder legitimately sits ABOVE the approved root
 * (monorepo case: project opened at repo/packages/app, repoRoot = repo).
 *
 * Read-only consumers outside the rootId capability system (the git:*
 * handlers) gate on this so a compromised renderer cannot point them at
 * arbitrary disk locations — closing the one IPC door that previously
 * accepted raw absolute paths with no approval check, and aligning git
 * with the defense-in-depth posture.
 */
export async function pathIntersectsApprovedScope(
  absolutePath: string
): Promise<boolean> {
  await loadFilesystemApprovals();
  const normalized = normalizeApprovalPath(absolutePath);
  if (approvedRoots.has(normalized) || approvedFiles.has(normalized)) {
    return true;
  }
  for (const root of approvedRoots) {
    // Inside an approved root, or an ancestor of one. Intentionally NOT
    // widened to ancestors of approved single files: the git layer only
    // ever operates on project roots, and narrower is safer.
    if (isPathWithinProject(normalized, root)) return true;
    if (isPathWithinProject(root, normalized)) return true;
  }
  return false;
}

/**
 * Stricter, containment-only variant of `pathIntersectsApprovedScope` for
 * consumers that read FILE CONTENTS off disk (git:status / git:diff). The
 * path must BE an approved root/file or live INSIDE an approved root. The
 * ancestor arm is intentionally absent: a repo toplevel sitting above the
 * approved project is a legitimate repoRoot argument, but being an ancestor
 * must never be enough to read arbitrary sibling files outside the approved
 * subtree (unversioned monorepo secrets included).
 */
export async function pathInsideApprovedScope(
  absolutePath: string
): Promise<boolean> {
  await loadFilesystemApprovals();
  const normalized = normalizeApprovalPath(absolutePath);
  if (approvedRoots.has(normalized) || approvedFiles.has(normalized)) {
    return true;
  }
  for (const root of approvedRoots) {
    if (isPathWithinProject(normalized, root)) return true;
  }
  return false;
}

/**
 * `pathInsideApprovedScope` after symlinks: the real path must stay inside
 * the real approved root, so a link in the project cannot reach a sibling.
 */
export async function realPathInsideApprovedScope(
  absolutePath: string
): Promise<boolean> {
  await loadFilesystemApprovals();
  const normalized = normalizeApprovalPath(absolutePath);
  for (const root of approvedRoots) {
    if (isPathWithinProject(normalized, root) && (await realPathStaysInside(normalized, root))) return true;
  }
  return false;
}

export function _resetFilesystemApprovalsForTests(): void {
  filesystemApprovalsLoaded = false;
  approvedRoots = new Set();
  approvedFiles = new Set();
  realApprovalCache = new Map();
}
