import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import vm from 'node:vm';

import { en } from '../src/i18n/en.ts';
import { es } from '../src/i18n/es.ts';
import { SYNTAX_THEME } from '../src/lib/shiki.ts';
import { SHOWCASE_THEMES } from '../src/lib/showcaseThemes.ts';

const websiteRoot = fileURLToPath(new URL('..', import.meta.url));
const heroSource = readFileSync(path.join(websiteRoot, 'src/components/Hero.astro'), 'utf8');
const heroCodeRunnerSource = readFileSync(path.join(websiteRoot, 'src/components/HeroCodeRunner.astro'), 'utf8');
const headerSource = readFileSync(path.join(websiteRoot, 'src/components/Header.astro'), 'utf8');
const siteJsSource = readFileSync(path.join(websiteRoot, 'public/scripts/site.js'), 'utf8');

function parseHex(hex: string): [number, number, number] {
  const clean = hex.trim();
  assert.match(clean, /^#[0-9a-f]{6}$/iu, `Expected 6-digit hex color, got ${hex}`);
  const n = Number.parseInt(clean.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

function luminance([r, g, b]: [number, number, number]): number {
  const lin = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const [hi, lo] = [luminance(parseHex(fgHex)), luminance(parseHex(bgHex))].sort((a, b) => b - a);
  return (hi + 0.05) / (lo + 0.05);
}

function readRuleBlock(source: string, marker: string): string {
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const match = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{`, 'u').exec(source);
  assert.ok(match, `Missing CSS rule for ${marker}`);
  const openBrace = match.index + match[0].length - 1;
  const closeBrace = source.indexOf('}', openBrace);
  assert.ok(openBrace !== -1 && closeBrace > openBrace, `Malformed CSS block for ${marker}`);
  return source.slice(openBrace + 1, closeBrace);
}

function parseCssVars(block: string): Map<string, string> {
  const vars = new Map<string, string>();
  for (const match of block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/gu)) {
    vars.set(match[1], match[2].trim());
  }
  return vars;
}

function readThemeBlock(themeId: string): { vars: Map<string, string>; colorScheme: string } {
  const block = readRuleBlock(heroSource, `.runner-frame[data-showcase-theme="${themeId}"]`);
  const schemeMatch = block.match(/color-scheme\s*:\s*(dark|light)\s*;/u);
  assert.ok(schemeMatch, `${themeId}: missing color-scheme declaration`);
  return { vars: parseCssVars(block), colorScheme: schemeMatch[1] };
}

function stripScopedFallbackVars(css: string): string {
  // Remove balanced var(--sc-..., fallback) calls so only bare var(--color-*) leaks survive.
  let out = '';
  let i = 0;
  while (i < css.length) {
    if (css.startsWith('var(--sc-', i)) {
      let depth = 0;
      let j = i + 3;
      while (j < css.length) {
        if (css[j] === '(') depth += 1;
        else if (css[j] === ')') {
          depth -= 1;
          if (depth === 0) {
            j += 1;
            break;
          }
        }
        j += 1;
      }
      i = j;
    } else {
      out += css[i];
      i += 1;
    }
  }
  return out;
}

function extractShikiVars(): Set<string> {
  const vars = new Set<string>();
  const collect = (value: unknown) => {
    if (typeof value !== 'string') return;
    for (const match of value.matchAll(/var\((--shiki-[\w-]+)\)/gu)) {
      vars.add(match[1]);
    }
  };
  for (const value of Object.values(SYNTAX_THEME.colors ?? {})) collect(value);
  for (const rule of SYNTAX_THEME.tokenColors ?? []) {
    collect(rule.settings?.foreground);
    collect(rule.settings?.background);
  }
  return vars;
}

function bootSiteJs(initialPageTheme: 'dark' | 'light') {
  class MockElement {
    attrs = new Map<string, string>();
    dataset: Record<string, string> = {};
    listeners = new Map<string, Array<(event?: unknown) => void>>();
    classList = { toggle: () => {} };
    setAttribute(name: string, value: string) {
      this.attrs.set(name, String(value));
    }
    getAttribute(name: string) {
      return this.attrs.get(name) ?? null;
    }
    addEventListener(type: string, fn: (event?: unknown) => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    click() {
      for (const fn of this.listeners.get('click') ?? []) fn();
    }
    hasAttribute(name: string) {
      return this.attrs.has(name);
    }
    querySelectorAll(selector: string): MockElement[] {
      if (selector === '[data-showcase-option]') return optionButtons;
      return [];
    }
    querySelector() {
      return null;
    }
  }

  class MockButton extends MockElement {}

  const docEl = new MockElement();
  docEl.setAttribute('data-theme', initialPageTheme);

  const headerToggle = new MockButton();
  const frame = new MockElement();
  const optionButtons = SHOWCASE_THEMES.map((theme, index) => {
    const btn = new MockButton();
    btn.dataset.showcaseOption = theme.id;
    btn.setAttribute('aria-pressed', index === 0 ? 'true' : 'false');
    return btn;
  });

  const storage = new Map<string, string>();
  const windowListeners = new Map<string, Array<(event?: unknown) => void>>();

  vm.runInNewContext(siteJsSource, {
    HTMLElement: MockElement,
    HTMLButtonElement: MockButton,
    HTMLSelectElement: class {},
    HTMLInputElement: class {},
    HTMLTextAreaElement: class {},
    HTMLAnchorElement: class {},
    HTMLDetailsElement: class {},
    URLSearchParams,
    navigator: { userAgent: 'Macintosh' },
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
    },
    window: {
      matchMedia: () => ({ matches: false }),
      addEventListener: (type: string, fn: (event?: unknown) => void) => {
        const list = windowListeners.get(type) ?? [];
        list.push(fn);
        windowListeners.set(type, list);
      },
      location: { assign: () => {}, hash: '', search: '' },
      setTimeout,
      clearTimeout,
    },
    document: {
      readyState: 'complete',
      documentElement: docEl,
      getElementById: (id: string) => (id === 'theme-toggle' ? headerToggle : null),
      querySelector: () => null,
      querySelectorAll: (selector: string) => (selector === '[data-showcase-frame]' ? [frame] : []),
      addEventListener: () => {},
    },
  });

  function dispatchStorage(event: { key: string | null; newValue: string | null }) {
    for (const fn of windowListeners.get('storage') ?? []) fn(event);
  }

  return { docEl, headerToggle, frame, optionButtons, storage, dispatchStorage };
}

describe('landing page showcase appearance switcher', () => {
  it('covers Dark, Light, and featured built-in themes with bilingual copy', () => {
    const ids = SHOWCASE_THEMES.map((theme) => theme.id);
    assert.ok(ids.includes('dark') && ids.includes('light'), 'must include dark and light modes');
    assert.ok(ids.length >= 4, 'must include featured built-in themes');

    for (const [locale, copy] of [['en', en], ['es', es]] as const) {
      assert.ok(copy.home.heroCode.themeSwitcherLabel.length > 8, `${locale}: missing group label`);
      assert.deepEqual(
        Object.keys(copy.home.heroCode.themes).sort(),
        [...ids].sort(),
        `${locale}: theme labels drifted from SHOWCASE_THEMES`
      );
      for (const id of ids) {
        assert.ok(copy.home.heroCode.themes[id].trim().length > 0, `${locale}: blank label for ${id}`);
      }
    }
  });

  it('keeps switcher markup accessible, CSP-safe, isolated, and free of left accent bars', () => {
    assert.match(heroSource, /data-showcase-frame/u);
    assert.match(heroSource, /role="group"/u);
    assert.match(heroSource, /data-showcase-switcher/u);
    assert.match(heroSource, /data-showcase-option=\{theme\.id\}/u);
    assert.match(heroSource, /type="button"/u);
    assert.match(heroSource, /aria-pressed=\{index === 0 \? 'true' : 'false'\}/u);

    const themeToggleTag = headerSource.match(/<button\b[^>]*id="theme-toggle"[^>]*>/u);
    assert.ok(themeToggleTag, 'Header.astro must render #theme-toggle button');
    assert.match(themeToggleTag[0], /\btype="button"/u);
    assert.doesNotMatch(themeToggleTag[0], /\baria-pressed=/u, 'Action-labeled #theme-toggle must not set aria-pressed');

    assert.match(
      heroSource,
      /:global\(\[data-theme="light"\]\)\s+\.runner-frame:not\(\[data-showcase-theme\]\)\s+\.theme-chip\[data-showcase-option="light"\]/u,
      'Pre-JS light loads must highlight the Light chip before site.js hydrates'
    );
    assert.equal(
      heroSource.match(/--sc-editor-bg\s*:/gu)?.length,
      SHOWCASE_THEMES.length,
      'Each showcase theme should define its token block once without duplicating Dark'
    );

    assert.doesNotMatch(heroSource, /<script\b/iu, 'Hero.astro must stay free of inline scripts for CSP');
    assert.doesNotMatch(heroSource, /border-left|border-inline-start/u, 'Hero.astro must not use left accent bars');
    assert.doesNotMatch(heroCodeRunnerSource, /border-left|border-inline-start/u, 'HeroCodeRunner.astro must not use left accent bars');
    assert.doesNotMatch(
      stripScopedFallbackVars(heroCodeRunnerSource),
      /var\(--color-/u,
      'HeroCodeRunner.astro must route every theme color through --sc-* tokens'
    );
  });

  it('matches scheme metadata, swatches, Shiki tokens, and WCAG AA 4.5:1 contrast in every theme', () => {
    const shikiVars = extractShikiVars();
    assert.ok(shikiVars.has('--shiki-background'), 'SYNTAX_THEME must emit --shiki-background');
    const shikiInkVars = [...shikiVars].filter((name) => name !== '--shiki-background');
    assert.ok(shikiInkVars.length >= 5, 'SYNTAX_THEME must emit syntax ink variables');

    const pairs: Array<[string, string, string]> = [
      ['--sc-text', '--sc-bar-bg', 'bar primary text'],
      ['--sc-text', '--sc-chrome-bg', 'chrome primary text'],
      ['--sc-text', '--sc-editor-bg', 'editor primary text'],
      ['--sc-text-muted', '--sc-chrome-bg', 'inactive theme chip'],
      ['--sc-text-subtle', '--sc-bar-bg', 'bar secondary text'],
      ['--sc-text-subtle', '--sc-chrome-bg', 'inactive language tab'],
      ['--sc-accent', '--sc-bar-bg', 'live status indicator'],
      ['--sc-accent', '--sc-chrome-bg', 'active theme outline/text'],
      ['--sc-accent', '--sc-accent-muted', 'active tab and chip text'],
      ['--sc-signal', '--sc-bar-bg', 'footer metric index'],
      ...shikiInkVars.map((name): [string, string, string] => [name, '--shiki-background', `syntax ${name}`]),
    ];

    for (const theme of SHOWCASE_THEMES) {
      const { vars, colorScheme } = readThemeBlock(theme.id);
      assert.equal(colorScheme, theme.scheme, `${theme.id}: CSS color-scheme must match SHOWCASE_THEMES.scheme`);
      assert.equal(
        vars.get('--sc-editor-bg'),
        vars.get('--shiki-background'),
        `${theme.id}: --sc-editor-bg must match --shiki-background`
      );

      const swatchVars = parseCssVars(readRuleBlock(heroSource, `.theme-chip[data-showcase-option="${theme.id}"]`));
      assert.equal(swatchVars.get('--sw-bg'), vars.get('--sc-editor-bg'), `${theme.id}: swatch --sw-bg drifted`);
      assert.equal(swatchVars.get('--sw-accent'), vars.get('--sc-accent'), `${theme.id}: swatch --sw-accent drifted`);

      for (const [fg, bg, role] of pairs) {
        const fgColor = vars.get(fg);
        const bgColor = vars.get(bg);
        assert.ok(fgColor && bgColor, `${theme.id}: missing ${fg} or ${bg}`);
        const ratio = contrastRatio(fgColor, bgColor);
        assert.ok(
          ratio >= 4.5,
          `${theme.id} (${role}): ${fgColor} on ${bgColor} contrast ${ratio.toFixed(2)} < 4.5`
        );
      }
    }
  });

  it('toggles showcase themes in one click and syncs with header toggle and storage events', () => {
    const { docEl, headerToggle, frame, optionButtons, storage, dispatchStorage } = bootSiteJs('dark');

    assert.equal(frame.getAttribute('data-showcase-theme'), 'dark');
    assert.equal(optionButtons[0].getAttribute('aria-pressed'), 'true');
    assert.equal(headerToggle.hasAttribute('aria-pressed'), false);

    // Clicking Solarized updates showcase theme and aria-pressed in one click without flipping page theme.
    const solarizedBtn = optionButtons.find((btn) => btn.dataset.showcaseOption === 'solarized-light');
    assert.ok(solarizedBtn);
    solarizedBtn.click();
    assert.equal(frame.getAttribute('data-showcase-theme'), 'solarized-light');
    assert.equal(solarizedBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(optionButtons[0].getAttribute('aria-pressed'), 'false');
    assert.equal(docEl.getAttribute('data-theme'), 'dark');

    // Clicking header toggle flips the site theme and syncs showcase polarity without adding aria-pressed.
    headerToggle.click();
    assert.equal(docEl.getAttribute('data-theme'), 'light');
    assert.equal(storage.get('lingua-theme'), 'light');
    assert.equal(headerToggle.hasAttribute('aria-pressed'), false);
    assert.equal(frame.getAttribute('data-showcase-theme'), 'light');
    assert.equal(
      optionButtons.find((btn) => btn.dataset.showcaseOption === 'light')?.getAttribute('aria-pressed'),
      'true'
    );

    // Cross-tab storage events sync valid values and ignore unrelated keys or unknown values.
    dispatchStorage({ key: 'other-key', newValue: 'dark' });
    assert.equal(docEl.getAttribute('data-theme'), 'light');
    assert.equal(frame.getAttribute('data-showcase-theme'), 'light');

    dispatchStorage({ key: 'lingua-theme', newValue: 'sepia' });
    dispatchStorage({ key: 'lingua-theme', newValue: null });
    assert.equal(docEl.getAttribute('data-theme'), 'light');
    assert.equal(frame.getAttribute('data-showcase-theme'), 'light');

    dispatchStorage({ key: 'lingua-theme', newValue: 'dark' });
    assert.equal(docEl.getAttribute('data-theme'), 'dark');
    assert.equal(frame.getAttribute('data-showcase-theme'), 'dark');
    assert.equal(optionButtons[0].getAttribute('aria-pressed'), 'true');
    assert.equal(
      optionButtons.find((btn) => btn.dataset.showcaseOption === 'light')?.getAttribute('aria-pressed'),
      'false'
    );
  });

  it('hydrates showcase frame and aria-pressed to light when page boots in light mode', () => {
    const { frame, optionButtons } = bootSiteJs('light');

    assert.equal(frame.getAttribute('data-showcase-theme'), 'light');
    assert.equal(
      optionButtons.find((btn) => btn.dataset.showcaseOption === 'light')?.getAttribute('aria-pressed'),
      'true'
    );
    assert.equal(
      optionButtons.find((btn) => btn.dataset.showcaseOption === 'dark')?.getAttribute('aria-pressed'),
      'false'
    );
  });
});
