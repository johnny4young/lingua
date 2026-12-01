import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PRICING_PLAN_ANCHORS, pricingUrl } from '../../../src/renderer/utils/openPricingPage';

const pricingTable = readFileSync(path.resolve(__dirname, '../../../website/src/components/PricingTable.astro'), 'utf8');

describe('pricing page anchors', () => {
  it('lands every app pricing link on a tier card the site renders with that id', () => {
    const siteAnchors = [...pricingTable.matchAll(/\banchor: '([^']+)'/g)].map((match) => match[1]);
    expect(pricingTable).toMatch(/<article id=\{meta\.anchor\}/);
    for (const anchor of PRICING_PLAN_ANCHORS) expect(siteAnchors).toContain(anchor);
  });

  it('keeps the anchor on the localized page', () => {
    expect(pricingUrl('es-MX', 'pro-lifetime')).toBe('https://linguacode.dev/es/pricing#pro-lifetime');
    expect(pricingUrl('en', 'team')).toBe('https://linguacode.dev/pricing#team');
  });
});
