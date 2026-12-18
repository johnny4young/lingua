import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import vm from 'node:vm';

import { en } from '../src/i18n/en.ts';
import { es } from '../src/i18n/es.ts';
import {
  buildRssXml,
  escapeXml,
  formatRfc822Date,
  parseChangelogForRss,
  readRootChangelog,
} from '../src/lib/rss.ts';

const websiteRoot = fileURLToPath(new URL('..', import.meta.url));

describe('RSS changelog parser and XML builder', () => {
  it('parses repo CHANGELOG.md, skips [Unreleased], and emits valid RSS 2.0 XML', async () => {
    const markdown = await readRootChangelog(websiteRoot);
    const items = parseChangelogForRss(markdown);
    assert.ok(items.length > 0, 'expected at least one release in CHANGELOG.md');
    assert.ok(
      items.every(item => item.version.toLowerCase() !== 'unreleased'),
      'Unreleased heading must be excluded'
    );

    const xml = buildRssXml(markdown);
    assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>/u);
    assert.match(xml, /<rss version="2\.0" xmlns:atom="http:\/\/www\.w3\.org\/2005\/Atom">/u);
    assert.match(
      xml,
      /<atom:link href="https:\/\/linguacode\.dev\/rss\.xml" rel="self" type="application\/rss\+xml" \/>/u
    );

    const latest = items[0]!;
    assert.ok(xml.includes(`<title>Lingua v${latest.version}</title>`));
    assert.ok(xml.includes(`<link>https://linguacode.dev/changelog#v${latest.version}</link>`));
    assert.ok(xml.includes(`<pubDate>${latest.pubDate}</pubDate>`));
    assert.match(latest.pubDate, /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} 00:00:00 GMT$/u);
  });

  it('escapes XML characters and formats RFC 822 dates accurately', () => {
    assert.equal(escapeXml(`a & b < c > d "e" 'f'`), 'a &amp; b &lt; c &gt; d &quot;e&quot; &apos;f&apos;');
    assert.equal(formatRfc822Date('2026-12-15'), 'Tue, 15 Dec 2026 00:00:00 GMT');
    assert.throws(() => formatRfc822Date('2026-02-31'), /Invalid calendar date/u);
    assert.throws(() => formatRfc822Date('not-a-date'), /Invalid changelog date/u);

    const sample = [
      '# Changelog',
      '',
      '## [Unreleased]',
      '',
      '### Fixed',
      '- Should never appear in the feed.',
      '',
      '## [1.2.3] — 2026-10-05',
      '',
      '### Added',
      '- Supports `a < b && c > d` & **bold "text"** with \'quotes\' and [docs](https://linguacode.dev/docs).',
      '',
    ].join('\n');

    const xml = buildRssXml(sample);
    assert.doesNotMatch(xml, /Should never appear/u);
    assert.ok(xml.includes('<pubDate>Mon, 05 Oct 2026 00:00:00 GMT</pubDate>'));
    assert.ok(xml.includes('&amp;lt;code&amp;gt;') === false);
    assert.ok(xml.includes('&lt;code&gt;a &amp;lt; b &amp;amp;&amp;amp; c &amp;gt; d&lt;/code&gt;'));
    assert.ok(xml.includes('&lt;strong&gt;bold &amp;quot;text&amp;quot;&lt;/strong&gt;'));
    assert.doesNotMatch(xml, /&(?!amp;|lt;|gt;|quot;|apos;)/u);
  });

  it('fails closed on empty or unreleased-only changelog input', () => {
    assert.deepEqual(parseChangelogForRss(''), []);
    assert.throws(() => buildRssXml(''), /zero releases/iu);
    assert.throws(
      () => buildRssXml('# Changelog\n\n## [Unreleased]\n\n### Added\n- Work in progress\n'),
      /zero releases/iu
    );
  });

  it('preserves wrapped bullets, sub-bullets, intro copy, ignores ref links, and isolates H2 sections', () => {
    const sample = [
      '# Changelog',
      '',
      '## [1.3.0] — 2026-11-01',
      '',
      'Release intro paragraph.',
      '',
      '### Added',
      '- First line of a wrapped bullet',
      '  that continues on the next line.',
      '  - Nested sub-bullet detail.',
      '',
      '## Notes',
      '',
      '- Must not leak into 1.3.0.',
      '',
      '[1.3.0]: https://github.com/johnny4young/lingua/releases/tag/v1.3.0',
    ].join('\n');

    const items = parseChangelogForRss(sample);
    assert.equal(items.length, 1);
    const html = items[0]!.descriptionHtml;
    assert.ok(html.includes('<p>Release intro paragraph.</p>'));
    assert.ok(html.includes('First line of a wrapped bullet that continues on the next line.'));
    assert.ok(html.includes('Nested sub-bullet detail.'));
    assert.ok(!html.includes('Must not leak'));
    assert.ok(!html.includes('releases/tag/v1.3.0'));

    assert.throws(
      () => parseChangelogForRss('## [1.4.0] — 2026-10-5\n\n### Added\n- Bad date.\n'),
      /Invalid changelog date/u
    );
  });
});

