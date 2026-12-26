import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

import releaseSnapshot from '../src/data/latest-release.json' with { type: 'json' };
import {
  extractReleaseHighlights,
  loadPublishedChangelog,
  releaseSeries,
  sectionCategory,
  splitChangelogItem,
  summarizeReleaseCounts,
} from '../src/lib/changelog.ts';
import { findSidecarAssets, inferPlatformAndArch, type Release } from '../src/lib/releases.ts';

const websiteRoot = fileURLToPath(new URL('..', import.meta.url));
const docsRoot = path.join(websiteRoot, 'src/content/docs');

describe('bilingual docs parity and quality', () => {
  it('ships identical English and Spanish doc slugs including all workspace and community guides', () => {
    const enFiles = readdirSync(path.join(docsRoot, 'en'))
      .filter(f => f.endsWith('.md'))
      .sort();
    const esFiles = readdirSync(path.join(docsRoot, 'es'))
      .filter(f => f.endsWith('.md'))
      .sort();

    assert.deepEqual(enFiles, esFiles);
    for (const required of [
      'getting-started.md',
      'reproducible-run.md',
      'sql-workspace.md',
      'http-workspace.md',
      'notebooks-and-debugging.md',
      'languages.md',
      'licensing-and-pro.md',
      'offline-mode.md',
      'privacy-and-telemetry.md',
      'troubleshooting.md',
      'keyboard-shortcuts.md',
      'utilities.md',
    ]) {
      assert.ok(enFiles.includes(required), `missing EN doc ${required}`);
    }
  });

  it('keeps Spanish docs in neutral tuteo (no rioplatense voseo)', () => {
    const esDir = path.join(docsRoot, 'es');
    const voseoRe = /\b(podés|tenés|querés|sabés|necesitás|pegá|copiá|probá|revisá|elegí|activá)\b/iu;
    for (const file of readdirSync(esDir).filter(f => f.endsWith('.md'))) {
      const text = readFileSync(path.join(esDir, file), 'utf8');
      assert.doesNotMatch(text, voseoRe, `${file} contains voseo`);
    }
  });

  it('preserves explicit spaces before inline Pyodide and lockfile tags under Astro compressHTML', () => {
    const pagesRoot = path.join(websiteRoot, 'src/pages');
    const features = readFileSync(path.join(pagesRoot, 'features.astro'), 'utf8');
    const securityEn = readFileSync(path.join(pagesRoot, 'security.astro'), 'utf8');
    const securityEs = readFileSync(path.join(pagesRoot, 'es/security.astro'), 'utf8');

    assert.match(
      features,
      /\{' '\}\s*<a href=\{localizePath\(locale, '\/security'\)\}>Pyodide v\d+\.\d+\.\d+<\/a>/u,
      'features.astro must preserve an explicit space before the Pyodide security link'
    );
    assert.match(
      features,
      /\{' '\}\s*<code>runtime-assets\.lock\.json<\/code>/u,
      'features.astro must preserve an explicit space before runtime-assets.lock.json'
    );
    assert.match(
      securityEn,
      /\{' '\}\s*<code>runtime-assets\.lock\.json<\/code>/u,
      'security.astro must preserve an explicit space before runtime-assets.lock.json'
    );
    assert.match(
      securityEs,
      /\{' '\}\s*<code>runtime-assets\.lock\.json<\/code>/u,
      'es/security.astro must preserve an explicit space before runtime-assets.lock.json'
    );
  });
});

describe('changelog and release presentation helpers', () => {
  it('splits colon and strong leads without breaking inline code tags', () => {
    const colon = splitChangelogItem(
      'Settings › Languages › Rust edition: run, debug and format desktop Rust as edition 2021 or 2024.'
    );
    assert.equal(colon.leadText, 'Settings › Languages › Rust edition');
    assert.match(colon.detailHtml, /^run, debug and format/);

    const withCode = splitChangelogItem(
      'One-click <code>Query in SQL</code> bridge from HTTP responses: JSON payloads load into Local DuckDB.'
    );
    assert.equal(withCode.leadText, 'One-click Query in SQL bridge from HTTP responses');
    assert.equal(withCode.detailHtml, 'JSON payloads load into Local DuckDB.');

    const strong = splitChangelogItem('<strong>Offline mode</strong> — Runs locally without network.');
    assert.equal(strong.leadText, 'Offline mode');
    assert.equal(strong.detailHtml, 'Runs locally without network.');
  });

  it('summarizes counts and extracts highlights for every published release', async () => {
    const published = await loadPublishedChangelog();
    assert.ok(published.length > 0);
    assert.equal(releaseSeries('2.6.0'), 'v2.x');
    assert.equal(sectionCategory('Security'), 'security');

    for (const entry of published) {
      const counts = summarizeReleaseCounts(entry);
      assert.ok(counts.total > 0, `v${entry.version} has zero parsed items`);
      const highlights = extractReleaseHighlights(entry, 4);
      assert.ok(highlights.length > 0, `v${entry.version} yielded zero highlights`);
      for (const h of highlights) {
        assert.ok(h.lead.length > 0, `v${entry.version} highlight missing lead`);
      }
    }
  });

  it('resolves checksums, SBOM, and third-party license sidecars from the published snapshot', () => {
    const release: Release = {
      tag: releaseSnapshot.release.tag,
      version: releaseSnapshot.release.tag.replace(/^v/, ''),
      publishedAt: releaseSnapshot.release.publishedAt,
      htmlUrl: '/changelog',
      channel: 'stable',
      assets: releaseSnapshot.release.assets.map(a => ({
        ...a,
        ...inferPlatformAndArch(a.name),
      })),
    };
    const sidecars = findSidecarAssets(release);
    assert.equal(sidecars.checksums?.name, 'SHA256SUMS.txt');
    assert.ok(sidecars.sbom?.name.endsWith('.cyclonedx.json'));
    assert.ok(sidecars.thirdPartyLicenses?.name.includes('THIRD_PARTY_LICENSE'));
  });
});
