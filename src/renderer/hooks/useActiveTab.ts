/**
 * React subscription hooks for the active tab.
 *
 * `useActiveTab()` is the single supported way for a renderer component
 * to read the currently-focused `FileTab`. It selects through
 * `getActiveTab` and wraps the result in `useShallow`, so a subscriber
 * only re-renders when the active tab's own shallow-comparable fields
 * change (or when the active tab switches) — NOT when an UNRELATED tab
 * mutates. This removes the O(N·M) re-render fan-out the audit flagged,
 * where ~15 components each re-derived the active tab inline via
 * `tabs.find(... === activeTabId)` and re-rendered on every `tabs`
 * array mutation, including edits to sibling tabs.
 *
 * Contract: treat the returned tab as read-only. Mutate tab state
 * through `editorStore` actions, never through the returned reference.
 */
import { useShallow } from 'zustand/react/shallow';
import { getActiveTab, useEditorStore } from '../stores/editorStore';
import type { FileTab } from '../types/editor';

export function useActiveTab(): FileTab | null {
  return useEditorStore(useShallow(getActiveTab));
}

/**
 * Subscribe to a few fields of the active tab. `useActiveTab()` re-renders
 * its caller on every keystroke because `content` is one of the tab's
 * fields; chrome that never reads the source picks what it needs here.
 */
export function useActiveTabFields<K extends keyof FileTab>(...keys: readonly K[]): Pick<FileTab, K> | null {
  return useEditorStore(
    useShallow((state) => {
      const tab = getActiveTab(state);
      if (!tab) return null;
      const picked = {} as Pick<FileTab, K>;
      for (const key of keys) picked[key] = tab[key];
      return picked;
    })
  );
}

/**
 * Subscribe to just the active tab's id. Use this in
 * components that only need to compare identity (tab-strip highlight,
 * "is this row the active tab?") so they do not re-render when the
 * active tab's CONTENT changes — only when the selection itself moves.
 */
export function useActiveTabId(): string | null {
  return useEditorStore((state) => state.activeTabId);
}
