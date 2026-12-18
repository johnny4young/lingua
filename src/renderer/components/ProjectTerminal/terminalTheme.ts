import type { ITheme } from '@xterm/xterm';
import type { ISearchOptions } from '@xterm/addon-search';
import type { ThemePreference } from '../../types/settings';
import { resolveEffectiveShellTheme } from '../../hooks/useAppTheme';
import { identityPaletteFor } from '../../utils/editorThemeCatalog';
import { isRecursiveFontFamily } from '../../utils/editorFontVariations';

export type ProjectTerminalThemeId = 'ink' | 'dark' | 'paper' | 'light';

type ProjectTerminalSearchDecorations = NonNullable<ISearchOptions['decorations']>;

export interface ProjectTerminalAppearance {
  readonly id: ProjectTerminalThemeId;
  readonly polarity: 'dark' | 'light';
  readonly background: string;
  readonly xtermTheme: ITheme;
  readonly searchDecorations: ProjectTerminalSearchDecorations;
  readonly fontFamily: string;
  readonly fontSize: number;
}

export interface ProjectTerminalAppearanceInput {
  readonly theme: ThemePreference;
  readonly editorTheme: string;
  readonly fontFamily: string;
  readonly fontSize: number;
}

export const DEFAULT_TERMINAL_FONT_FAMILY =
  "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
export const DEFAULT_TERMINAL_FONT_SIZE = 12;
export const MIN_TERMINAL_FONT_SIZE = 10;
export const MAX_TERMINAL_FONT_SIZE = 24;

const INK_XTERM_THEME: ITheme = {
  background: '#05090a',
  foreground: '#f3f7f8',
  cursor: '#00bfdf',
  cursorAccent: '#05090a',
  selectionBackground: '#1b3a44',
  selectionForeground: '#f3f7f8',
  black: '#1a2426',
  red: '#ff8a8a',
  green: '#63d18f',
  yellow: '#f6b669',
  blue: '#7cc4ff',
  magenta: '#c4b5fd',
  cyan: '#22d3ee',
  white: '#d7e0df',
  brightBlack: '#8a9a9d',
  brightRed: '#fda4af',
  brightGreen: '#86efac',
  brightYellow: '#fde047',
  brightBlue: '#93c5fd',
  brightMagenta: '#d8b4fe',
  brightCyan: '#67e8f9',
  brightWhite: '#f9fafb',
};

const DARK_XTERM_THEME: ITheme = {
  background: '#0c1017',
  foreground: '#e2e8f0',
  cursor: '#38bdf8',
  cursorAccent: '#0c1017',
  selectionBackground: '#1e3a5f',
  selectionForeground: '#f8fafc',
  black: '#1e293b',
  red: '#ff8596',
  green: '#4ade80',
  yellow: '#facc15',
  blue: '#73b3ff',
  magenta: '#c4b5fd',
  cyan: '#22d3ee',
  white: '#e2e8f0',
  brightBlack: '#94a3b8',
  brightRed: '#fda4af',
  brightGreen: '#86efac',
  brightYellow: '#fde047',
  brightBlue: '#93c5fd',
  brightMagenta: '#d8b4fe',
  brightCyan: '#67e8f9',
  brightWhite: '#f8fafc',
};

const PAPER_XTERM_THEME: ITheme = {
  background: '#ffffff',
  foreground: '#0e1517',
  cursor: '#0369a1',
  cursorAccent: '#ffffff',
  selectionBackground: '#bae6fd',
  selectionForeground: '#0e1517',
  black: '#0e1517',
  red: '#b91c1c',
  green: '#12693a',
  yellow: '#854d0e',
  blue: '#1d4ed8',
  magenta: '#7e22ce',
  cyan: '#0369a1',
  white: '#e2e8f0',
  brightBlack: '#475569',
  brightRed: '#991b1b',
  brightGreen: '#166534',
  brightYellow: '#713f12',
  brightBlue: '#1e40af',
  brightMagenta: '#6d28d9',
  brightCyan: '#075985',
  brightWhite: '#f8fafc',
};

const LIGHT_XTERM_THEME: ITheme = {
  background: '#f8fafb',
  foreground: '#0f172a',
  cursor: '#0369a1',
  cursorAccent: '#f8fafb',
  selectionBackground: '#bae6fd',
  selectionForeground: '#0f172a',
  black: '#0f172a',
  red: '#b91c1c',
  green: '#12693a',
  yellow: '#854d0e',
  blue: '#1d4ed8',
  magenta: '#7e22ce',
  cyan: '#0369a1',
  white: '#e2e8f0',
  brightBlack: '#475569',
  brightRed: '#991b1b',
  brightGreen: '#166534',
  brightYellow: '#713f12',
  brightBlue: '#1e40af',
  brightMagenta: '#6d28d9',
  brightCyan: '#075985',
  brightWhite: '#f8fafc',
};

