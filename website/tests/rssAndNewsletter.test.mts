import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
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
const requireFromAstro = createRequire(import.meta.resolve('astro/package.json'));
const { transform: transformAstro } = requireFromAstro('@astrojs/compiler-rs') as {
  transform: (
    source: string,
    options: { compact: boolean | 'jsx'; filename: string }
  ) => { code: string };
};
const JAMMED_INLINE_TAG_RE =
  /(?:[\p{L}\p{N};:,.\?!)]<(?:a|strong|code)\b|<\/(?:a|strong|code)>[\p{L}\p{N}(])/gu;
const VOSEO_RE =
  /(?<![\p{L}])(podés|tenés|querés|sabés|necesitás|pegá|copiá|probá|revisá|elegí|activá|cancelá|marcá|escribí|recibís)(?![\p{L}])/iu;

async function listAstroFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listAstroFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith('.astro')) {
      files.push(full);
    }
  }
  return files;
}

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
  queryMap: Record<string, MockElement | null> = {};

  constructor(tag = 'div') {
    this.tag = tag.toLowerCase();
  }

  get parentElement(): MockElement | null {
    return this.parent;
  }

  addEventListener(type: string, fn: (event?: unknown) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: (event?: unknown) => void) {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((entry) => entry !== fn)
    );
  }

  listenerCount(type: string): number {
    return (this.listeners.get(type) ?? []).length;
  }

  dispatch(type: string, event: unknown = { preventDefault() {} }) {
    const list = [...(this.listeners.get(type) ?? [])];
    for (const fn of list) fn(event);
  }

  matchesSingle(selector: string): boolean {
    const trimmed = selector.trim();
    if (trimmed === 'a[href]') {
      return this.tag === 'a' && this.href.length > 0;
    }
    if (trimmed === '[data-newsletter-privacy]') {
      return Object.prototype.hasOwnProperty.call(this.dataset, 'newsletterPrivacy');
    }
    return false;
  }

  closest(selector: string): MockElement | null {
    const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
    let current: MockElement | null = this;
    while (current) {
      if (parts.some((part) => current!.matchesSingle(part))) {
        return current;
      }
      current = current.parent;
    }
    return null;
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
    this.parent.children = this.parent.children.filter((child) => child !== this);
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
    return this.queryMap[selector] ?? null;
  }
}

class MockForm extends MockElement {}
class MockInput extends MockElement {}
class MockButton extends MockElement {}

