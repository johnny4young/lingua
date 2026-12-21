/**
 * Git diff bottom-panel sibling tab.
 *
 * Renders the Monaco diff editor with the HEAD version vs. the
 * working-tree version of the active tab's file. Auto-fetches on
 * mount + on every gitStore status flip + on every active-tab change.
 *
 * States:
 *   - `loading`     → "Loading diff..." placeholder.
 *   - `empty`       → "No changes to show." (clean file or untracked
 *                     with empty disk content).
 *   - `binary/cap`  → Truncated hint pinned above the diff editor.
 *   - `error`       → Soft "Couldn't load diff" — same shape as
 *                     console-side fallback for diff-fetch IPC error.
 *
 * Telemetry: `git.diff_panel_opened` fires once per panel
 * mount, gated by `panelIsActive` so a hidden mount (the panel exists
 * in the AppLayout sibling list but the user is on Console) does
 * not emit.
 *
 * Note: the Monaco diff editor lazy-loads the same Monaco instance
 * the main code editor uses. Mounting the panel is cheap because
 * Monaco's web worker is already booted; only the diff editor
 * decorations layer is incremental.
 */

import { DiffEditor } from '@monaco-editor/react';
import { defineCustomThemes } from './editorThemes';
import type * as monaco from 'monaco-editor';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { trackGitDiffPanelOpened } from '../../hooks/gitTelemetry';
import { useActiveTab } from '../../hooks/useActiveTab';
import { useGitStore } from '../../stores/gitStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useUIStore } from '../../stores/uiStore';
import { getActiveTab, useEditorStore } from '../../stores/editorStore';
import { registerSelectionTransferActions } from '../../utils/selectionTransfer';

interface DiffState {
  status: 'idle' | 'loading' | 'loaded' | 'error';
  originalContent: string;
  modifiedContent: string;
  truncated: boolean;
}

interface ResolvedDiffState {
  fileIdentityKey: string;
  requestKey: string;
  diff: DiffState;
}

const EMPTY_DIFF: DiffState = {
  status: 'idle',
  originalContent: '',
  modifiedContent: '',
  truncated: false,
};

