/**
 * Curated appearance and editor-theme options previewed in the landing page
 * showcase, matching Lingua's built-in Ink/Paper modes and editor themes.
 */

export type ShowcaseThemeId =
  | 'dark'
  | 'light'
  | 'nord-night'
  | 'dracula'
  | 'solarized-light';

export interface ShowcaseThemeSpec {
  id: ShowcaseThemeId;
  scheme: 'dark' | 'light';
}

export const SHOWCASE_THEMES: readonly ShowcaseThemeSpec[] = [
  { id: 'dark', scheme: 'dark' },
  { id: 'light', scheme: 'light' },
  { id: 'nord-night', scheme: 'dark' },
  { id: 'dracula', scheme: 'dark' },
  { id: 'solarized-light', scheme: 'light' },
];
