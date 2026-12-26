/**
 * Percent-encode a single form key or value component safely.
 * Lone UTF-16 surrogates are replaced with U+FFFD so `encodeURIComponent`
 * never throws `URIError` on malformed text.
 */
export function encodeFormComponentValue(value: string): string {
  return encodeURIComponent(value.replace(/\p{Surrogate}/gu, '\uFFFD'));
}
