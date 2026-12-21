/**
 * per-file git status driver.
 *
 * Subscribes to:
 *   1. `useGitStore.posture` — re-queries open tabs after a folder
 *      switch so previous statuses don't bleed into the new repo.
 *   2. `useEditorStore.tabs` — queries any newly-opened tab's
 *      status once mount lands. Closed tabs evict their cached
 *      status to keep memory bounded.
 *   3. `window.lingua.fs.onChanged` — debounced re-query on every
 *      external change matching an open tab path.
 *
 * Implementation notes:
 *
 *   - Per-file debounce of 300 ms keeps the spawn rate sane under a
 *     keystroke burst (Monaco saves dirty buffers asynchronously
 *     through the file system, which then fires `fs:changed`).
 *   - One concurrent IPC trip per file at most. New events arriving
 *     while a query is in-flight reset the debounce timer; the
 *     next-tick query batches the bursty changes into a single
 *     status read after the in-flight query lands.
 *   - Magic-comment opt-out (`// @git-ignore-status`) is checked
 *     against the live tab content so a user can toggle suppression
 *     without saving.
 *   - An earlier change removed the settings master toggle; the per-file
 *     magic-comment directive is the opt-out that prevents spawns.
 */

import { useEffect, useRef } from 'react';
import { gitStatusSuppressedByMagicComment } from '../utils/gitMagicCommentPolicy';
import { joinAbsolute, sameDisplayFilePath } from '../utils/filePath';
import { useEditorStore } from '../stores/editorStore';
import { useGitStore } from '../stores/gitStore';
import { useProjectStore } from '../stores/projectStore';
import type { FileTab } from '../types/editor';

const GIT_STATUS_DEBOUNCE_MS = 300;

interface PendingQuery {
  timer: number | null;
  inFlight: boolean;
  needsRefresh: boolean;
}

function shouldQueryFor(tab: FileTab): boolean {
  if (!tab.filePath) return false;
  // Skip the per-file query when the user has dropped the magic
  // comment in the buffer. The pill render still respects the
  // setting separately, but skipping the IPC keeps the spawn rate
  // honest on opt-out files.
  if (gitStatusSuppressedByMagicComment(tab.language ?? '', tab.content)) {
    return false;
  }
  return true;
}

function sameCanonicalPath(
  a: string | undefined,
  b: string | undefined
): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const platform = window.lingua?.platform;
  if (platform !== 'darwin' && platform !== 'win32') return false;
  return a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase();
}

/** Watcher paths are posix and project-relative; a tab picked outside the tree carries its own rootId. */
function isChangedTab(
  tab: FileTab,
  event: { rootId: string; relativePath: string; canonicalPath?: string },
  projectRootPath: string | null,
  canonicalPathByFile: ReadonlyMap<string, string>
): boolean {
  if (!event.relativePath || !tab.filePath) return false;
  if (tab.rootId === event.rootId && tab.relativePath === event.relativePath) {
    return true;
  }
  const tabCanonical = canonicalPathByFile.get(tab.filePath);
  if (event.canonicalPath && tabCanonical && sameCanonicalPath(tabCanonical, event.canonicalPath)) {
    return true;
  }
  if (tab.rootId === event.rootId && sameCanonicalPath(tab.relativePath, event.relativePath)) {
    return true;
  }
  if (projectRootPath && sameDisplayFilePath(tab.filePath, joinAbsolute(projectRootPath, event.relativePath))) {
    return true;
  }
  return Boolean(event.canonicalPath && sameCanonicalPath(tab.filePath, event.canonicalPath));
}

