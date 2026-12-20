import type { EditorState } from '../types/editor';
import i18next from 'i18next';
import { useProjectStore } from './projectStore';
import { useDependencyDetectionStore } from './dependencyDetectionStore';
import { useRecipeStore } from './recipeStore';
import { useNotebookStore } from './notebookStore';
import { notebookDocumentSnapshot } from './notebookDocumentPersistence';
import { currentEffectiveTier } from './licenseSelectors';
import { isLanguageAllowed, withinTabBudget } from '../../shared/entitlements';
import { pushUpsellNotice } from '../utils/upsellNotice';
import { trackEvent } from '../utils/telemetry';
import type { EditorGet, EditorSet } from './editorStoreContext';
import {
  runtimeModeForNewTab,
  runtimeModeForRestoredTab,
  workflowModeForNewTab,
  workflowModeForRestoredTab,
} from './editorModeHelpers';
import {
  budgetedTabCount,
  dropAutoLogIfUnsupported,
  dropStdinIfUnsupported,
  isWorkspaceTab,
} from './editorTabUtils';
import { getActiveTab } from './editorSelectors';
import { asRootId } from '../../shared/fs/brandedIds';
import { sameDisplayFilePath } from '../utils/filePath';

/**
 * tab-lifecycle action factory for the editor store.
 *
 * Bundles the create / restore / remove / focus / duplicate actions plus the
 * reveal plumbing, `setTabLanguage`, and `markSaved`. The SQL / HTTP / Utilities / notebook
 * workspace openers live in `editorWorkspaceActions`. `createTabActions(set,
 * get)` receives the exact zustand `set`/`get` the `create()` callback would,
 * and returns the matching slice of `EditorState`; cross-factory calls (e.g.
 * `duplicateActiveTab` → `get().addTab`) resolve against the fully-assembled
 * store at call time, so behaviour is identical to the pre-split inline
 * definitions. The lazy `notebookSession` import inside `removeTab` is
 * preserved so the static module graph still does not pull `runnerManager`
 * (and its `esbuild-wasm` import) into every editor-store consumer.
 */
export function createTabActions(
  set: EditorSet,
  get: EditorGet
): Pick<
  EditorState,
  | 'requestReveal'
  | 'clearPendingReveal'
  | 'addTab'
  | 'restoreTabs'
  | 'removeTab'
  | 'setActiveTab'
  | 'setTabLanguage'
  | 'duplicateActiveTab'
  | 'markSaved'
