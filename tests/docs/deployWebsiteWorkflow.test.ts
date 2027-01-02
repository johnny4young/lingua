/**
 * Guard for `.github/workflows/deploy-website.yml`.
 *
 * The static releases page prefers the GitHub Releases API while Astro
 * prerenders it. The deploy refreshes a trusted snapshot first and may retain
 * the committed public release while source is ahead. Publishing a release
 * switches the same guard to exact-version mode.
 */

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const WORKFLOW_PATH = resolve(__dirname, '../../.github/workflows/deploy-website.yml');
const PRO_PRICING_PATH = resolve(__dirname, '../../website/src/data/proPricing.ts');

describe('website deploy workflow', () => {
  it('builds every localized route from the release snapshot validated earlier', () => {
    expect(existsSync(WORKFLOW_PATH)).toBe(true);

    const workflow = readFileSync(WORKFLOW_PATH, 'utf-8');
    const buildStep =
      workflow.match(/\n {6}- name: Build\n[\s\S]*?(?=\n {6}- name:|$)/u)?.[0] ?? '';

    expect(buildStep).toContain('LINGUA_SOURCE: local');
    expect(buildStep).not.toContain('GITHUB_TOKEN');
    expect(buildStep).toContain('run: npm run build');
  });

  it('allows a prior public snapshot on source pushes but requires the current release on publication', () => {
    const workflow = readFileSync(WORKFLOW_PATH, 'utf-8');
    const refreshStep =
      workflow.match(/\n {6}- name: Refresh trusted release snapshot\n[\s\S]*?(?=\n {6}- name:|$)/u)?.[0] ??
      '';

    expect(refreshStep).toContain('GITHUB_TOKEN: ${{ github.token }}');
    expect(refreshStep).toContain('if [[ "${{ github.event_name }}" == "release" ]]');
    expect(refreshStep).toContain('release_args+=(--require-current)');
    expect(refreshStep).toContain('npm run sync:release -- "${release_args[@]}"');
    expect(refreshStep).toContain('npm run check:release-snapshot -- "${release_args[@]}"');
    expect(refreshStep).not.toContain('continue-on-error');
  });

  it('rebuilds the day after the Early Adopter offer ends so it expires from the deployed site', () => {
    const workflow = readFileSync(WORKFLOW_PATH, 'utf-8');
    const triggers = workflow.match(/\non:\n[\s\S]*?(?=\n\S)/u)?.[0] ?? '';
    const crons = [...triggers.matchAll(/- cron: '([^']+)'/gu)].flatMap(match => match[1] ?? []);

    // The website is a standalone project, so read its source as text instead of importing it.
    const pricingSource = readFileSync(PRO_PRICING_PATH, 'utf-8');
    const endsAt = pricingSource.match(/PRO_OFFER_ENDS_AT = '(\d{4}-\d{2}-\d{2})T[\d:]+Z'/u)?.[1];
    if (!endsAt) throw new Error('PRO_OFFER_ENDS_AT not found in website/src/data/proPricing.ts');

    const endDay = new Date(`${endsAt}T00:00:00Z`);
    const dayAfter = new Date(endDay.getTime() + 24 * 60 * 60 * 1000);
    const firesDayAfter = (cron: string) => {
      const [minute = '', hours = '', dayOfMonth = '', month = '', dayOfWeek = ''] =
        cron.split(/\s+/u);
      const has = (field: string, value: number) =>
        field === '*' || field.split(',').includes(String(value));
      return (
        has(dayOfMonth, dayAfter.getUTCDate()) &&
        has(month, dayAfter.getUTCMonth() + 1) &&
        dayOfWeek === '*' &&
        /^\d+$/u.test(minute) &&
        hours.split(',').every(hour => /^\d+$/u.test(hour) && Number(hour) < 24)
      );
    };

    expect(
      crons.some(firesDayAfter),
      `no cron fires on ${dayAfter.toISOString().slice(0, 10)}`
    ).toBe(true);

    // Just after midnight, off the top of the hour, with same-day retries.
    const [minute, hours = ''] = (crons.find(firesDayAfter) ?? '').split(/\s+/u);
    expect(Number(minute)).toBeGreaterThan(0);
    expect(hours.split(',')[0]).toBe('0');
    expect(hours.split(',').length).toBeGreaterThan(1);
    expect(workflow).not.toMatch(/ref:\s/u);
  });

  it('narrows docs path triggers to website-synced sources and pins wrangler', () => {
    const workflow = readFileSync(WORKFLOW_PATH, 'utf-8');
    expect(workflow).not.toContain("- 'docs/**'");
    expect(workflow).toContain("- 'docs/press-kit/**'");
    expect(workflow).toContain("- 'docs/seo-pages/**'");
    expect(workflow).toContain("- 'docs/examples/deterministic-run.capsule.json'");
    expect(workflow).toContain("- 'docs/runbooks/evidence-journey-pilot.md'");
    expect(workflow).toMatch(/npx --yes wrangler@\d+\.\d+\.\d+ pages deploy dist/u);
    expect(workflow).toContain("cache: 'npm'");
    expect(workflow).toContain('cache-dependency-path: website/package-lock.json');
  });
});
