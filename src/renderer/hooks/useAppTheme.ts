import { useEffect, useLayoutEffect } from 'react';
import { createUtilityPopoutTheme } from '../../shared/utilityPopout';
import { identityPaletteFor, isDarkEditorTheme } from '../utils/editorThemeCatalog';
import { useSettingsStore } from '../stores/settingsStore';
import { applyAppTheme, systemEditorTheme } from '../utils/appTheme';
import { isRecursiveFontFamily } from '../utils/editorFontVariations';
import type { ThemePreference } from '../types/settings';

/**
 * Resolve the effective shell polarity. The
 * `syncShellWithEditorTheme` toggle is gone; shell polarity always
 * follows the chosen Monaco theme so the console and run-result panels
 * stay visually consistent with the editor (the previous opt-out
 * surfaced visual inconsistency as a "feature"; design system 101
 * makes consistency the default).
 *
 * The third argument is retained for transient callers (e.g.
 * `RichValueChart` passes `true`) but is intentionally ignored — the
 * function always returns the editor-derived polarity. Future
 * refactors can drop the parameter entirely once all callers update.
 */
export function resolveEffectiveShellTheme(
  _theme: ThemePreference,
  editorTheme: string,
  _syncShellWithEditorTheme: boolean = true
): 'dark' | 'light' {
  return isDarkEditorTheme(editorTheme) ? 'dark' : 'light';
}

export interface UseAppThemeOptions {
  readonly syncPopouts?: boolean;
  readonly applyToDocument?: boolean;
  readonly watchSystemTheme?: boolean;
}

export function useAppTheme(options: UseAppThemeOptions = {}) {
  const {
    syncPopouts = false,
    applyToDocument = true,
    watchSystemTheme = true,
  } = options;
  const theme = useSettingsStore((state) => state.theme);
  const editorTheme = useSettingsStore((state) => state.editorTheme);
  const recursiveCode = useSettingsStore((state) => isRecursiveFontFamily(state.fontFamily));

  const effectiveTheme = resolveEffectiveShellTheme(theme, editorTheme);
  const palette = identityPaletteFor(editorTheme);

  // Before paint, so code text never shows a frame in the other face.
  useLayoutEffect(() => {
    if (!applyToDocument) return;
    applyAppTheme(effectiveTheme, document, palette, recursiveCode);
  }, [applyToDocument, effectiveTheme, palette, recursiveCode]);

  useEffect(() => {
    if (!syncPopouts || typeof window === 'undefined' || !window.lingua?.utilityPopout) {
      return;
    }
    window.lingua.utilityPopout.syncTheme(
      createUtilityPopoutTheme(effectiveTheme, palette ?? null, recursiveCode)
    );
  }, [syncPopouts, effectiveTheme, palette, recursiveCode]);

  // System keeps the Lingua editor theme in step with the OS preference.
  useEffect(() => {
    if (!watchSystemTheme || theme !== 'system' || typeof window.matchMedia !== 'function') return;
    const sync = () => {
      const current = useSettingsStore.getState().editorTheme;
      const next = systemEditorTheme(current);
      if (current !== next) {
        useSettingsStore.setState({ editorTheme: next });
      }
    };
    sync();
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, [theme]);
}