async function createNewsletterHarness() {
  const scriptSource = await readFile(path.join(websiteRoot, 'public/scripts/newsletter.js'), 'utf8');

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

  const privacyParagraph = new MockElement('p');
  privacyParagraph.dataset.newsletterPrivacy = '';
  const privacyLink = new MockElement('a');
  privacyLink.href = '/privacy#release-updates';
  privacyParagraph.append(privacyLink);
  form.append(emailInput, crossPromoInput, submitBtn, privacyParagraph, widgetSlot, statusEl);

  form.queryMap = {
    'input[name="email"]': emailInput,
    'input[name="crossPromo"]': crossPromoInput,
    'button[type="submit"]': submitBtn,
    '[data-newsletter-status]': statusEl,
    '[data-newsletter-turnstile]': widgetSlot,
  };

  const sandboxWindow: Record<string, unknown> = {};
  const doc = {
    readyState: 'complete',
    head,
    documentElement: new MockElement('html'),
    createElement: (tag: string) => new MockElement(tag),
    createTextNode: (text: string) => ({ text }),
    querySelector: (selector: string) => {
      if (selector.startsWith('script[src=')) {
        return head.children.find((child) => child instanceof MockElement && child.tag === 'script') ?? null;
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

  return {
    head,
    form,
    emailInput,
    crossPromoInput,
    submitBtn,
    statusEl,
    widgetSlot,
    privacyParagraph,
    privacyLink,
    sandboxWindow,
  };
}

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

    assert.match('Probá el feed', VOSEO_RE);
    for (const value of Object.values(es.footer.newsletter)) {
      assert.doesNotMatch(value, VOSEO_RE);
    }

    assert.ok(en.footer.newsletter.privacyNoticePrefix.length > 0);
    assert.ok(en.footer.newsletter.privacyLink.length > 0);
    assert.ok(en.footer.newsletter.privacyNoticeSuffix.length > 0);
    assert.ok(es.footer.newsletter.privacyNoticePrefix.length > 0);
    assert.ok(es.footer.newsletter.privacyLink.length > 0);
    assert.ok(es.footer.newsletter.privacyNoticeSuffix.length > 0);

    for (const badClaim of [/Release updates only/iu, /One-click unsubscribe/iu]) {
      assert.doesNotMatch(en.footer.newsletter.privacyNoticePrefix, badClaim);
    }
    for (const badClaim of [/Solo avisos de versiones/iu, /Baja en un clic/iu]) {
      assert.doesNotMatch(es.footer.newsletter.privacyNoticePrefix, badClaim);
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
    const { head, form, statusEl, widgetSlot, sandboxWindow } = await createNewsletterHarness();

    // First focus appends the Turnstile script; simulate network error.
    form.dispatch('focusin');
    assert.equal(head.children.length, 1);
    const firstScript = head.children[0] as MockElement;
    firstScript.dispatch('error');
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(head.children.length, 0, 'failed script element must be removed from head');
    assert.equal(statusEl.dataset.state, 'error');
    assert.ok(statusEl.children.some((child) => child instanceof MockElement && child.href === '/rss.xml'));

    // Submitting while Turnstile failed must retry and keep the RSS error fallback instead of info prompt.
    form.dispatch('submit');
    assert.equal(statusEl.dataset.state, 'error');
    assert.ok(statusEl.children.some((child) => child instanceof MockElement && child.href === '/rss.xml'));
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
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(widgetSlot.hidden, false);
    assert.ok(capturedCallback, 'Turnstile render callback must be registered');
    capturedCallback!('tok-abc');
    assert.equal(statusEl.dataset.state, 'idle', 'stale Turnstile error must clear once token arrives');
  });

  it('does not load Turnstile on privacy notice or link interactions, then loads once on email focus', async () => {
    const { head, form, emailInput, privacyParagraph, privacyLink } = await createNewsletterHarness();
    const privacyTextNode = { parentElement: privacyParagraph };

    assert.equal(form.listenerCount('focusin'), 1);
    assert.equal(form.listenerCount('pointerdown'), 1);

    for (const target of [privacyLink, privacyParagraph, privacyTextNode]) {
      form.dispatch('focusin', { target });
      form.dispatch('pointerdown', { target });
    }

    assert.equal(head.children.length, 0, 'privacy interactions must not inject Turnstile script');
    assert.equal(form.listenerCount('focusin'), 1, 'focusin listener must stay registered');
    assert.equal(form.listenerCount('pointerdown'), 1, 'pointerdown listener must stay registered');

    form.dispatch('focusin', { target: emailInput });
    assert.equal(head.children.length, 1, 'email focus must inject exactly 1 Turnstile script');
    assert.equal(form.listenerCount('focusin'), 0, 'focusin listener must be removed after trigger');
    assert.equal(form.listenerCount('pointerdown'), 0, 'pointerdown listener must be removed after trigger');
  });

  it('ensures every email-collecting Astro form links to privacy and wires aria-describedby', async () => {
    const astroFiles = await listAstroFiles(path.join(websiteRoot, 'src'));
    const formFiles: string[] = [];

    for (const filePath of astroFiles) {
      const source = await readFile(filePath, 'utf8');
      if (!/<form\b/iu.test(source) && !/type=["']email["']/iu.test(source)) continue;
      formFiles.push(path.relative(websiteRoot, filePath));

      assert.match(
        source,
        /localizePath\([^)]*\/privacy#release-updates|href=["'][^"']*\/privacy(?:#[\w-]+)?["']/u,
        `${filePath} must link to the localized privacy page`
      );
      assert.match(
        source,
        /aria-describedby=\{?[a-zA-Z0-9_${}-]+\}?/u,
        `${filePath} must wire aria-describedby on its email input`
      );
      if (source.includes('data-newsletter-form')) {
        assert.match(
          source,
          /data-newsletter-privacy/u,
          `${filePath} must mark the privacy notice element with data-newsletter-privacy`
        );
      }
    }

    assert.ok(formFiles.length > 0, 'expected at least one form component in website/src');
  });

  it('discloses every newsletter payload field and backend data flow in EN and ES privacy pages', async () => {
    const [scriptSource, enPrivacy, esPrivacy, legalLayout] = await Promise.all([
      readFile(path.join(websiteRoot, 'public/scripts/newsletter.js'), 'utf8'),
      readFile(path.join(websiteRoot, 'src/pages/privacy.astro'), 'utf8'),
      readFile(path.join(websiteRoot, 'src/pages/es/privacy.astro'), 'utf8'),
      readFile(path.join(websiteRoot, 'src/layouts/Legal.astro'), 'utf8'),
    ]);

    assert.match(legalLayout, /scroll-margin-top:\s*6\.5rem/u, 'Legal layout must offset anchored headings');

    const stringifyMatch = scriptSource.match(/body:\s*JSON\.stringify\(\{([\s\S]*?)\}\)/u);
    assert.ok(stringifyMatch, 'could not parse JSON.stringify payload in newsletter.js');
    const payloadKeys = [...stringifyMatch[1]!.matchAll(/^\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*(?::|,|$)/gmu)]
      .map((m) => m[1]!)
      .sort();

    const PAYLOAD_DISCLOSURE_MATCHERS: Record<string, { en: RegExp; es: RegExp }> = {
      email: { en: /email address/iu, es: /correo electr[oó]nico/iu },
      product: { en: /product\s*\(<code>lingua<\/code>\)/iu, es: /producto\s*\(<code>lingua<\/code>\)/iu },
      lang: { en: /language\s*\(<code>en<\/code>\s*or\s*<code>es<\/code>\)/iu, es: /idioma\s*\(<code>en<\/code>\s*o\s*<code>es<\/code>\)/iu },
      crossPromo: { en: /cross-promotion/iu, es: /promoci[oó]n cruzada|nuevas apps/iu },
      source: { en: /signup source\s*\(<code>site<\/code>\)/iu, es: /origen de la suscripci[oó]n\s*\(<code>site<\/code>\)/iu },
      turnstileToken: { en: /verification token/iu, es: /token de verificaci[oó]n/iu },
    };

    assert.deepEqual(
      Object.keys(PAYLOAD_DISCLOSURE_MATCHERS).sort(),
      payloadKeys,
      'PAYLOAD_DISCLOSURE_MATCHERS must match the exact payload keys sent by newsletter.js'
    );

    const enDate = enPrivacy.match(/lastUpdated="(\d{4}-\d{2}-\d{2})"/u)?.[1];
    const esDate = esPrivacy.match(/lastUpdated="(\d{4}-\d{2}-\d{2})"/u)?.[1];
    assert.ok(enDate && esDate, 'both privacy pages must have ISO lastUpdated dates');
    assert.equal(enDate, esDate, 'EN and ES privacy pages must have matching lastUpdated dates');
    assert.ok(enDate > '2026-11-04', `lastUpdated (${enDate}) must be strictly newer than 2026-11-04`);

    assert.doesNotMatch(esPrivacy, VOSEO_RE, 'es/privacy.astro must not contain rioplatense voseo');

    const extractReleaseUpdatesSection = (html: string, label: string): string => {
      const start = html.indexOf('<h2 id="release-updates">');
      assert.ok(start !== -1, `${label} must contain <h2 id="release-updates">`);
      const afterHeading = html.indexOf('</h2>', start);
      const nextH2 = html.indexOf('<h2', afterHeading);
      const section = nextH2 === -1 ? html.slice(start) : html.slice(start, nextH2);
      return section.replace(/\s+/gu, ' ');
    };

    const enSection = extractReleaseUpdatesSection(enPrivacy, 'privacy.astro');
    const esSection = extractReleaseUpdatesSection(esPrivacy, 'es/privacy.astro');

    for (const [key, matchers] of Object.entries(PAYLOAD_DISCLOSURE_MATCHERS)) {
      assert.match(enSection, matchers.en, `EN release-updates section must disclose ${key}`);
      assert.match(esSection, matchers.es, `ES release-updates section must disclose ${key}`);
    }

    const sharedRequired: Array<[string, RegExp]> = [
      ['updates.johnny4young.dev', /updates\.johnny4young\.dev\/api\/subscribe/u],
      ['updates.linguacode.dev distinction', /updates\.linguacode\.dev/u],
      ['Cloudflare Workers', /Cloudflare Worker/iu],
      ['Cloudflare D1', /Cloudflare D1/u],
      ['Cloudflare KV', /Cloudflare KV/u],
      ['Turnstile lazy-load + signals', /challenges\.cloudflare\.com/u],
      ['Turnstile Privacy Addendum link', /https:\/\/www\.cloudflare\.com\/turnstile-privacy-policy\//u],
      ['Resend', /Resend/u],
      ['48-hour confirmation link', /48\s*(hours|horas)/iu],
      ['List-Unsubscribe header', /List-Unsubscribe/u],
      ['hello@linguacode.dev erasure contact', /hello@linguacode\.dev/u],
    ];

    for (const [label, pattern] of sharedRequired) {
      assert.match(enSection, pattern, `EN release-updates section must cover ${label}`);
      assert.match(esSection, pattern, `ES release-updates section must cover ${label}`);
    }

    // Processor + controller distinction and non-deletion on unsubscribe
    assert.match(enSection, /processor[\s\S]*controller/iu);
    assert.match(esSection, /encargado[\s\S]*responsable/iu);
    assert.match(enSection, /confirmation page/iu);
    assert.match(esSection, /p[aá]gina de confirmaci[oó]n/iu);
    assert.match(enSection, /rather than deleting it automatically|not purged automatically/iu);
    assert.match(esSection, /en lugar de eliminarlo autom[aá]ticamente|no se purgan autom[aá]ticamente/iu);
  });

  it('preserves spacing around inline tags in #release-updates after Astro HTML compression', async () => {
    const extractRawReleaseUpdates = (markup: string, label: string): string => {
      const start = markup.indexOf('<h2 id="release-updates">');
      assert.ok(start !== -1, `${label} must contain <h2 id="release-updates">`);
      const afterHeading = markup.indexOf('</h2>', start);
      assert.ok(afterHeading !== -1, `${label} must close #release-updates heading`);
      const nextH2 = markup.indexOf('<h2', afterHeading);
      return nextH2 === -1 ? markup.slice(start) : markup.slice(start, nextH2);
    };

    const assertNoJammedInlineTags = (section: string, label: string): void => {
      assert.ok(section.includes('<a '), `${label} must contain inline <a> tags`);
      assert.ok(section.includes('<strong>'), `${label} must contain inline <strong> tags`);
      assert.ok(section.includes('<code>'), `${label} must contain inline <code> tags`);

      const jammed = [...section.matchAll(JAMMED_INLINE_TAG_RE)].map((match) => {
        const idx = match.index ?? 0;
        return section.slice(Math.max(0, idx - 18), Math.min(section.length, idx + match[0].length + 22));
      });
      assert.deepEqual(
        jammed,
        [],
        `${label} has inline tags jammed against adjacent text after compressHTML`
      );
    };

    const pages = [
      { src: 'src/pages/privacy.astro', dist: 'dist/privacy/index.html' },
      { src: 'src/pages/es/privacy.astro', dist: 'dist/es/privacy/index.html' },
    ];

    for (const page of pages) {
      const srcPath = path.join(websiteRoot, page.src);
      const source = await readFile(srcPath, 'utf8');
      const compiled = transformAstro(source, { compact: 'jsx', filename: srcPath });
      assertNoJammedInlineTags(
        extractRawReleaseUpdates(compiled.code, `${page.src} (compiled)`),
        `${page.src} (compiled)`
      );

      const distPath = path.join(websiteRoot, page.dist);
      if (existsSync(distPath)) {
        const builtHtml = await readFile(distPath, 'utf8');
        assertNoJammedInlineTags(
          extractRawReleaseUpdates(builtHtml, page.dist),
          page.dist
        );
      }
    }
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