export function useGitStatus(): void {
  // Fold to a primitive: subscribing to `state.tabs` re-renders this
  // hook's host (AppChrome) AND tears down / re-subscribes the watcher
  // effect below on every keystroke (updateContent rebuilds the array).
  // Only the set of open file paths matters for (re)priming; the live
  // tab list — including the content-based magic-comment suppression —
  // is read imperatively at event time via getState().
  const tabFilePathsKey = useEditorStore((state) =>
    state.tabs.map((tab) => tab.filePath ?? '').join('\n')
  );
  const posture = useGitStore((state) => state.posture);
  const currentProjectRootId = useProjectStore(
    (state) => state.currentProject?.rootId ?? null
  );

  // Per-file debounce + in-flight tracking. Keyed by absolute
  // filePath; survives tab-list changes so opening/closing another tab
  // never drops pending refreshes for files in the same repo.
  const pendingRef = useRef<Map<string, PendingQuery>>(new Map());
  const canonicalPathByFileRef = useRef<Map<string, string>>(new Map());
  const repoEpochRef = useRef(0);
  const enqueueRef = useRef<((filePath: string) => void) | null>(null);

  // Advance repoEpoch and clear pending timers whenever the repo/project
  // boundary changes (or on unmount), not on tab additions/removals.
  useEffect(() => {
    const pending = pendingRef.current;
    const canonicalPaths = canonicalPathByFileRef.current;
    return () => {
      repoEpochRef.current += 1;
      for (const entry of pending.values()) {
        if (entry.timer !== null) {
          window.clearTimeout(entry.timer);
        }
      }
      pending.clear();
      canonicalPaths.clear();
    };
  }, [posture?.available, posture?.repoRoot, currentProjectRootId]);

  useEffect(() => {
    const bridge = window.lingua?.git;
    if (!bridge) return;
    if (!posture?.available || !posture.repoRoot) return;
    const repoRoot = posture.repoRoot;

    const { setFileStatus } = useGitStore.getState();

    const enqueue = (filePath: string): void => {
      let entry = pendingRef.current.get(filePath);
      if (!entry) {
        entry = {
          timer: null,
          inFlight: false,
          needsRefresh: false,
        };
        pendingRef.current.set(filePath, entry);
      }
      if (entry.timer !== null) {
        window.clearTimeout(entry.timer);
      }
      if (entry.inFlight) {
        entry.needsRefresh = true;
      }
      const scheduledEpoch = repoEpochRef.current;
      entry.timer = window.setTimeout(async () => {
        entry.timer = null;
        if (repoEpochRef.current !== scheduledEpoch || pendingRef.current.get(filePath) !== entry) {
          return;
        }
        if (entry.inFlight) {
          // Another tick is already executing for this file. Keep a
          // sticky refresh marker on the SAME entry object so the
          // in-flight completion schedules one more read.
          entry.needsRefresh = true;
          return;
        }
        entry.inFlight = true;
        const runEpoch = repoEpochRef.current;
        try {
          const status = await bridge.status(repoRoot, filePath);
          if (repoEpochRef.current !== runEpoch || pendingRef.current.get(filePath) !== entry) {
            return;
          }
          if (status.canonicalPath) {
            canonicalPathByFileRef.current.set(filePath, status.canonicalPath);
          }
          setFileStatus(filePath, {
            status: status.status,
            ...(typeof status.insertions === 'number'
              ? { insertions: status.insertions }
              : {}),
            ...(typeof status.deletions === 'number'
              ? { deletions: status.deletions }
              : {}),
            updatedAt: Date.now(),
          });
        } catch {
          if (repoEpochRef.current !== runEpoch || pendingRef.current.get(filePath) !== entry) {
            return;
          }
          // Soft-fail to `unknown` — better than a stale state.
          setFileStatus(filePath, {
            status: 'unknown',
            updatedAt: Date.now(),
          });
        } finally {
          entry.inFlight = false;
          if (entry.needsRefresh) {
            entry.needsRefresh = false;
            if (repoEpochRef.current === runEpoch && pendingRef.current.get(filePath) === entry) {
              enqueueRef.current?.(filePath);
            }
          }
        }
      }, GIT_STATUS_DEBOUNCE_MS);
    };
    enqueueRef.current = enqueue;

    // On posture change, prime the cache for every currently-open
    // tab whose filePath is under the new repoRoot.
    for (const tab of useEditorStore.getState().tabs) {
      if (!shouldQueryFor(tab)) continue;
      enqueue(tab.filePath as string);
    }

    // Watcher subscription. Debounced per file; only fires for
    // paths that map to an open tab to avoid status queries for
    // background files the user isn't looking at.
    const unsubscribe = window.lingua.fs.onChanged((event) => {
      if (currentProjectRootId && event.rootId !== currentProjectRootId) return;
      const projectRootPath = useProjectStore.getState().currentProject?.rootPath ?? null;
      for (const tab of useEditorStore.getState().tabs) {
        if (!shouldQueryFor(tab)) continue;
        if (isChangedTab(tab, event, projectRootPath, canonicalPathByFileRef.current)) {
          enqueue(tab.filePath as string);
        }
      }
    });

    return () => {
      unsubscribe();
      if (enqueueRef.current === enqueue) enqueueRef.current = null;
    };
  }, [posture?.available, posture?.repoRoot, tabFilePathsKey, currentProjectRootId]);

  // Evict cached status entries and cancel pending queries for closed tabs
  // so stale in-flight IPC cannot re-insert closed files into byFile.
  useEffect(() => {
    const openPaths = new Set(
      useEditorStore
        .getState()
        .tabs.map((tab) => tab.filePath)
        .filter((p): p is string => Boolean(p))
    );
    const pending = pendingRef.current;
    for (const [filePath, entry] of pending.entries()) {
      if (!openPaths.has(filePath)) {
        if (entry.timer !== null) {
          window.clearTimeout(entry.timer);
          entry.timer = null;
        }
        entry.needsRefresh = false;
        pending.delete(filePath);
      }
    }
    const canonicalPaths = canonicalPathByFileRef.current;
    for (const filePath of canonicalPaths.keys()) {
      if (!openPaths.has(filePath)) {
        canonicalPaths.delete(filePath);
      }
    }
    const { byFile, evictFile } = useGitStore.getState();
    for (const filePath of byFile.keys()) {
      if (!openPaths.has(filePath)) {
        evictFile(filePath);
      }
    }
  }, [tabFilePathsKey]);
}
