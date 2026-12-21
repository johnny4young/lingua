import { compressToEncodedURIComponent } from 'lz-string';
import { describe, expect, it } from 'vitest';
import { decompressUriComponentBounded } from '../../src/shared/importers/boundedLzString';

describe('decompressUriComponentBounded', () => {
  it('round-trips ASCII, Unicode, emoji (UTF-16 surrogate pairs), and empty strings', () => {
    const samples = [
      '',
      'a',
      'const sum = (a: number, b: number) => a + b;',
      'Hola Bogotá — café 日本語 🚀✨',
      'a'.repeat(512),
    ];

    for (const sample of samples) {
      const encoded = compressToEncodedURIComponent(sample);
      const decoded = decompressUriComponentBounded(encoded, Math.max(1, sample.length));
      expect(decoded).toEqual({ status: 'ok', value: sample });
    }
  });

  it('handles LZW KwKwK self-referential dictionary entries accurately', () => {
    // Classic LZW KwKwK triggers when a pattern repeats immediately (e.g. abababa, aaaaaa).
    const samples = ['abababababab', 'aaaaaa', 'xyzxyzxyzxyzxyz'];
    for (const sample of samples) {
      const encoded = compressToEncodedURIComponent(sample);
      expect(decompressUriComponentBounded(encoded, sample.length)).toEqual({
        status: 'ok',
        value: sample,
      });
    }
  });

  it('normalizes spaces back to + signs in URI-encoded payloads', () => {
    const sample = `${'^'.repeat(20)}_`;
    const encoded = compressToEncodedURIComponent(sample);
    expect(encoded).toContain('+');
    const withSpaces = encoded.replace(/\+/gu, ' ');
    expect(withSpaces).toContain(' ');
    expect(decompressUriComponentBounded(withSpaces, sample.length)).toEqual({
      status: 'ok',
      value: sample,
    });
  });

  it('enforces maxOutputCodeUnits in UTF-16 code units to block zip-bomb payloads', () => {
    const bomb = 'A'.repeat(20_000);
    const encoded = compressToEncodedURIComponent(bomb);
    // Compressed payload is tiny, yet decoding past the cap aborts early.
    expect(encoded.length).toBeLessThan(500);
    expect(decompressUriComponentBounded(encoded, 1_000)).toEqual({ status: 'too-large' });

    // Each astral emoji occupies 2 UTF-16 code units; cap 3 rejects 2 emojis (4 code units).
    const twoEmojis = '🚀🎉';
    const encodedEmojis = compressToEncodedURIComponent(twoEmojis);
    expect(twoEmojis.length).toBe(4);
    expect(decompressUriComponentBounded(encodedEmojis, 3)).toEqual({ status: 'too-large' });
    expect(decompressUriComponentBounded(encodedEmojis, 4)).toEqual({
      status: 'ok',
      value: twoEmojis,
    });
  });

  it('returns invalid for empty, non-positive or non-finite cap, unknown alphabet chars, and truncated streams', () => {
    const valid = compressToEncodedURIComponent('hello world');
    expect(decompressUriComponentBounded('', 100)).toEqual({ status: 'invalid' });
    expect(decompressUriComponentBounded(valid, 0)).toEqual({ status: 'invalid' });
    expect(decompressUriComponentBounded(valid, -5)).toEqual({ status: 'invalid' });
    expect(decompressUriComponentBounded(valid, Number.NaN)).toEqual({ status: 'invalid' });
    expect(decompressUriComponentBounded(valid, Number.POSITIVE_INFINITY)).toEqual({
      status: 'invalid',
    });
    expect(decompressUriComponentBounded(valid, Number.NEGATIVE_INFINITY)).toEqual({
      status: 'invalid',
    });
    expect(decompressUriComponentBounded('!@#invalid', 100)).toEqual({ status: 'invalid' });
    expect(decompressUriComponentBounded(valid.slice(0, Math.max(1, valid.length - 2)), 100)).toEqual(
      { status: 'invalid' }
    );
  });
});
