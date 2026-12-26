import { describe, expect, it, vi } from 'vitest';
import {
  compareLosslessNumbers,
  formatJsonLossless,
  isJsonContainer,
  isJsonNumber,
  isJsonPlainObject,
  isRawJsonNumber,
  jsonNumberText,
  jsonNumericValue,
  minifyJsonLossless,
  normalizeLosslessNumber,
  parseAndFormatJsonLossless,
  parseJsonLossless,
} from '../../src/shared/losslessJson';

describe('parseJsonLossless and numeric guards', () => {
  it('preserves integers beyond Number.MAX_SAFE_INTEGER and negative large integers', () => {
    const parsed = parseJsonLossless(
      '{"id":1234567890123456789,"next":1234567890123456790,"neg":-9007199254740993,"pos":9007199254740993,"safe":42}'
    ) as Record<string, unknown>;

    expect(isRawJsonNumber(parsed.id)).toBe(true);
    expect(isJsonNumber(parsed.id)).toBe(true);
    expect(isJsonContainer(parsed.id)).toBe(false);
    expect(isJsonPlainObject(parsed.id)).toBe(false);
    expect(jsonNumberText(parsed.id)).toBe('1234567890123456789');
    expect(jsonNumberText(parsed.next)).toBe('1234567890123456790');
    expect(jsonNumberText(parsed.neg)).toBe('-9007199254740993');
    expect(jsonNumberText(parsed.pos)).toBe('9007199254740993');

    expect(isRawJsonNumber(parsed.safe)).toBe(false);
    expect(isJsonNumber(parsed.safe)).toBe(true);
    expect(jsonNumberText(parsed.safe)).toBe('42');
    expect(jsonNumericValue(parsed.safe)).toBe(42);
    expect(jsonNumericValue(parsed.id)).toBe(Number('1234567890123456789'));
    expect(JSON.stringify(parsed)).toBe(
      '{"id":1234567890123456789,"next":1234567890123456790,"neg":-9007199254740993,"pos":9007199254740993,"safe":42}'
    );
  });

  it('canonicalizes lossless non-canonical numbers while preserving precision-losing literals', () => {
    const parsed = parseJsonLossless(
      '{"a":10.50,"b":1.0,"c":1e3,"d":-0,"e":1e25,"f":1.00000000000000001,"g":1e400,"h":1e-400,"i":-0.0e5}'
    ) as Record<string, unknown>;

    expect(jsonNumberText(parsed.a)).toBe('10.5');
    expect(jsonNumberText(parsed.b)).toBe('1');
    expect(jsonNumberText(parsed.c)).toBe('1000');
    expect(jsonNumberText(parsed.d)).toBe('0');
    expect(jsonNumberText(parsed.e)).toBe('1e+25');
    expect(jsonNumberText(parsed.i)).toBe('0');

    expect(jsonNumberText(parsed.f)).toBe('1.00000000000000001');
    expect(jsonNumberText(parsed.g)).toBe('1e400');
    expect(jsonNumberText(parsed.h)).toBe('1e-400');

    expect(normalizeLosslessNumber(parsed.a)).toBe(10.5);
    expect(normalizeLosslessNumber(parsed.b)).toBe(1);
    expect(normalizeLosslessNumber(parsed.c)).toBe(1000);
    expect(normalizeLosslessNumber(parsed.d)).toBe(0);
    expect(normalizeLosslessNumber(parsed.e)).toBe(1e25);
    expect(isRawJsonNumber(normalizeLosslessNumber(parsed.f))).toBe(true);
    expect(isRawJsonNumber(normalizeLosslessNumber(parsed.g))).toBe(true);
    expect(isRawJsonNumber(normalizeLosslessNumber(parsed.h))).toBe(true);
  });

  it('classifies containers, plain objects, and non-numbers accurately', () => {
    const raw = parseJsonLossless('1234567890123456789');
    expect(isRawJsonNumber(raw)).toBe(true);
    expect(isJsonContainer(raw)).toBe(false);
    expect(isJsonPlainObject(raw)).toBe(false);

    expect(isJsonContainer({})).toBe(true);
    expect(isJsonContainer([])).toBe(true);
    expect(isJsonPlainObject({})).toBe(true);
    expect(isJsonPlainObject([])).toBe(false);
    expect(isJsonContainer(null)).toBe(false);
    expect(isJsonPlainObject(null)).toBe(false);
    expect(jsonNumberText('42')).toBeNull();
    expect(jsonNumberText(null)).toBeNull();
    expect(jsonNumberText({})).toBeNull();
    expect(jsonNumericValue('42')).toBeNull();
    expect(jsonNumericValue(null)).toBeNull();
  });

  it('falls back to JSON.parse when JSON.rawJSON is unavailable', () => {
    const jsonAny = JSON as unknown as { rawJSON?: unknown };
    const spy = vi.spyOn(jsonAny, 'rawJSON', 'get').mockReturnValue(undefined);
    try {
      const parsed = parseJsonLossless('{"id":1234567890123456789}') as { id: number };
      expect(typeof parsed.id).toBe('number');
      expect(formatJsonLossless('{"id":1234567890123456789,"a":1.0,"b":1e400,"a":2}', 2)).toBe(
        '{\n  "id": 1234567890123456789,\n  "a": 1.0,\n  "b": 1e400,\n  "a": 2\n}'
      );
      expect(
        minifyJsonLossless('{ "id": 1234567890123456789, "a": 1.0, "b": 1e400, "a": 2 }')
      ).toBe('{"id":1234567890123456789,"a":1.0,"b":1e400,"a":2}');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('formatJsonLossless and minifyJsonLossless', () => {
  it('preserves large integers, trailing zeros, overflow exponents, duplicate keys, and escapes', () => {
    const input =
      '{"id":1234567890123456789,"a":1.0,"b":1e400,"c":1e-400,"d":-0,"a":2,"s":"a : { } [ ] , \\" \\\\ \\n \\u0041 \\u00e9"}';
    expect(formatJsonLossless(input, 2)).toBe(
      [
        '{',
        '  "id": 1234567890123456789,',
        '  "a": 1.0,',
        '  "b": 1e400,',
        '  "c": 1e-400,',
        '  "d": -0,',
        '  "a": 2,',
        '  "s": "a : { } [ ] , \\" \\\\ \\n \\u0041 \\u00e9"',
        '}',
      ].join('\n')
    );
    expect(formatJsonLossless(input, 4)).toContain('    "id": 1234567890123456789,');
    expect(minifyJsonLossless(formatJsonLossless(input, 2))).toBe(input);
  });

  it('keeps empty containers compact and handles top-level scalars', () => {
    expect(formatJsonLossless('{  }', 2)).toBe('{}');
    expect(formatJsonLossless('[ \n\t ]', 2)).toBe('[]');
    expect(formatJsonLossless('{"a": { }, "b": [ \n ]}', 2)).toBe('{\n  "a": {},\n  "b": []\n}');
    expect(formatJsonLossless('  1234567890123456789  ', 2)).toBe('1234567890123456789');
    expect(formatJsonLossless(' 1e400 ', 2)).toBe('1e400');
    expect(formatJsonLossless(' "hi" ', 2)).toBe('"hi"');
    expect(formatJsonLossless(' null ', 2)).toBe('null');
    expect(formatJsonLossless(' true ', 2)).toBe('true');
    expect(minifyJsonLossless('  1234567890123456789  ')).toBe('1234567890123456789');
  });

  it('clamps non-integer, negative, NaN, and Infinity spaces cleanly', () => {
    const input = '{"a":1}';
    expect(formatJsonLossless(input, 0)).toBe('{"a":1}');
    expect(formatJsonLossless(input, -2)).toBe('{"a":1}');
    expect(formatJsonLossless(input, Number.NaN)).toBe('{"a":1}');
    expect(formatJsonLossless(input, Number.POSITIVE_INFINITY)).toBe('{"a":1}');
    expect(formatJsonLossless(input, 2.9)).toBe('{\n  "a": 1\n}');
    expect(formatJsonLossless(input, 20)).toBe('{\n          "a": 1\n}');
  });

  it('formats 500-level nesting and large shallow JSON but caps pathological deep indentation', () => {
    const deep500 = '['.repeat(500) + '1' + ']'.repeat(500);
    expect(formatJsonLossless(deep500, 2)).toContain('\n' + ' '.repeat(1000) + '1\n');

    const shallow = `[${Array.from({ length: 5000 }, (_, i) => `{"id":${i}}`).join(',')}]`;
    expect(formatJsonLossless(shallow, 2).startsWith('[\n  {\n    "id": 0\n  },')).toBe(true);

    const hostile = '['.repeat(15_000) + '1' + ']'.repeat(15_000);
    expect(() => formatJsonLossless(hostile, 2)).toThrow(RangeError);
    expect(minifyJsonLossless(hostile)).toBe(hostile);

    const analysis = parseAndFormatJsonLossless(hostile, 2);
    expect(analysis.formatted).toBeNull();
    expect(analysis.minified).toBe(hostile);
    expect(Array.isArray(analysis.parsed)).toBe(true);
  });

  it('rejects invalid JSON with SyntaxError', () => {
    for (const invalid of ['{"a":1,}', "{'a':1}", '"unclosed', '01', 'NaN', '']) {
      expect(() => formatJsonLossless(invalid, 2), invalid).toThrow(SyntaxError);
      expect(() => minifyJsonLossless(invalid), invalid).toThrow(SyntaxError);
    }
  });
});

describe('compareLosslessNumbers', () => {
  it('compares arbitrary decimals, signs, and huge/tiny exponents accurately in O(len)', () => {
    expect(compareLosslessNumbers('1234567890123456789', '1234567890123456789.5')).toBe(-1);
    expect(compareLosslessNumbers('9007199254740993', '9007199254740992.5')).toBe(1);
    expect(compareLosslessNumbers('1.00000000000000001', '1')).toBe(1);
    expect(compareLosslessNumbers('1e-400', '0')).toBe(1);
    expect(compareLosslessNumbers('-1e-400', '0')).toBe(-1);
    expect(compareLosslessNumbers('1e309', '1e310')).toBe(-1);
    expect(compareLosslessNumbers('-1e310', '-1e309')).toBe(-1);
    expect(compareLosslessNumbers('1234567890123456789', '+1234567890123456790')).toBe(-1);
    expect(compareLosslessNumbers('-1234567890123456789.5', '-1234567890123456789')).toBe(-1);
    expect(compareLosslessNumbers('-0', '0')).toBe(0);
    expect(compareLosslessNumbers('-0.0e999999999999', '+0')).toBe(0);
    expect(compareLosslessNumbers('1e999999999999', '1e999999999998')).toBe(1);
    expect(compareLosslessNumbers('1e-999999999999', '0')).toBe(1);
    expect(compareLosslessNumbers('9007199254740993.0', '9007199254740993')).toBe(0);
    expect(compareLosslessNumbers('1e400', '1E+400')).toBe(0);
    expect(compareLosslessNumbers('0.100000000000000005550', '0.10000000000000000555')).toBe(0);
    expect(compareLosslessNumbers(' .5 ', '0.5')).toBe(0);
    expect(compareLosslessNumbers('5.', '5')).toBe(0);
  });

  it('returns null for non-numeric inputs', () => {
    for (const invalid of [
      '',
      '   ',
      'abc',
      'NaN',
      'Infinity',
      '-Infinity',
      '1e',
      '1e+',
      '.',
      '0x10',
      '1_000',
    ]) {
      expect(compareLosslessNumbers(invalid, '1'), invalid).toBeNull();
      expect(compareLosslessNumbers('1', invalid), invalid).toBeNull();
    }
  });
});
