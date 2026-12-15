import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { en } from '../src/i18n/en.ts';
import { es } from '../src/i18n/es.ts';

const websiteRoot = fileURLToPath(new URL('..', import.meta.url));
const repoRoot = path.resolve(websiteRoot, '..');
const read = (name: string) => readFileSync(path.join(repoRoot, name), 'utf8');

test('Pro displays Early Adopter $39 with crossed-out $59 and March 15, 2027 deadline in EN and ES', () => {
  for (const [locale, copy, expectedDate, expectedPerpetual, expectedUpdates] of [
    ['en', en, 'March 15, 2027', /Perpetual license/u, /12 months of updates/u],
    ['es', es, '15 de marzo de 2027', /Licencia perpetua/u, /12 meses de actualizaciones/u],
  ] as const) {
    const proTier = copy.pricing.table.tiers.find((tier) => tier.id === 'pro_lifetime');
    assert.ok(proTier && 'originalPrice' in proTier, `${locale}: Pro tier must declare originalPrice`);
    assert.equal(proTier.price, '$39', `${locale}: Pro Early Adopter price must be $39`);
    assert.equal(proTier.originalPrice, '$59', `${locale}: Pro regular price must stay $59`);
    assert.equal(proTier.promoTag, 'Early Adopter', `${locale}: Pro promo tag must name Early Adopter`);
    assert.ok(proTier.promoNote.includes(expectedDate), `${locale}: Pro promo note must include ${expectedDate}`);
    assert.match(proTier.bestFor, expectedPerpetual, `${locale}: Pro bestFor must highlight perpetual license`);
    assert.match(proTier.bestFor, expectedUpdates, `${locale}: Pro bestFor must highlight 12 months of updates`);

    const teaserPro = copy.home.pricingTeaser.tiers.find((tier) => tier.name === 'Pro');
    assert.ok(teaserPro && 'originalPrice' in teaserPro, `${locale}: Home Pro teaser must declare originalPrice`);
    assert.match(teaserPro.price, /\$39/u, `${locale}: Home Pro teaser must show $39`);
    assert.equal(teaserPro.originalPrice, '$59', `${locale}: Home Pro teaser must keep $59`);
    assert.ok(teaserPro.desc.includes(expectedDate), `${locale}: Home Pro teaser must include ${expectedDate}`);
  }
});

test('pricing components render crossed-out original price without left accent bars', () => {
  const pricingTable = read('website/src/components/PricingTable.astro');
  const pricingTeaser = read('website/src/components/PricingTeaser.astro');

  for (const [name, source] of [
    ['PricingTable.astro', pricingTable],
    ['PricingTeaser.astro', pricingTeaser],
  ] as const) {
    assert.match(source, /<del class="tier-price-original">/u, `${name}: must render semantic <del> for regular price`);
    assert.match(source, /text-decoration:\s*line-through/u, `${name}: must style original price with line-through`);
    assert.doesNotMatch(source, /border-left|border-inline-start/u, `${name}: must not add left accent bars`);
  }
});

test('press kit pricing one-pager stays synced with Early Adopter $39 and regular $59', () => {
  const canonical = read('docs/press-kit/pricing-one-pager.md');
  const vendored = read('website/src/content/press-kit/pricing-one-pager.md');

  assert.equal(vendored, canonical);
  assert.match(canonical, /\$39/u);
  assert.match(canonical, /\$59/u);
  assert.match(canonical, /March 15, 2027/u);
  assert.match(canonical, /15 de marzo de 2027/u);
});

test('README quotes the Early Adopter price and deadline next to the regular price', () => {
  const proLine = read('README.md')
    .split('\n')
    .find((line) => line.startsWith('- **Pro**'));

  assert.ok(proLine, 'README must list the Pro tier');
  assert.match(proLine, /\$39/u);
  assert.match(proLine, /\$59/u);
  assert.match(proLine, /March 15, 2027/u);
});
