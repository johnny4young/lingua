import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateSecurityTxt } from '../../website/scripts/check-security-txt.mjs';

const ROOT = resolve(__dirname, '../..');
const VOSEO_PATTERN =
  /(?<![\p{L}])(?:vos|podés|tenés|querés|pegá|copiá|elegí|probá|activá|renová|necesitás)(?![\p{L}])/iu;

function readRepoFile(relativePath: string): string {
  return readFileSync(resolve(ROOT, relativePath), 'utf8');
}

describe('CRA security.txt and security-update disclosure contract', () => {
  it('publishes a valid, non-expiring /.well-known/security.txt file', () => {
    const securityTxtPath = resolve(ROOT, 'website/public/.well-known/security.txt');
    expect(existsSync(securityTxtPath)).toBe(true);

    const content = readFileSync(securityTxtPath, 'utf8');
    const result = evaluateSecurityTxt(content, { nowMs: Date.now() });
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('aligns root SECURITY.md, website/SECURITY.md, and the CRA runbook', () => {
    const rootSecurity = readRepoFile('SECURITY.md');
    const websiteSecurity = readRepoFile('website/SECURITY.md');
    const runbook = readRepoFile('docs/runbooks/cra-vulnerability-report.md');

    expect(rootSecurity).toContain('security@linguacode.dev');
    expect(rootSecurity).toContain('https://linguacode.dev/.well-known/security.txt');
    expect(rootSecurity).toMatch(/5 years/i);
    expect(rootSecurity).toMatch(/no additional cost|free/i);
    expect(rootSecurity).toMatch(/end of support|end of life/i);
    expect(rootSecurity).toMatch(/optional update renewal/i);

    expect(websiteSecurity).not.toContain('open a minimal public issue');
    expect(websiteSecurity).toContain('security@linguacode.dev');
    expect(websiteSecurity).toContain('https://linguacode.dev/.well-known/security.txt');
    expect(websiteSecurity).toContain('SECURITY.md');

    expect(runbook).toContain('/.well-known/security.txt');
    expect(runbook).toMatch(/Readiness status/i);
    expect(runbook).toMatch(/ENISA SRP/i);
    expect(runbook).toMatch(/Pending verification/i);
  });

  it('aligns bilingual website security pages with SECURITY.md and links security.txt', () => {
    const securityEn = readRepoFile('website/src/pages/security.astro');
    const securityEs = readRepoFile('website/src/pages/es/security.astro');

    expect(securityEn).not.toMatch(/72 hours/i);
    expect(securityEs).not.toMatch(/72 horas/i);

    expect(securityEn).toMatch(/2 business days/i);
    expect(securityEn).toMatch(/24 hours/i);
    expect(securityEn).toMatch(/5-year|5 years/i);
    expect(securityEn).toContain('/.well-known/security.txt');

    expect(securityEs).toMatch(/Nuestro objetivo es/i);
    expect(securityEs).not.toMatch(/Confirmamos recepción en un máximo de/i);
    expect(securityEs).toMatch(/2 días hábiles/i);
    expect(securityEs).toMatch(/24 horas/i);
    expect(securityEs).toMatch(/5 años/i);
    expect(securityEs).toContain('/.well-known/security.txt');

    const ciWorkflow = readRepoFile('.github/workflows/ci.yml');
    expect(ciWorkflow).toContain('node scripts/check-security-txt.mjs');
  });

  it('discloses free security updates during the 5-year support period across all EN and ES surfaces', () => {
    const englishSurfaces: Array<[string, RegExp]> = [
      ['website/src/i18n/en.ts', /security updates[\s\S]{0,120}5-year/i],
      ['website/src/pages/licensing.astro', /security updates[\s\S]{0,120}5-year/i],
      ['website/src/pages/terms.astro', /security updates[\s\S]{0,160}5-year/i],
      ['website/src/content/docs/en/licensing-and-pro.md', /security updates[\s\S]{0,120}5-year/i],
      ['docs/press-kit/pricing-one-pager.md', /security updates[\s\S]{0,120}5-year/i],
      ['website/src/content/press-kit/pricing-one-pager.md', /security updates[\s\S]{0,120}5-year/i],
      ['README.md', /security updates[\s\S]{0,120}5-year/i],
      ['license-server/src/lib/resend.ts', /security updates[\s\S]{0,120}5-year/i],
    ];

    for (const [path, pattern] of englishSurfaces) {
      expect(readRepoFile(path), path).toMatch(pattern);
    }

    const spanishSurfaces: Array<[string, RegExp]> = [
      ['website/src/i18n/es.ts', /actualizaciones de seguridad[\s\S]{0,140}5 años/i],
      ['website/src/pages/es/licensing.astro', /actualizaciones de seguridad[\s\S]{0,140}5 años/i],
      ['website/src/pages/es/terms.astro', /actualizaciones de seguridad[\s\S]{0,180}5 años/i],
      [
        'website/src/content/docs/es/licensing-and-pro.md',
        /actualizaciones de seguridad[\s\S]{0,140}5 años/i,
      ],
      ['docs/press-kit/pricing-one-pager.md', /actualizaciones de seguridad[\s\S]{0,140}5 años/i],
      [
        'website/src/content/press-kit/pricing-one-pager.md',
        /actualizaciones de seguridad[\s\S]{0,140}5 años/i,
      ],
    ];

    for (const [path, pattern] of spanishSurfaces) {
      const text = readRepoFile(path);
      expect(text, path).toMatch(pattern);
      expect(text, `${path} must use tuteo`).not.toMatch(VOSEO_PATTERN);
    }

    const enCommon = JSON.parse(readRepoFile('src/renderer/i18n/locales/en/common.json')) as Record<
      string,
      string
    >;
    const esCommon = JSON.parse(readRepoFile('src/renderer/i18n/locales/es/common.json')) as Record<
      string,
      string
    >;

    expect(enCommon['license.lifetimeUpdates.description']).toMatch(
      /security updates[\s\S]{0,120}5-year/i
    );
    expect(esCommon['license.lifetimeUpdates.description']).toMatch(
      /actualizaciones de seguridad[\s\S]{0,120}5 años/i
    );
    expect(esCommon['license.lifetimeUpdates.description']).not.toMatch(VOSEO_PATTERN);

    expect(readRepoFile('website/src/i18n/en.ts')).toContain('12 months of feature updates included');
    expect(readRepoFile('website/src/i18n/en.ts')).toContain(
      'Free security updates for the 5-year support period'
    );
    expect(readRepoFile('website/src/i18n/es.ts')).toContain(
      '12 meses de actualizaciones de funciones incluidos'
    );
    expect(readRepoFile('website/src/i18n/es.ts')).toContain(
      'Actualizaciones de seguridad gratuitas durante el período de soporte de 5 años'
    );
    expect(readRepoFile('website/src/pages/licensing.astro')).toContain('12 months of feature updates');
    expect(readRepoFile('website/src/pages/es/licensing.astro')).toContain(
      '12 meses de actualizaciones de funciones'
    );
    expect(readRepoFile('website/src/pages/licensing.astro')).toContain('href="/security"');
    expect(readRepoFile('website/src/pages/es/licensing.astro')).toContain('href="/es/security"');
    expect(readRepoFile('website/src/pages/terms.astro')).toContain('href="/security"');
    expect(readRepoFile('website/src/pages/es/terms.astro')).toContain('href="/es/security"');
  });
});
