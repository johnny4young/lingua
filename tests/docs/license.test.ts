/**
 * The repo must ship a real LICENSE file matching the README's
 * distribution posture. This guard fails CI if anyone lands a change that
 * removes LICENSE, drops the README posture section, or reintroduces an MIT
 * badge — any of those would republish the product under the wrong terms.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(__dirname, '../..');
const LICENSE_PATH = resolve(REPO_ROOT, 'LICENSE');
const README_PATH = resolve(REPO_ROOT, 'README.md');
const PACKAGE_PATH = resolve(REPO_ROOT, 'package.json');

describe('repository license posture', () => {
  it('ships a LICENSE file at the repo root', () => {
    expect(existsSync(LICENSE_PATH)).toBe(true);
  });

  it('LICENSE declares the FSL-1.1-MIT source-available posture and copyright', () => {
    const license = readFileSync(LICENSE_PATH, 'utf-8');
    expect(license).toContain('Functional Source License, Version 1.1, MIT Future License');
    expect(license).toContain('Copyright 2026');
    expect(license).toContain('Competing Use');
  });

  it('README carries a license badge that links to the LICENSE file', () => {
    const readme = readFileSync(README_PATH, 'utf-8');
    // The License badge alt text starts with `![License` and the surrounding
    // markdown link must point at ./LICENSE. We don't regex the full link
    // because the shields.io URL contains embedded parens.
    expect(readme).toMatch(/!\[License/);
    expect(readme).toContain('](./LICENSE)');
    expect(readme).not.toMatch(/img\.shields\.io\/badge\/license-MIT/i);
  });

  it('README intro, pricing, and audience sections are present', () => {
    const readme = readFileSync(README_PATH, 'utf-8');
    expect(readme).toContain('offline-first code runner');
    expect(readme).toContain('## Pricing and licensing');
    expect(readme).toContain('## Who it is for');
    expect(readme).toContain('linguacode.dev');
  });

  it('README declares the live-checkout posture', () => {
    const readme = readFileSync(README_PATH, 'utf-8');
    expect(readme).toContain('FSL-1.1-MIT');
    expect(readme).toMatch(/checkout (and download surface )?is live/i);
    expect(readme).toContain('linguacode.dev');
    expect(readme).not.toMatch(/commercial license purchased via/i);
  });

  it('README names the public pricing tiers', () => {
    const readme = readFileSync(README_PATH, 'utf-8');

    // Match the published pricing page. Backend slugs stay stable;
    // public copy must not expose the retired Pro Lifetime name.
    for (const tier of ['Free', 'Monthly', 'Pro', 'Team', 'Education']) {
      expect(readme, `README must mention ${tier}`).toContain(tier);
    }

    expect(readme).not.toMatch(/^- \*\*Pro Lifetime\*\*/mu);
  });

  it('public copy no longer names the retired commercial license', () => {
    const files = [
      README_PATH,
      resolve(REPO_ROOT, 'docs/press-kit/launch-copy.md'),
      resolve(REPO_ROOT, 'website/src/content/press-kit/launch-copy.md'),
      ...['en', 'es'].flatMap(locale => {
        const dir = resolve(REPO_ROOT, 'website/src/content/seo', locale);
        return readdirSync(dir)
          .filter(name => name.endsWith('.md'))
          .map(name => resolve(dir, name));
      }),
    ];
    for (const file of files) {
      expect(readFileSync(file, 'utf-8'), file).not.toMatch(
        /Licencia Comercial de Lingua|Lingua Commercial License|source-available \(commercial/iu
      );
    }
  });

  it('package.json no longer claims the MIT license', () => {
    const pkg = JSON.parse(readFileSync(PACKAGE_PATH, 'utf-8')) as {
      license: string;
    };
    expect(pkg.license).not.toBe('MIT');
    expect(pkg.license).toMatch(/SEE LICENSE IN LICENSE/);
  });
});