export function GitDiffPanel() {
  const { t, i18n } = useTranslation();
  const [mountedDiff, setMountedDiff] = useState<{
    editor: monaco.editor.IStandaloneDiffEditor;
    fileIdentityKey: string;
  } | null>(null);
  const activeTab = useActiveTab();
  const posture = useGitStore((state) => state.posture);
  const fileEntry = useGitStore((state) =>
    activeTab?.filePath ? state.byFile.get(activeTab.filePath) : undefined
  );
  // auto-refresh on HEAD change. Subscribing
  // to `posture.commit` separately (instead of relying on the broader
  // posture object identity) means a HEAD change resolves to the
  // new commit hash via `applyHeadChange`, which flips this primitive,
  // which re-runs the diff-fetch effect below. Without this, the
  // user sees a stale diff after a sibling-terminal checkout until
  // they manually toggle the panel.
  const postureCommit = useGitStore((state) => state.posture?.commit);
  const theme = useSettingsStore((state) => state.editorTheme);
  const panelIsActive = useUIStore(
    (state) => state.activeBottomPanel === 'git-diff'
  );

  const [resolvedDiff, setResolvedDiff] = useState<ResolvedDiffState | null>(null);
  const gitBridge = window.lingua?.git;
  const fileIdentityKey =
    gitBridge && posture?.available && posture.repoRoot && activeTab?.filePath
      ? JSON.stringify([posture.repoRoot, activeTab.filePath])
      : null;
  const diffRequestKey = fileIdentityKey
    ? JSON.stringify([
        posture!.repoRoot,
        activeTab!.filePath,
        fileEntry?.updatedAt ?? null,
        postureCommit ?? null,
      ])
    : null;
  const hasCurrentResponse =
    diffRequestKey !== null && resolvedDiff?.requestKey === diffRequestKey;
  const canKeepPreviousDiff =
    diffRequestKey !== null &&
    !hasCurrentResponse &&
    resolvedDiff !== null &&
    resolvedDiff.fileIdentityKey === fileIdentityKey &&
    resolvedDiff.diff.status === 'loaded' &&
    (resolvedDiff.diff.originalContent.length > 0 ||
      resolvedDiff.diff.modifiedContent.length > 0);
  const isRefreshing = canKeepPreviousDiff;
  const diff: DiffState =
    diffRequestKey === null
      ? EMPTY_DIFF
      : hasCurrentResponse
        ? resolvedDiff.diff
        : canKeepPreviousDiff
          ? resolvedDiff.diff
          : { ...EMPTY_DIFF, status: 'loading' as const };
  const hasDiffContent =
    diff.status === 'loaded' &&
    (diff.originalContent.length > 0 || diff.modifiedContent.length > 0);

  // Drop cached diff when leaving a file (switch to another file or untitled tab)
  // while preserving stale-while-revalidate across same-file saves and HEAD updates.
  useEffect(() => {
    if (!fileIdentityKey) return;
    return () => {
      setResolvedDiff(null);
    };
  }, [fileIdentityKey]);

  // Clear mounted editor reference whenever the DiffEditor wrapper unmounts.
  const diffEditorContainerRef = useCallback((node: HTMLDivElement | null) => {
    if (!node) setMountedDiff(null);
  }, []);

  useEffect(() => {
    if (!mountedDiff || mountedDiff.fileIdentityKey !== fileIdentityKey || !hasDiffContent) {
      return;
    }
    // The original/HEAD side is intentionally excluded: transfer only the
    // modified editor's explicit selection, never hidden source from HEAD.
    return registerSelectionTransferActions(
      mountedDiff.editor.getModifiedEditor(),
      () => getActiveTab(useEditorStore.getState()),
      {
        reference: t('editor.selectionTransfer.reference.label'),
        context: t('editor.selectionTransfer.context.label'),
      }
    );
  }, [mountedDiff, fileIdentityKey, hasDiffContent, i18n.language, t]);

  // Fire the panel-opened telemetry once per mount lifecycle when the
  // panel is actually visible. Using `panelIsActive` as the gate
  // prevents a hidden mount (the bottom panel keeps siblings in the DOM for
  // animation purposes) from inflating the metric.
  const telemetryFiredRef = useRef(false);
  useEffect(() => {
    if (panelIsActive && !telemetryFiredRef.current) {
      telemetryFiredRef.current = true;
      trackGitDiffPanelOpened();
    }
  }, [panelIsActive]);

  // Fetch diff content when the active tab + fileEntry change. The
  // fileEntry dep means a status flip (modified → clean → modified)
  // re-fetches automatically.
  useEffect(() => {
    if (!gitBridge || !posture?.repoRoot || !activeTab?.filePath || !diffRequestKey || !fileIdentityKey) {
      return;
    }
    const repoRoot = posture.repoRoot;
    const filePath = activeTab.filePath;
    let cancelled = false;
    gitBridge
      .diff(repoRoot, filePath)
      .then((result) => {
        if (cancelled) return;
        setResolvedDiff({
          fileIdentityKey,
          requestKey: diffRequestKey,
          diff: {
            status: 'loaded',
            originalContent: result.originalContent,
            modifiedContent: result.modifiedContent,
            truncated: result.truncated,
          },
        });
      })
      .catch(() => {
        if (cancelled) return;
        setResolvedDiff({
          fileIdentityKey,
          requestKey: diffRequestKey,
          diff: {
            status: 'error',
            originalContent: '',
            modifiedContent: '',
            truncated: false,
          },
        });
      });
    return () => {
      cancelled = true;
    };
    // `postureCommit` invalidates the
    // memo on HEAD-change so the diff re-fetches against the new
    // HEAD revision. Including it as a dep avoids the cost of a
    // tree-wide subscription on the whole posture object.
  }, [
    diffRequestKey,
    fileIdentityKey,
    gitBridge,
    posture?.repoRoot,
    activeTab?.filePath,
  ]);

  const monacoLanguage = useMemo(() => {
    const lang = activeTab?.language;
    if (!lang) return undefined;
    // Map Lingua language ids to Monaco language ids. The Monaco
    // builtins cover the common case; unknown languages fall back
    // to `plaintext` which still produces a usable side-by-side view.
    const MAP: Record<string, string> = {
      javascript: 'javascript',
      typescript: 'typescript',
      python: 'python',
      ruby: 'ruby',
      go: 'go',
      rust: 'rust',
      lua: 'lua',
    };
    return MAP[lang] ?? 'plaintext';
  }, [activeTab?.language]);

  if (!posture?.available) {
    // The panel mount itself is conditional in AppLayout, but
    // defense-in-depth: if a sibling render leaks an inactive
    // posture state, fall back to the empty hint.
    return (
      <EmptyHint
        title={t('editor.git.diffPanel.title')}
        body={t('editor.git.diffPanel.unavailable')}
      />
    );
  }

  if (!activeTab?.filePath) {
    return (
      <EmptyHint
        title={t('editor.git.diffPanel.title')}
        body={t('editor.git.diffPanel.noActiveFile')}
      />
    );
  }

  if (diff.status === 'loading') {
    return (
      <EmptyHint
        title={t('editor.git.diffPanel.title')}
        body={t('editor.git.diffPanel.loading')}
      />
    );
  }

  if (diff.status === 'error') {
    return (
      <EmptyHint
        title={t('editor.git.diffPanel.title')}
        body={t('editor.git.diffPanel.error')}
      />
    );
  }

  // Clean / clean-untracked → empty hint instead of an empty diff
  // editor (an empty Monaco diff editor draws two grey panes which
  // reads as "broken" to most users).
  const cleanAndEmpty =
    diff.originalContent.length === 0 &&
    diff.modifiedContent.length === 0;
  if (cleanAndEmpty) {
    return (
      <EmptyHint
        title={t('editor.git.diffPanel.title')}
        body={t('editor.git.diffPanel.empty')}
      />
    );
  }

  return (
    <div
      data-testid="git-diff-panel"
      aria-busy={isRefreshing || undefined}
      className="flex h-full flex-col overflow-hidden"
    >
      <header className="flex items-center justify-between gap-2 border-b border-border px-3 py-1.5 text-body-sm">
        <span className="font-medium">
          {t('editor.git.diffPanel.title')}
        </span>
        {diff.truncated ? (
          <span
            data-testid="git-diff-panel-truncated"
            className="text-amber-600 dark:text-amber-300"
          >
            {t('editor.git.diffPanel.truncatedHint')}
          </span>
        ) : null}
      </header>
      <div ref={diffEditorContainerRef} className="flex-1 min-h-0">
        <DiffEditor
          key={fileIdentityKey ?? undefined}
          onMount={(editor) => {
            if (!fileIdentityKey) return;
            setMountedDiff({ editor, fileIdentityKey });
            editor.onDidDispose?.(() => {
              setMountedDiff((prev) => (prev?.editor === editor ? null : prev));
            });
          }}
          height="100%"
          original={diff.originalContent}
          modified={diff.modifiedContent}
          language={monacoLanguage}
          // Monaco themes are global: the user's theme keeps every open editor on it.
          beforeMount={defineCustomThemes}
          theme={theme}
          options={{
            readOnly: true,
            renderSideBySide: true,
            // The panel is read-only; a future change might enable
            // inline edits with stage/unstage actions.
            originalEditable: false,
            scrollBeyondLastLine: false,
            minimap: { enabled: false },
            fontLigatures: true,
            renderOverviewRuler: false,
            // The bottom panel is short; word wrap helps users see
            // wide changes without horizontal scrolling.
            wordWrap: 'on',
            markdownImages: { allowedOrigins: [] },
          }}
        />
      </div>
    </div>
  );
}

interface EmptyHintProps {
  title: string;
  body: string;
}

function EmptyHint({ title, body }: EmptyHintProps) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 px-4 py-6 text-center text-body">
      <div className="font-medium">{title}</div>
      <div className="text-muted">{body}</div>
    </div>
  );
}