const DARK_SEARCH_DECORATIONS: ProjectTerminalSearchDecorations = {
  matchBackground: '#102f3a',
  matchBorder: '#22d3ee',
  matchOverviewRuler: '#22d3ee',
  activeMatchBackground: '#0b3d46',
  activeMatchBorder: '#5eead4',
  activeMatchColorOverviewRuler: '#5eead4',
};

const LIGHT_SEARCH_DECORATIONS: ProjectTerminalSearchDecorations = {
  matchBackground: '#e0f2fe',
  matchBorder: '#0284c7',
  matchOverviewRuler: '#0284c7',
  activeMatchBackground: '#fef08a',
  activeMatchBorder: '#a16207',
  activeMatchColorOverviewRuler: '#ca8a04',
};

const TERMINAL_THEMES: Record<
  ProjectTerminalThemeId,
  {
    readonly polarity: 'dark' | 'light';
    readonly background: string;
    readonly xtermTheme: ITheme;
    readonly searchDecorations: ProjectTerminalSearchDecorations;
  }
> = {
  ink: {
    polarity: 'dark',
    background: '#05090a',
    xtermTheme: INK_XTERM_THEME,
    searchDecorations: DARK_SEARCH_DECORATIONS,
  },
  dark: {
    polarity: 'dark',
    background: '#0c1017',
    xtermTheme: DARK_XTERM_THEME,
    searchDecorations: DARK_SEARCH_DECORATIONS,
  },
  paper: {
    polarity: 'light',
    background: '#ffffff',
    xtermTheme: PAPER_XTERM_THEME,
    searchDecorations: LIGHT_SEARCH_DECORATIONS,
  },
  light: {
    polarity: 'light',
    background: '#f8fafb',
    xtermTheme: LIGHT_XTERM_THEME,
    searchDecorations: LIGHT_SEARCH_DECORATIONS,
  },
};

/**
 * Resolve a fixed-width monospace font stack for xterm's canvas/WebGL atlas.
 * Recursive's default axis is proportional (`MONO: 0`) and offscreen canvas
 * rendering ignores CSS `font-variation-settings`, so Recursive stacks step
 * down to their next monospace fallback face.
 */
export function resolveTerminalFontFamily(editorFontFamily: string): string {
  const trimmed = editorFontFamily.trim();
  if (!trimmed) return DEFAULT_TERMINAL_FONT_FAMILY;
  const filtered = trimmed
    .split(',')
    .map(part => part.trim())
    .filter(part => part.length > 0 && !isRecursiveFontFamily(part))
    .join(', ');
  if (!filtered) return DEFAULT_TERMINAL_FONT_FAMILY;
  return /\bmonospace\b/i.test(filtered) ? filtered : `${filtered}, ${DEFAULT_TERMINAL_FONT_FAMILY}`;
}

/** Derive compact terminal font size from the editor font size (default 14 -> 12). */
export function resolveTerminalFontSize(editorFontSize: number): number {
  if (!Number.isFinite(editorFontSize)) return DEFAULT_TERMINAL_FONT_SIZE;
  const scaled = Math.round(editorFontSize) - 2;
  return Math.min(MAX_TERMINAL_FONT_SIZE, Math.max(MIN_TERMINAL_FONT_SIZE, scaled));
}

export function resolveProjectTerminalThemeId(
  theme: ThemePreference,
  editorTheme: string
): ProjectTerminalThemeId {
  const polarity = resolveEffectiveShellTheme(theme, editorTheme);
  const palette = identityPaletteFor(editorTheme);
  if (palette === 'ink' && polarity === 'dark') return 'ink';
  if (palette === 'paper' && polarity === 'light') return 'paper';
  return polarity;
}

export function resolveProjectTerminalAppearance(
  input: ProjectTerminalAppearanceInput
): ProjectTerminalAppearance {
  const id = resolveProjectTerminalThemeId(input.theme, input.editorTheme);
  const entry = TERMINAL_THEMES[id];
  return {
    id,
    polarity: entry.polarity,
    background: entry.background,
    xtermTheme: entry.xtermTheme,
    searchDecorations: entry.searchDecorations,
    fontFamily: resolveTerminalFontFamily(input.fontFamily),
    fontSize: resolveTerminalFontSize(input.fontSize),
  };
}
