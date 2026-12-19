import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TERMINAL_FONT_FAMILY,
  DEFAULT_TERMINAL_FONT_SIZE,
  MAX_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
  resolveProjectTerminalAppearance,
  resolveProjectTerminalThemeId,
  resolveTerminalFontFamily,
  resolveTerminalFontSize,
} from '../../../src/renderer/components/ProjectTerminal/terminalTheme';
import {
  CLASSIC_EDITOR_FONT_FAMILY,
  RECURSIVE_MONO_FONT_FAMILY,
} from '../../../src/renderer/data/themePacks';

function hexToRgb(hex: string): [number, number, number] {
  const normalized = hex.replace(/^#/, '');
  return [
    Number.parseInt(normalized.slice(0, 2), 16),
    Number.parseInt(normalized.slice(2, 4), 16),
    Number.parseInt(normalized.slice(4, 6), 16),
  ];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map(channel => {
    const srgb = channel / 255;
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrastRatio(hexA: string, hexB: string): number {
  const lumA = relativeLuminance(hexA);
  const lumB = relativeLuminance(hexB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

describe('terminalTheme', () => {
  it('maps editor themes to the four Lingua shell palettes', () => {
    expect(resolveProjectTerminalThemeId('dark', 'lingua-ink')).toBe('ink');
    expect(resolveProjectTerminalThemeId('dark', 'lingua-dark')).toBe('dark');
    expect(resolveProjectTerminalThemeId('dark', 'dracula')).toBe('dark');
    expect(resolveProjectTerminalThemeId('light', 'lingua-paper')).toBe('paper');
    expect(resolveProjectTerminalThemeId('light', 'lingua-light')).toBe('light');
    expect(resolveProjectTerminalThemeId('light', 'solarized-light')).toBe('light');
    // Polarity follows editorTheme even when theme preference says system.
    expect(resolveProjectTerminalThemeId('system', 'lingua-paper')).toBe('paper');
    expect(resolveProjectTerminalThemeId('system', 'vs')).toBe('light');
  });

  it('meets WCAG 2.1 AA contrast across foreground, selection, ANSI colors, and search highlights for all palettes', () => {
    const cases = [
      { theme: 'dark' as const, editorTheme: 'lingua-ink', id: 'ink' },
      { theme: 'dark' as const, editorTheme: 'lingua-dark', id: 'dark' },
      { theme: 'light' as const, editorTheme: 'lingua-paper', id: 'paper' },
      { theme: 'light' as const, editorTheme: 'lingua-light', id: 'light' },
    ];

    for (const entry of cases) {
      const appearance = resolveProjectTerminalAppearance({
        theme: entry.theme,
        editorTheme: entry.editorTheme,
        fontFamily: CLASSIC_EDITOR_FONT_FAMILY,
        fontSize: 14,
      });
      expect(appearance.id).toBe(entry.id);
      const { xtermTheme, searchDecorations } = appearance;
      const bg = xtermTheme.background!;
      const fg = xtermTheme.foreground!;

      expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(10);
      expect(contrastRatio(xtermTheme.cursor!, bg)).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(xtermTheme.selectionForeground!, xtermTheme.selectionBackground!)
      ).toBeGreaterThanOrEqual(7);

      // Search decorations must be #RRGGBB and preserve >= 4.5:1 foreground legibility.
      expect(searchDecorations.matchBackground).toMatch(/^#[0-9a-f]{6}$/i);
      expect(searchDecorations.activeMatchBackground).toMatch(/^#[0-9a-f]{6}$/i);
      expect(contrastRatio(fg, searchDecorations.matchBackground!)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(fg, searchDecorations.activeMatchBackground!)).toBeGreaterThanOrEqual(4.5);

      const readableAnsiKeys =
        appearance.polarity === 'dark'
          ? ([
              'red',
              'green',
              'yellow',
              'blue',
              'magenta',
              'cyan',
              'white',
              'brightBlack',
              'brightRed',
              'brightGreen',
              'brightYellow',
              'brightBlue',
              'brightMagenta',
              'brightCyan',
              'brightWhite',
            ] as const)
          : ([
              'black',
              'red',
              'green',
              'yellow',
              'blue',
              'magenta',
              'cyan',
              'brightBlack',
              'brightRed',
              'brightGreen',
              'brightYellow',
              'brightBlue',
              'brightMagenta',
              'brightCyan',
            ] as const);

      if (appearance.polarity === 'light') {
        // Common ANSI badge pairs on light themes: black-on-white and white-on-red.
        expect(contrastRatio(xtermTheme.black!, xtermTheme.white!)).toBeGreaterThanOrEqual(10);
        expect(contrastRatio(xtermTheme.black!, xtermTheme.brightWhite!)).toBeGreaterThanOrEqual(12);
        expect(contrastRatio(xtermTheme.white!, xtermTheme.red!)).toBeGreaterThanOrEqual(4.5);
      }

      for (const key of readableAnsiKeys) {
        expect(contrastRatio(xtermTheme[key]!, bg), `${entry.id}.${key}`).toBeGreaterThanOrEqual(
          4.5
        );
        if (key !== 'brightBlack') {
          expect(
            contrastRatio(xtermTheme[key]!, searchDecorations.matchBackground!),
            `${entry.id}.${key} on matchBackground`
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            contrastRatio(xtermTheme[key]!, searchDecorations.activeMatchBackground!),
            `${entry.id}.${key} on activeMatchBackground`
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it('steps Recursive down to its monospace fallback for canvas rendering and preserves other stacks', () => {
    expect(resolveTerminalFontFamily(RECURSIVE_MONO_FONT_FAMILY)).toBe(
      "'JetBrains Mono', ui-monospace, monospace"
    );
    expect(resolveTerminalFontFamily("'Fira Code', 'Recursive', monospace")).toBe(
      "'Fira Code', monospace"
    );
    expect(resolveTerminalFontFamily("'Recursive'")).toBe(DEFAULT_TERMINAL_FONT_FAMILY);
    expect(resolveTerminalFontFamily(CLASSIC_EDITOR_FONT_FAMILY)).toBe(CLASSIC_EDITOR_FONT_FAMILY);
    expect(resolveTerminalFontFamily("'Fira Code', monospace")).toBe("'Fira Code', monospace");
    expect(resolveTerminalFontFamily("'Fira Code'")).toBe(
      `'Fira Code', ${DEFAULT_TERMINAL_FONT_FAMILY}`
    );
    expect(resolveTerminalFontFamily('   ')).toBe(DEFAULT_TERMINAL_FONT_FAMILY);
  });

  it('derives and clamps terminal font size from editor font size', () => {
    expect(resolveTerminalFontSize(14)).toBe(DEFAULT_TERMINAL_FONT_SIZE);
    expect(resolveTerminalFontSize(18)).toBe(16);
    expect(resolveTerminalFontSize(10)).toBe(MIN_TERMINAL_FONT_SIZE);
    expect(resolveTerminalFontSize(32)).toBe(MAX_TERMINAL_FONT_SIZE);
    expect(resolveTerminalFontSize(Number.NaN)).toBe(DEFAULT_TERMINAL_FONT_SIZE);
  });
});
