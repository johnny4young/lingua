const PRO_REGULAR_PRICE_USD = 59;
const PRO_OFFER_PRICE_USD = 39;

/** Last instant of the Early Adopter offer; matches the end of the Polar discount. */
const PRO_OFFER_ENDS_AT = '2027-03-15T23:59:59Z';

function formatEndDate(locale: 'en-US' | 'es'): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone: 'UTC' }).format(
    new Date(PRO_OFFER_ENDS_AT)
  );
}

/** Resolves the Pro price for a given moment; the site builds with `new Date()`. */
export function proOffer(now: Date = new Date()) {
  const active = now.getTime() <= Date.parse(PRO_OFFER_ENDS_AT);
  const priceUsd = active ? PRO_OFFER_PRICE_USD : PRO_REGULAR_PRICE_USD;
  return {
    active,
    priceUsd,
    price: `$${priceUsd}`,
    regularPrice: `$${PRO_REGULAR_PRICE_USD}`,
    validUntil: PRO_OFFER_ENDS_AT.slice(0, 10),
    endsOn: { en: formatEndDate('en-US'), es: formatEndDate('es') },
  };
}

export type ProOffer = ReturnType<typeof proOffer>;

export function proOfferJsonLd(offer: ProOffer) {
  return {
    '@type': 'Offer',
    name: 'Pro',
    price: String(offer.priceUsd),
    priceCurrency: 'USD',
    ...(offer.active ? { priceValidUntil: offer.validUntil } : {}),
  };
}
