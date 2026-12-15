import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { proOffer, proOfferJsonLd } from '../src/data/proPricing.ts';
import { en, proOfferCopy as proOfferCopyEn } from '../src/i18n/en.ts';
import { es, proOfferCopy as proOfferCopyEs } from '../src/i18n/es.ts';

const websiteRoot = fileURLToPath(new URL('..', import.meta.url));
const repoRoot = path.resolve(websiteRoot, '..');
const read = (name: string) => readFileSync(path.join(repoRoot, name), 'utf8');

const LAST_INSTANT = new Date('2027-03-15T23:59:59Z');
const FIRST_AFTER = new Date('2027-03-16T00:00:00Z');

const locales = [
  ['en', proOfferCopyEn, 'March 15, 2027'],
  ['es', proOfferCopyEs, '15 de marzo de 2027'],
] as const;

test('the offer is active through the last second of March 15, 2027 UTC and then falls back to $59', () => {
  const during = proOffer(LAST_INSTANT);
  assert.equal(during.active, true);
  assert.equal(during.price, '$39');
  assert.equal(during.regularPrice, '$59');
  assert.equal(during.validUntil, '2027-03-15');
  assert.deepEqual(during.endsOn, { en: 'March 15, 2027', es: '15 de marzo de 2027' });

  const after = proOffer(FIRST_AFTER);
  assert.equal(after.active, false);
  assert.equal(after.price, '$59');
});

test('while active, every Pro surface shows $39 with the regular $59 and the deadline', () => {
  for (const [locale, proOfferCopy, date] of locales) {
    const copy = proOfferCopy(proOffer(LAST_INSTANT));
    assert.equal(copy.table.price, '$39', locale);
    assert.equal(copy.table.originalPrice, '$59', locale);
    assert.equal(copy.table.promoTag, 'Early Adopter', locale);
    assert.ok(copy.table.promoNote?.includes(date), `${locale}: promo note must include ${date}`);
    assert.match(copy.teaser.price, /^\$39 /u, locale);
    assert.equal(copy.teaser.originalPrice, '$59', locale);
    assert.ok(copy.teaser.desc.includes(date), `${locale}: teaser must include ${date}`);
    for (const key of ['seoPro', 'ledePro', 'pressPro', 'licensingFee'] as const) {
      assert.ok(copy[key].includes('$39') && copy[key].includes('$59'), `${locale}: ${key} prices`);
      assert.ok(copy[key].includes(date), `${locale}: ${key} must include ${date}`);
    }
  }
});

test('after the end date, every Pro surface shows plain $59 with no badge, strike-through or deadline', () => {
  for (const [locale, proOfferCopy] of locales) {
    const copy = proOfferCopy(proOffer(FIRST_AFTER));
    assert.equal(copy.table.price, '$59', locale);
    assert.match(copy.teaser.price, /^\$59 /u, locale);
    const serialized = JSON.stringify(copy);
    assert.doesNotMatch(serialized, /\$39|Early Adopter|2027|originalPrice|promo/u, locale);
  }
});

test('the built dictionaries read the shared offer', () => {
  const offer = proOffer();
  for (const [copy, proOfferCopy] of [
    [en, proOfferCopyEn],
    [es, proOfferCopyEs],
  ] as const) {
    const proTier = copy.pricing.table.tiers.find(tier => tier.id === 'pro_lifetime');
    assert.equal(proTier?.price, proOfferCopy(offer).table.price);
    assert.equal(proTier && 'originalPrice' in proTier, offer.active);
  }
});

test('pages derive the offer instead of hardcoding it', () => {
  for (const name of [
    'website/src/pages/index.astro',
    'website/src/pages/licensing.astro',
    'website/src/pages/es/licensing.astro',
  ]) {
    const source = read(name);
    assert.doesNotMatch(source, /\$39|'39'|2027-03-15/u, `${name}: must not hardcode the offer`);
    assert.match(source, /proOffer/u, `${name}: must read the shared offer`);
  }
});

test('pricing components render a semantic <del> without left accent bars', () => {
  for (const name of ['PricingTable.astro', 'PricingTeaser.astro']) {
    const source = read(`website/src/components/${name}`);
    assert.match(source, /<del class="tier-price-original">/u, `${name}: must render <del>`);
    assert.match(source, /text-decoration:\s*line-through/u, `${name}: must strike the price`);
    assert.doesNotMatch(source, /border-left|border-inline-start/u, `${name}: no left accent bars`);
  }
});

test('the Pro Offer JSON-LD carries $39 and priceValidUntil only while the offer is active', () => {
  const during = proOfferJsonLd(proOffer(LAST_INSTANT));
  assert.equal(during.price, '39');
  assert.equal(during.priceValidUntil, '2027-03-15');

  const after = proOfferJsonLd(proOffer(FIRST_AFTER));
  assert.equal(after.price, '59');
  assert.ok(!('priceValidUntil' in after), 'priceValidUntil must disappear after the end date');
  for (const offer of [during, after]) {
    assert.equal(offer['@type'], 'Offer');
    assert.equal(offer.name, 'Pro');
    assert.equal(offer.priceCurrency, 'USD');
  }
});

// Static copy cannot expire, so it only has to keep $59 and pair any $39 with its end date.
function assertOfferStaysDated(text: string, label: string, endDate: string) {
  assert.match(text, /\$59/u, `${label}: must keep the regular $59`);
  if (text.includes('$39')) {
    assert.ok(text.includes(endDate), `${label}: $39 must appear next to ${endDate}`);
  }
}

test('README and press kit keep $59 and date any $39, and stay synced', () => {
  const canonical = read('docs/press-kit/pricing-one-pager.md');
  assert.equal(read('website/src/content/press-kit/pricing-one-pager.md'), canonical);

  const proRows = canonical.split('\n').filter(line => line.startsWith('| Pro '));
  assert.equal(proRows.length, 2, 'press kit must have an English and a Spanish Pro row');
  assertOfferStaysDated(proRows[0], 'press kit (en)', 'March 15, 2027');
  assertOfferStaysDated(proRows[1], 'press kit (es)', '15 de marzo de 2027');

  const proLine = read('README.md')
    .split('\n')
    .find(line => line.startsWith('- **Pro**'));
  assert.ok(proLine, 'README must list the Pro tier');
  assertOfferStaysDated(proLine, 'README', 'March 15, 2027');
});
