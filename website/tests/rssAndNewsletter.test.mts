import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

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

    const voseoRe = /\b(podés|tenés|querés|sabés|necesitás|pegá|copiá|probá|revisá|elegí|activá)\b/iu;
    for (const value of Object.values(es.footer.newsletter)) {
      assert.doesNotMatch(value, voseoRe);
    }
  });

  it('wires Base.astro, Footer.astro, NewsletterForm.astro, and external newsletter.js safely', async () => {
    const [baseSource, footerSource, formSource, scriptSource] = await Promise.all([
      readFile(path.join(websiteRoot, 'src/layouts/Base.astro'), 'utf8'),
      readFile(path.join(websiteRoot, 'src/components/Footer.astro'), 'utf8'),
      readFile(path.join(websiteRoot, 'src/components/NewsletterForm.astro'), 'utf8'),
      readFile(path.join(websiteRoot, 'public/scripts/newsletter.js'), 'utf8'),
    ]);

    assert.match(
      baseSource,
      /<link rel="alternate" type="application\/rss\+xml" title="Lingua Releases" href="\/rss\.xml" \/>/u
    );
    assert.match(baseSource, /<script is:inline src="\/scripts\/newsletter\.js" defer><\/script>/u);

    assert.match(footerSource, /<NewsletterForm locale=\{locale\} \/>/u);
    assert.match(footerSource, /href="\/rss\.xml"/u);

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
