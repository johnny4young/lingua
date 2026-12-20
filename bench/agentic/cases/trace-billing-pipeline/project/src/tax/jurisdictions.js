const TAX_RULES = {
  'US-CA': { rateBps: 825, vat: false, reverseChargeEligible: false, digitalSurchargeBps: 0 },
  'US-NY': { rateBps: 888, vat: false, reverseChargeEligible: false, digitalSurchargeBps: 0 },
  'US-TX': { rateBps: 625, vat: false, reverseChargeEligible: false, digitalSurchargeBps: 0 },
  'US-OR': { rateBps: 0, vat: false, reverseChargeEligible: false, digitalSurchargeBps: 0 },
  'DE': { rateBps: 1900, vat: true, reverseChargeEligible: true, digitalSurchargeBps: 0 },
  'FR': { rateBps: 2000, vat: true, reverseChargeEligible: true, digitalSurchargeBps: 150 },
  'GB': { rateBps: 2000, vat: true, reverseChargeEligible: true, digitalSurchargeBps: 0 },
  'NL': { rateBps: 2100, vat: true, reverseChargeEligible: true, digitalSurchargeBps: 0 },
  'CA-ON': { rateBps: 1300, vat: false, reverseChargeEligible: false, digitalSurchargeBps: 0 },
  'AU': { rateBps: 1000, vat: true, reverseChargeEligible: false, digitalSurchargeBps: 0 },
};

export function getTaxRule(region) {
  const rule = TAX_RULES[region];
  if (!rule) return { region, rateBps: 0, vat: false, reverseChargeEligible: false, digitalSurchargeBps: 0 };
  return { region, ...rule };
}

export function isEuVatRegion(region) {
  return getTaxRule(region).vat;
}

export function supportsReverseCharge(region) {
  return getTaxRule(region).reverseChargeEligible;
}

export function effectiveTaxRateBps(region, hasDigitalService) {
  const rule = getTaxRule(region);
  return rule.rateBps + (hasDigitalService ? rule.digitalSurchargeBps : 0);
}

export function listSupportedRegions() {
  return Object.keys(TAX_RULES);
}

export function isZeroTaxRegion(region) {
  return getTaxRule(region).rateBps === 0;
}

export function regionCurrencyDefault(region) {
  if (region === 'GB') return 'GBP';
  if (region === 'DE' || region === 'FR' || region === 'NL') return 'EUR';
  if (region === 'CA-ON') return 'CAD';
  if (region === 'AU') return 'AUD';
  return 'USD';
}

export function compareRegionRates(a, b) {
  return getTaxRule(a).rateBps - getTaxRule(b).rateBps;
}
