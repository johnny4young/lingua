/**
 * Shared read-only Git contracts crossing main, preload, and renderer.
 *
 * Keeping these shapes outside the Electron implementation lets the ambient
 * bridge declarations alias one canonical source instead of copying the IPC
 * payloads into every surface.
 */

export interface GitDetectResult {
  installed: boolean;
  /** `git --version` output, for example `git version 2.45.2`. */
  version?: string;
  /** Absolute path of the repository root. */
  repoRoot?: string;
  /** Current branch name. Absent on detached HEAD. */
  branch?: string;
  /** Diagnostic message when Git detection fails. */
  error?: string;
}

export type GitFileStatusKind = 'clean' | 'modified' | 'untracked' | 'unknown';

export interface GitFileStatus {
  status: GitFileStatusKind;
  /** Lines added; absent for untracked files. */
  insertions?: number;
  /** Lines removed; absent for untracked files. */
  deletions?: number;
  /** Canonical file path (parent symlink resolved) for matching watcher events. */
  canonicalPath?: string;
}

/** A changed path relative to the queried folder; untracked folders end in `/`, and `''` is the folder itself. */
export type GitChangedStatus = Extract<GitFileStatusKind, 'modified' | 'untracked'>;

export interface GitChangedPath {
  path: string;
  status: GitChangedStatus;
}

export interface GitFolderChanges {
  paths: GitChangedPath[];
  /** True when the list stopped at the entry cap. */
  truncated: boolean;
}

export interface GitFileDiff {
  /** Content from HEAD, or empty for an untracked file or missing HEAD. */
  originalContent: string;
  /** Current on-disk content, or empty when the file is deleted. */
  modifiedContent: string;
  /** True when either side reached the configured diff byte cap. */
  truncated: boolean;
}

export interface GitHeadChangePayload {
  repoRoot: string;
  /** `null` explicitly clears a previously known branch on detached HEAD. */
  branch?: string | null;
  commit?: string;
  branchChanged: boolean;
}

export interface GitHeadWatcherDiagnostic {
  repoRoot: string;
  reason: 'give-up' | 'resolve-error';
}

/** The index changed, as `git add` or `git reset` do; refresh changed paths. */
export interface GitIndexChangePayload {
  repoRoot: string;
}

/** Public bridge name retained for compatibility with the ambient API. */
export type GitHeadWatcherFailurePayload = GitHeadWatcherDiagnostic;
