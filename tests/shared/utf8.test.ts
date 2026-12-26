import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

import {
  decodeUtf8Bytes,
  truncateUtf8,
  truncateUtf8WithMarker,
  utf8ByteLength,
} from '../../src/shared/utf8';

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe('utf8ByteLength', () => {
  it('counts bytes, not code units', () => {
    expect(utf8ByteLength('abc')).toBe(3);
    expect(utf8ByteLength('é')).toBe(2);
    expect(utf8ByteLength('日本')).toBe(6);
    expect(utf8ByteLength('😀')).toBe(4);
  });
});

describe('truncateUtf8', () => {
  it('returns the input unchanged when it fits', () => {
    expect(truncateUtf8('hello', 5)).toBe('hello');
    expect(truncateUtf8('日本', 6)).toBe('日本');
  });

  it('returns an empty string for a non-positive budget', () => {
    expect(truncateUtf8('hello', 0)).toBe('');
    expect(truncateUtf8('hello', -1)).toBe('');
  });

  it('cuts ASCII exactly at the byte budget', () => {
    expect(truncateUtf8('abcdef', 4)).toBe('abcd');
  });

  it('preserves a leading BOM as payload data when truncating', () => {
    expect(truncateUtf8('\uFEFFabcd', 5)).toBe('\uFEFFab');
    expect(truncateUtf8('\uFEFFabcd', 3)).toBe('\uFEFF');
    expect(truncateUtf8('\uFEFFabcd', 2)).toBe('');
  });

  it('never splits a multibyte character', () => {
    // 日 = 3 bytes; a 4-byte budget keeps one character, not one byte of the next
    expect(truncateUtf8('日本語', 4)).toBe('日');
    expect(truncateUtf8('日本語', 5)).toBe('日');
    expect(truncateUtf8('日本語', 6)).toBe('日本');
    // é = 2 bytes after a 1-byte a
    expect(truncateUtf8('aé', 2)).toBe('a');
  });

  it('never emits a lone surrogate for astral characters', () => {
    const emoji = '😀'.repeat(50);
    for (const budget of [1, 2, 3, 4, 5, 7, 9, 13, 199]) {
      const cut = truncateUtf8(emoji, budget);
      expect(hasLoneSurrogate(cut)).toBe(false);
      expect(utf8ByteLength(cut)).toBeLessThanOrEqual(budget);
      expect(cut.length % 2).toBe(0);
    }
  });

  it('keeps the longest prefix that fits for mixed content', () => {
    const value = 'ab日😀c';
    // a(1) b(1) 日(3) 😀(4) c(1) = 10 bytes
    expect(truncateUtf8(value, 9)).toBe('ab日😀');
    expect(truncateUtf8(value, 8)).toBe('ab日');
    expect(truncateUtf8(value, 4)).toBe('ab');
  });

  it('rounds a fractional budget down instead of overrunning it', () => {
    expect(truncateUtf8('é', 1.5)).toBe('');
    expect(truncateUtf8('aé', 2.9)).toBe('a');
  });
});

describe('truncateUtf8WithMarker', () => {
  it('returns fitting text unchanged, including at the exact byte limit', () => {
    expect(truncateUtf8WithMarker('日本', 6, '[cut]')).toBe('日本');
  });

  it('reserves the marker inside the budget and keeps whole code points', () => {
    const cut = truncateUtf8WithMarker('😀'.repeat(10), 12, '[cut]');
    expect(cut).toBe('😀[cut]');
    expect(utf8ByteLength(cut)).toBeLessThanOrEqual(12);
    expect(hasLoneSurrogate(cut)).toBe(false);
  });

  it('bounds an oversized marker and never exceeds the budget', () => {
    expect(truncateUtf8WithMarker('abcdefgh', 5, '😀漢')).toBe('a😀');
    expect(truncateUtf8WithMarker('abcdefgh', 3, '[cut]')).toBe('[cu');
    expect(truncateUtf8WithMarker('abc', 0, '[cut]')).toBe('');
    expect(truncateUtf8WithMarker('abc', -1, '[cut]')).toBe('');
  });
});

describe('decodeUtf8Bytes', () => {
  it('decodes valid ASCII and UTF-8 with lossyCount 0', () => {
    const bytes = new TextEncoder().encode('café 日本 😀\n');
    expect(decodeUtf8Bytes(bytes)).toEqual({ text: 'café 日本 😀\n', lossyCount: 0 });
  });

  it('preserves a leading UTF-8 BOM without reporting loss', () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]);
    expect(decodeUtf8Bytes(bytes)).toEqual({ text: '\uFEFFhi', lossyCount: 0 });
  });

  it('treats genuine encoded U+FFFD as valid UTF-8', () => {
    const bytes = new Uint8Array([0x61, 0xef, 0xbf, 0xbd, 0x62]);
    expect(decodeUtf8Bytes(bytes)).toEqual({ text: 'a\uFFFDb', lossyCount: 0 });
  });

  it('counts invalid standalone Latin-1 bytes accurately', () => {
    const cafe = new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a]);
    expect(decodeUtf8Bytes(cafe)).toEqual({ text: 'caf\uFFFD\n', lossyCount: 1 });

    const multi = new Uint8Array([0xe9, 0x20, 0xf1, 0x20, 0xfc]);
    expect(decodeUtf8Bytes(multi)).toEqual({
      text: '\uFFFD \uFFFD \uFFFD',
      lossyCount: 3,
    });
  });

  it('does not count genuine U+FFFD triples when mixed with invalid bytes', () => {
    const mixed = new Uint8Array([0xef, 0xbf, 0xbd, 0x20, 0xe9]);
    expect(decodeUtf8Bytes(mixed)).toEqual({ text: '\uFFFD \uFFFD', lossyCount: 1 });

    const prefixed = new Uint8Array([0xc2, 0xef, 0xbf, 0xbd]);
    expect(decodeUtf8Bytes(prefixed)).toEqual({ text: '\uFFFD\uFFFD', lossyCount: 1 });
  });

  it('counts truncated multibyte, overlong, and surrogate byte sequences', () => {
    expect(decodeUtf8Bytes(new Uint8Array([0xe2, 0x82]))).toEqual({
      text: '\uFFFD',
      lossyCount: 1,
    });
    expect(decodeUtf8Bytes(new Uint8Array([0xc0, 0xaf]))).toEqual({
      text: '\uFFFD\uFFFD',
      lossyCount: 2,
    });
    expect(decodeUtf8Bytes(new Uint8Array([0xed, 0xa0, 0x80]))).toEqual({
      text: '\uFFFD\uFFFD\uFFFD',
      lossyCount: 3,
    });
  });

  it('handles cross-realm ArrayBuffer and sub-array views safely', () => {
    const crossRealmBuffer = vm.runInNewContext(
      'new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a]).buffer'
    ) as ArrayBuffer;
    expect(crossRealmBuffer instanceof ArrayBuffer).toBe(false);
    expect(decodeUtf8Bytes(crossRealmBuffer)).toEqual({ text: 'caf\uFFFD\n', lossyCount: 1 });

    const padded = new Uint8Array([0xff, 0x63, 0x61, 0x66, 0xe9, 0xff]);
    const subview = new DataView(padded.buffer, 1, 4);
    expect(decodeUtf8Bytes(subview)).toEqual({ text: 'caf\uFFFD', lossyCount: 1 });
  });
});
