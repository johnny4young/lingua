/** User-approved filesystem scope persistence and read-only scope checks. */

import { app } from 'electron';
import { lstat, mkdir as mkdirFs, readFile, realpath, writeFile } from 'node:fs/promises';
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
  await persistFilesystemApprovals();
}

export async function rememberApprovedFile(absolutePath: string): Promise<void> {
  await loadFilesystemApprovals();
  approvedFiles.add(normalizeApprovalPath(absolutePath));
  await persistFilesystemApprovals();
}

export async function hasApprovedRoot(absolutePath: string): Promise<boolean> {
  await loadFilesystemApprovals();
  return approvedRoots.has(normalizeApprovalPath(absolutePath));
}

export async function hasApprovedFile(absolutePath: string): Promise<boolean> {
  await loadFilesystemApprovals();
  const normalized = normalizeApprovalPath(absolutePath);
  if (approvedFiles.has(normalized)) return true;
  // Files under an approved project root can be reopened individually for
  // recent-file/session restore flows without approving every child file.
  for (const root of approvedRoots) {
    if (!isPathWithinProject(normalized, root)) continue;
    if (await realPathStaysInside(normalized, root)) return true;
  }
  return false;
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
// Resolves symlinked ancestors even when the leaf was deleted; dangling symlinks fail closed.
async function resolveRealPathOrAncestor(absolutePath: string): Promise<string | null> {
  try {
    return await realpath(absolutePath);
  } catch {
    const entryStat = await lstat(absolutePath).catch(() => null);
    if (entryStat?.isSymbolicLink()) return null;
    const suffix: string[] = [];
    let current = absolutePath;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) return null;
      suffix.push(path.basename(current));
      current = parent;
      const realAncestor = await realpath(current).catch(() => null);
      if (realAncestor) {
        return path.join(realAncestor, ...suffix.reverse());
      }
      const ancestorStat = await lstat(current).catch(() => null);
      if (ancestorStat?.isSymbolicLink()) return null;
    }
  }
}

function sameCanonicalPathEqual(a: string, b: string): boolean {
  return isPathWithinProject(a, b) && isPathWithinProject(b, a);
}

async function resolveRootStatus(
  root: string
): Promise<{ kind: 'real'; realPath: string } | { kind: 'missing-virtual' } | { kind: 'blocked' }> {
  try {
    return { kind: 'real', realPath: await realpath(root) };
  } catch (error) {
    const stat = await lstat(root).catch(() => null);
    if (stat?.isSymbolicLink()) return { kind: 'blocked' };
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT' && stat === null) {
      return { kind: 'missing-virtual' };
    }
    return { kind: 'blocked' };
  }
}

async function matchesApprovedRootOrFileRealPath(
  realCandidate: string,
  allowAncestor: boolean
): Promise<boolean> {
  for (const root of approvedRoots) {
    const realRoot = await realpath(root).catch(() => null);
    if (!realRoot) continue;
    if (isPathWithinProject(realCandidate, realRoot)) return true;
    if (allowAncestor && isPathWithinProject(realRoot, realCandidate)) return true;
  }
  for (const file of approvedFiles) {
    const realFile = await resolveRealPathOrAncestor(file);
    if (realFile && sameCanonicalPathEqual(realCandidate, realFile)) return true;
  }
  return false;
}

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
    if (isPathWithinProject(normalized, root)) {
      const rootStatus = await resolveRootStatus(root);
      if (rootStatus.kind === 'blocked') continue;
      if (rootStatus.kind === 'missing-virtual') {
        const entryStat = await lstat(normalized).catch(() => null);
        if (!entryStat?.isSymbolicLink()) return true;
        continue;
      }
      const realCandidate = await resolveRealPathOrAncestor(normalized);
      if (realCandidate && isPathWithinProject(realCandidate, rootStatus.realPath)) return true;
      continue;
    }
    if (isPathWithinProject(root, normalized)) return true;
  }
  const realCandidate = await resolveRealPathOrAncestor(normalized);
  if (!realCandidate) return false;
  return matchesApprovedRootOrFileRealPath(realCandidate, true);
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
    if (!isPathWithinProject(normalized, root)) continue;
    const rootStatus = await resolveRootStatus(root);
    if (rootStatus.kind === 'blocked') continue;
    if (rootStatus.kind === 'missing-virtual') {
      const entryStat = await lstat(normalized).catch(() => null);
      if (!entryStat?.isSymbolicLink()) return true;
      continue;
    }
    const realCandidate = await resolveRealPathOrAncestor(normalized);
    if (realCandidate && isPathWithinProject(realCandidate, rootStatus.realPath)) return true;
  }
  const realCandidate = await resolveRealPathOrAncestor(normalized);
  if (!realCandidate) return false;
  return matchesApprovedRootOrFileRealPath(realCandidate, false);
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
}
