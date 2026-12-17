import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import vm from 'node:vm';

import { en } from '../src/i18n/en.ts';
import { es } from '../src/i18n/es.ts';
import { SHOWCASE_THEMES } from '../src/lib/showcaseThemes.ts';

const websiteRoot = fileURLToPath(new URL('..', import.meta.url));
const heroSource = readFileSync(path.join(websiteRoot, 'src/components/Hero.astro'), 'utf8');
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

function readThemeVars(themeId: string): Map<string, string> {
  const marker = `.runner-frame[data-showcase-theme="${themeId}"]`;
  const startMarker = heroSource.indexOf(marker);
  assert.notEqual(startMarker, -1, `Hero.astro is missing CSS rule for ${marker}`);
  const openBrace = heroSource.indexOf('{', startMarker);
  const closeBrace = heroSource.indexOf('}', openBrace);
  assert.ok(openBrace !== -1 && closeBrace > openBrace, `Malformed CSS block for ${marker}`);
  const vars = new Map<string, string>();
  for (const match of heroSource.slice(openBrace + 1, closeBrace).matchAll(/(--[\w-]+)\s*:\s*([^;]+);/gu)) {
    vars.set(match[1], match[2].trim());
  }
  return vars;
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

  it('keeps switcher markup accessible, CSP-safe, and free of left accent bars', () => {
    assert.match(heroSource, /data-showcase-frame/u);
    assert.match(heroSource, /role="group"/u);
    assert.match(heroSource, /data-showcase-switcher/u);
    assert.match(heroSource, /data-showcase-option=\{theme\.id\}/u);
    assert.match(heroSource, /type="button"/u);
    assert.match(heroSource, /aria-pressed=\{index === 0 \? 'true' : 'false'\}/u);
    assert.match(headerSource, /id="theme-toggle"[^>]*aria-pressed=/u);
    assert.doesNotMatch(heroSource, /<script\b/iu, 'Hero.astro must stay free of inline scripts for CSP');
    assert.doesNotMatch(heroSource, /border-left|border-inline-start/u, 'No left accent bars');
  });

  it('meets WCAG AA 4.5:1 contrast across UI surfaces and syntax tokens in every theme', () => {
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
      ['--shiki-foreground', '--shiki-background', 'code foreground'],
      ['--shiki-keyword', '--shiki-background', 'syntax keyword'],
      ['--shiki-string', '--shiki-background', 'syntax string'],
      ['--shiki-number', '--shiki-background', 'syntax number'],
      ['--shiki-comment', '--shiki-background', 'syntax comment'],
      ['--shiki-punctuation', '--shiki-background', 'syntax punctuation'],
    ];

    for (const theme of SHOWCASE_THEMES) {
      const vars = readThemeVars(theme.id);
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

  it('toggles showcase themes in one click and syncs with header theme toggle', () => {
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
    docEl.setAttribute('data-theme', 'dark');

    const headerToggle = new MockButton();
    headerToggle.setAttribute('aria-pressed', 'false');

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

    assert.equal(frame.getAttribute('data-showcase-theme'), 'dark');
    assert.equal(optionButtons[0].getAttribute('aria-pressed'), 'true');

    // Clicking Solarized updates showcase theme and aria-pressed in one click without flipping page theme.
    const solarizedBtn = optionButtons.find((btn) => btn.dataset.showcaseOption === 'solarized-light');
    assert.ok(solarizedBtn);
    solarizedBtn.click();
    assert.equal(frame.getAttribute('data-showcase-theme'), 'solarized-light');
    assert.equal(solarizedBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(optionButtons[0].getAttribute('aria-pressed'), 'false');
    assert.equal(docEl.getAttribute('data-theme'), 'dark');

    // Clicking header toggle flips the site theme and syncs the showcase polarity.
    headerToggle.click();
    assert.equal(docEl.getAttribute('data-theme'), 'light');
    assert.equal(storage.get('lingua-theme'), 'light');
    assert.equal(headerToggle.getAttribute('aria-pressed'), 'true');
    assert.equal(frame.getAttribute('data-showcase-theme'), 'light');
    assert.equal(
      optionButtons.find((btn) => btn.dataset.showcaseOption === 'light')?.getAttribute('aria-pressed'),
      'true'
    );
  });
});