describe('bilingual newsletter form and RSS wiring', () => {
  it('provides parity EN and ES copy with neutral tuteo Spanish', () => {
    assert.deepEqual(
      Object.keys(en.footer.newsletter).sort(),
      Object.keys(es.footer.newsletter).sort()
    );
    assert.equal(en.footer.newsletter.crossPromo, 'Also notify me when new apps launch');
    assert.equal(es.footer.newsletter.crossPromo, 'También avísame cuando lance nuevas apps');
    assert.equal(en.footer.newsletter.submit, 'Subscribe');
    assert.equal(es.footer.newsletter.submit, 'Suscribirme');

    const voseoRe = /(?<![\p{L}])(podés|tenés|querés|sabés|necesitás|pegá|copiá|probá|revisá|elegí|activá)(?![\p{L}])/iu;
    assert.match('Probá el feed', voseoRe);
    for (const value of Object.values(es.footer.newsletter)) {
      assert.doesNotMatch(value, voseoRe);
    }
  });

  it('wires Base.astro, Footer.astro, NewsletterForm.astro, rss.xml.ts, and external newsletter.js safely', async () => {
    const [baseSource, footerSource, formSource, rssRouteSource, scriptSource] = await Promise.all([
      readFile(path.join(websiteRoot, 'src/layouts/Base.astro'), 'utf8'),
      readFile(path.join(websiteRoot, 'src/components/Footer.astro'), 'utf8'),
      readFile(path.join(websiteRoot, 'src/components/NewsletterForm.astro'), 'utf8'),
      readFile(path.join(websiteRoot, 'src/pages/rss.xml.ts'), 'utf8'),
      readFile(path.join(websiteRoot, 'public/scripts/newsletter.js'), 'utf8'),
    ]);

    assert.match(
      baseSource,
      /<link rel="alternate" type="application\/rss\+xml" title="Lingua Releases" href="\/rss\.xml" \/>/u
    );
    assert.match(baseSource, /<script is:inline src="\/scripts\/newsletter\.js" defer><\/script>/u);

    assert.match(footerSource, /<NewsletterForm locale=\{locale\} \/>/u);
    assert.match(footerSource, /href="\/rss\.xml"/u);

    assert.match(formSource, /method="post"/u);
    assert.match(formSource, /import\.meta\.env\.PUBLIC_TURNSTILE_SITE_KEY/u);
    assert.match(formSource, /data-endpoint="https:\/\/updates\.johnny4young\.dev\/api\/subscribe"/u);
    assert.match(formSource, /data-product="lingua"/u);
    assert.match(formSource, /data-source="site"/u);
    assert.match(formSource, /aria-live="polite"/u);
    assert.doesNotMatch(formSource, /<script\b/iu, 'NewsletterForm must not emit inline scripts');
    assert.doesNotMatch(
      formSource,
      /challenges\.cloudflare\.com/u,
      'Turnstile must not be loaded eagerly in HTML'
    );
    assert.match(rssRouteSource, /export const prerender = true;/u);

    assert.match(
      scriptSource,
      /https:\/\/challenges\.cloudflare\.com\/turnstile\/v0\/api\.js\?render=explicit/u
    );
    assert.match(scriptSource, /focusin/u);
    assert.match(scriptSource, /pointerdown/u);
    assert.match(scriptSource, /\/rss\.xml/u);
    assert.match(scriptSource, /turnstileToken/u);
    assert.match(scriptSource, /crossPromo/u);
  });

  it('removes failed Turnstile scripts, preserves RSS fallback on submit, and recovers when retry succeeds', async () => {
    const scriptSource = await readFile(path.join(websiteRoot, 'public/scripts/newsletter.js'), 'utf8');

    class MockElement {
      tag: string;
      dataset: Record<string, string> = {};
      hidden = false;
      disabled = false;
      src = '';
      href = '';
      textContent = '';
      value = '';
      checked = false;
      children: Array<MockElement | { text: string }> = [];
      listeners = new Map<string, Array<(event?: unknown) => void>>();
      parent: MockElement | null = null;
      constructor(tag = 'div') {
        this.tag = tag;
      }
      addEventListener(type: string, fn: (event?: unknown) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      dispatch(type: string, event: unknown = { preventDefault() {} }) {
        const list = [...(this.listeners.get(type) ?? [])];
        for (const fn of list) fn(event);
      }
      append(...nodes: Array<MockElement | { text: string }>) {
        for (const node of nodes) {
          if (node instanceof MockElement) node.parent = this;
          this.children.push(node);
        }
      }
      replaceChildren() {
        this.children = [];
      }
      remove() {
        if (!this.parent) return;
        this.parent.children = this.parent.children.filter(child => child !== this);
        this.parent = null;
      }
      getAttribute() {
        return 'dark';
      }
      checkValidity() {
        return true;
      }
      focus() {}
      querySelector(selector: string): MockElement | null {
        if (selector === 'input[name="email"]') return emailInput;
        if (selector === 'input[name="crossPromo"]') return crossPromoInput;
        if (selector === 'button[type="submit"]') return submitBtn;
        if (selector === '[data-newsletter-status]') return statusEl;
        if (selector === '[data-newsletter-turnstile]') return widgetSlot;
        return null;
      }
    }

    class MockForm extends MockElement {}
    class MockInput extends MockElement {}
    class MockButton extends MockElement {}

    const head = new MockElement('head');
    const form = new MockForm('form');
    form.dataset = {
      turnstileSiteKey: 'site-key-123',
      turnstileErrorPrefix: 'Verification failed. Use ',
      turnstileErrorSuffix: '.',
      rssLink: 'RSS',
      missingVerification: 'Complete check first.',
      submitting: 'Subscribing...',
      success: 'Done.',
    };
    const emailInput = new MockInput('input');
    emailInput.value = 'dev@example.com';
    const crossPromoInput = new MockInput('input');
    const submitBtn = new MockButton('button');
    submitBtn.textContent = 'Subscribe';
    const statusEl = new MockElement('p');
    const widgetSlot = new MockElement('div');
    widgetSlot.hidden = true;

    const sandboxWindow: Record<string, unknown> = {};
    const doc = {
      readyState: 'complete',
      head,
      documentElement: new MockElement('html'),
      createElement: (tag: string) => new MockElement(tag),
      createTextNode: (text: string) => ({ text }),
      querySelector: (selector: string) => {
        if (selector.startsWith('script[src=')) {
          return head.children.find(child => child instanceof MockElement && child.tag === 'script') ?? null;
        }
        return null;
      },
      querySelectorAll: (selector: string) => (selector === '[data-newsletter-form]' ? [form] : []),
      addEventListener() {},
    };

    vm.runInNewContext(scriptSource, {
      window: sandboxWindow,
      document: doc,
      HTMLElement: MockElement,
      HTMLFormElement: MockForm,
      HTMLInputElement: MockInput,
      HTMLButtonElement: MockButton,
      fetch: async () => ({ ok: true }),
    });

    // First focus appends the Turnstile script; simulate network error.
    form.dispatch('focusin');
    assert.equal(head.children.length, 1);
    const firstScript = head.children[0] as MockElement;
    firstScript.dispatch('error');
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(head.children.length, 0, 'failed script element must be removed from head');
    assert.equal(statusEl.dataset.state, 'error');
    assert.ok(statusEl.children.some(child => child instanceof MockElement && child.href === '/rss.xml'));

    // Submitting while Turnstile failed must retry and keep the RSS error fallback instead of info prompt.
    form.dispatch('submit');
    assert.equal(statusEl.dataset.state, 'error');
    assert.ok(statusEl.children.some(child => child instanceof MockElement && child.href === '/rss.xml'));
    assert.equal(head.children.length, 1, 'retry must inject a fresh Turnstile script');

    // Simulate network recovery on retry + Turnstile callback producing a token.
    let capturedCallback: ((token: string) => void) | null = null;
    sandboxWindow.turnstile = {
      render: (_slot: unknown, opts: { callback: (token: string) => void }) => {
        capturedCallback = opts.callback;
        return 'widget-1';
      },
      reset: () => {},
    };
    const retryScript = head.children[0] as MockElement;
    retryScript.dispatch('load');
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(widgetSlot.hidden, false);
    assert.ok(capturedCallback, 'Turnstile render callback must be registered');
    capturedCallback!('tok-abc');
    assert.equal(statusEl.dataset.state, 'idle', 'stale Turnstile error must clear once token arrives');
  });

  it('uses zero left accent bars in NewsletterForm and Footer', async () => {
    const [formSource, footerSource] = await Promise.all([
      readFile(path.join(websiteRoot, 'src/components/NewsletterForm.astro'), 'utf8'),
      readFile(path.join(websiteRoot, 'src/components/Footer.astro'), 'utf8'),
    ]);

    const leftBarRe = /\b(border-left|border-inline-start|border-l-\d|border-s-\d)\b/iu;
    assert.doesNotMatch(formSource, leftBarRe, 'NewsletterForm must not use left accent bars');
    assert.doesNotMatch(footerSource, leftBarRe, 'Footer must not use left accent bars');
  });
});