> {
  return {
    requestReveal: target => {
      // `line` must be at least 1 — Monaco rejects 0-indexed positions. We clamp
      // defensively so upstream surfaces (Project Search, Go to Symbol) can stay
      // agnostic about Monaco's 1-indexed contract.
      if (!target.filePath && !target.tabId) {
        throw new Error('requestReveal requires either filePath or tabId');
      }
      const safeLine = Math.max(1, Math.floor(target.line));
      const safeColumn =
        target.column === undefined ? undefined : Math.max(1, Math.floor(target.column));
      set({
        pendingReveal: {
          filePath: target.filePath,
          tabId: target.tabId,
          line: safeLine,
          column: safeColumn,
          ...(target.endLine !== undefined
            ? {
                endLine: Math.max(safeLine, Math.floor(target.endLine)),
                endColumn: Math.max(1, Math.floor(target.endColumn ?? safeColumn ?? 1)),
              }
            : {}),
        },
      });
    },

    clearPendingReveal: () => set({ pendingReveal: null }),

    addTab: tab => {
      const { tabs } = get();
      if (!isLanguageAllowed(currentEffectiveTier(), tab.language)) {
        pushUpsellNotice({
          messageKey: 'upsell.freeCeilingReached',
          featureLabel: i18next.t('upsell.feature.extraLanguages'),
        });
        void trackEvent('feature.blocked', {
          entitlement: 'languages-extended',
          tier: currentEffectiveTier(),
        });
        return;
      }
      // Block new-tab creation once the Free ceiling is hit. Users
      // already over the ceiling (grandfathered data from before gating
      // shipped) keep their tabs; only additions past the ceiling are
      // refused so nobody loses work in the upgrade. Workspace tabs
      // (SQL / HTTP / Utilities) are exempt — they never reach this
      // `addTab` path, and `budgetedTabCount` excludes any that exist so they don't
      // crowd out the Free user's three code tabs.
      if (!withinTabBudget(currentEffectiveTier(), budgetedTabCount(tabs) + 1)) {
        pushUpsellNotice({
          messageKey: 'upsell.freeCeilingReached',
          featureLabel: i18next.t('upsell.feature.extraTabs'),
        });
        // Emit feature.blocked so the consenting user's
        // telemetry reflects the friction. Allowlist already permits
        // this event with `entitlement` + `tier`.
        void trackEvent('feature.blocked', {
          entitlement: 'tabs',
          tier: currentEffectiveTier(),
        });
        return;
      }
      // Defensively assign a runtime mode if the
      // caller forgot. Most call sites go through `createDefaultTab`
      // which already sets it, but `addTab({ ...tab, content })`
      // callers might rebuild the object and lose the field.
      const runtimeMode = runtimeModeForNewTab(tab.language, tab.runtimeMode);
      // Same defensive backfill for the workflow
      // mode. `duplicateActiveTab` for example forwards a tab through
      // `addTab` without going through `createDefaultTab`.
      const workflowMode = workflowModeForNewTab(tab.language, tab.workflowMode);
      const newTab = dropStdinIfUnsupported(
        dropAutoLogIfUnsupported({
          ...tab,
          isDirty: false,
          runtimeMode,
          workflowMode,
        })
      );
      set(state => ({
        tabs: [...state.tabs, newTab],
        activeTabId: newTab.id,
      }));
    },

    restoreTabs: (tabs, activeTabId, options) =>
      set(state => {
        const kept = options?.append ? state.tabs : [];
        let nextActiveId = activeTabId ?? null;
        const droppedRootIds: string[] = [];
        const droppedNotebookIds: string[] = [];
        const restored = tabs
          .filter(tab => {
            const duplicate = kept.find(
              open =>
                open.id === tab.id ||
                sameDisplayFilePath(open.filePath, tab.filePath)
            );
            if (!duplicate) return true;
            if (nextActiveId === tab.id) nextActiveId = duplicate.id;
            if (tab.rootId) droppedRootIds.push(tab.rootId);
            if (tab.kind === 'notebook') droppedNotebookIds.push(tab.id);
            return false;
          })
          .map(tab =>
            dropStdinIfUnsupported(
              dropAutoLogIfUnsupported({
                ...tab,
                isDirty:
                  tab.kind === 'notebook'
                    ? notebookDocumentSnapshot(tab.id) !== tab.content
                    : Boolean(tab.isDirty),
                runtimeMode: runtimeModeForRestoredTab(tab.language, tab.runtimeMode),
                workflowMode:
                  tab.workflowMode === undefined
                    ? workflowModeForNewTab(tab.language)
                    : workflowModeForRestoredTab(tab.language, tab.workflowMode),
              })
            )
          );
        const merged = [...kept, ...restored];
        if (nextActiveId !== null && !merged.some(t => t.id === nextActiveId)) {
          nextActiveId = null;
        }
        if (options?.append && nextActiveId === null) {
          const validPriorActive =
            state.activeTabId && merged.some(t => t.id === state.activeTabId)
              ? state.activeTabId
              : null;
          nextActiveId = validPriorActive ?? merged[0]?.id ?? null;
        }
        for (const notebookId of droppedNotebookIds) {
          if (!merged.some(t => t.id === notebookId)) {
            useNotebookStore.getState().disposeNotebookForTab(notebookId);
          }
        }
        if (droppedRootIds.length > 0) {
          const projectRootId = useProjectStore.getState().currentProject?.rootId;
          for (const rootId of new Set(droppedRootIds)) {
            if (rootId !== projectRootId && !merged.some(t => t.rootId === rootId)) {
              void window.lingua?.fs?.revokeRoot?.(asRootId(rootId)).catch(() => {});
            }
          }
        }
        return { tabs: merged, activeTabId: nextActiveId };
      }),

    removeTab: id =>
      set(state => {
        const target = state.tabs.find(t => t.id === id);
        const tabs = state.tabs.filter(t => t.id !== id);
        const activeTabId =
          state.activeTabId === id ? (tabs[tabs.length - 1]?.id ?? null) : state.activeTabId;
        // Revoke tab-private roots once unused; project roots stay owned by closeProject.
        if (target?.rootId) {
          const stillUsed = tabs.some(t => t.rootId === target.rootId);
          const projectRootId = useProjectStore.getState().currentProject?.rootId;
          if (!stillUsed && target.rootId !== projectRootId) {
            void window.lingua.fs.revokeRoot(asRootId(target.rootId)).catch(() => {});
          }
        }
        useDependencyDetectionStore.getState().evictTab(id);
        useRecipeStore.getState().unbindRecipe(id);
        // Lazy-load notebookSession only when closing a notebook tab.
        if (target?.kind === 'notebook') {
          void import('../runtime/notebookSession')
            .then(mod => mod.disposeNotebookSession(id))
            .catch(() => {});
        }
        useNotebookStore.getState().disposeNotebookForTab(id);
        return { tabs, activeTabId };
      }),

    setActiveTab: id => set({ activeTabId: id }),

    /**
     * Switch a tab's language without
     * re-creating it. Used by the `.ipynb` import flow to flip a
     * freshly-imported notebook tab's language chip to the dominant
     * cell language (e.g. Python) so the FloatingActionPill displays
     * the right badge after import.
     *
     * No-op when the tab doesn't exist, when the language matches,
     * or when the user is on a tier that doesn't allow the new
     * language. Tab content is preserved.
     */
    setTabLanguage: (id, language) => {
      const tabs = get().tabs;
      const target = tabs.find(t => t.id === id);
      if (!target) return;
      if (target.language === language) return;
      if (!isLanguageAllowed(currentEffectiveTier(), language)) {
        pushUpsellNotice({
          messageKey: 'upsell.freeCeilingReached',
          featureLabel: i18next.t('upsell.feature.extraLanguages'),
        });
        return;
      }
      set(state => ({
        tabs: state.tabs.map(t => (t.id === id ? { ...t, language } : t)),
      }));
    },

    markSaved: id =>
      set(state => ({
        tabs: state.tabs.map(t => (t.id === id ? { ...t, isDirty: false } : t)),
      })),

    duplicateActiveTab: () => {
      const { addTab } = get();
      const tab = getActiveTab(get());
      if (!tab) return;

      // SQL/HTTP MODEL rework — a SQL / HTTP / Utilities workspace tab is a single
      // collection container, not a document. "Duplicate tab" has no
      // meaning here (there is exactly one workspace tab per kind); the
      // rail owns duplicating an individual query/request inside the
      // collection. Refuse silently rather than mint a second workspace
      // tab with a colliding stable id.
      if (isWorkspaceTab(tab)) {
        return;
      }

      addTab({
        id: crypto.randomUUID(),
        name: `Copy of ${tab.name}`,
        language: tab.language,
        content: tab.content,
      });
    },
  };
}
