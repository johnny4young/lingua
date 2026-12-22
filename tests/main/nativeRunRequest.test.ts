import { describe, expect, it } from 'vitest';
import {
  DEFAULT_COMPILE_TRUNCATION_MARKER,
  clampNativeTimeout,
  isNativeRunId,
  isRecord,
  isStringRecord,
  nativeTruncationMarkers,
  normalizeBoundedEnvMap,
  normalizeNativeMessages,
  normalizeRunId,
  normalizeStringMap,
} from '../../src/main/runners/nativeRunRequest';

describe('isRecord', () => {
  it('accepts plain and null-prototype objects and rejects null, primitives, and arrays', () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord({ a: 1 })).toBe(true);
    expect(isRecord(Object.create(null))).toBe(true);
    expect(isRecord(null)).toBe(false);
    expect(isRecord(undefined)).toBe(false);
    expect(isRecord('text')).toBe(false);
    expect(isRecord(123)).toBe(false);
    expect(isRecord([])).toBe(false);
  });
});

describe('isStringRecord', () => {
  it('accepts plain string-valued records including empty objects', () => {
    expect(isStringRecord({})).toBe(true);
    expect(isStringRecord({ PATH: '/usr/bin', NODE_ENV: 'test' })).toBe(true);
    expect(isStringRecord(Object.assign(Object.create(null), { FOO: 'bar' }))).toBe(true);
  });

  it('rejects null, primitives, arrays, and objects with non-string values', () => {
    expect(isStringRecord(null)).toBe(false);
    expect(isStringRecord(undefined)).toBe(false);
    expect(isStringRecord('string')).toBe(false);
    expect(isStringRecord(42)).toBe(false);
    expect(isStringRecord(['a', 'b'])).toBe(false);
    expect(isStringRecord({ a: 'ok', b: 123 })).toBe(false);
    expect(isStringRecord({ a: undefined })).toBe(false);
    expect(isStringRecord({ a: null })).toBe(false);
    expect(isStringRecord({ nested: { a: 'b' } })).toBe(false);
  });
});

describe('isNativeRunId vs normalizeRunId', () => {
  it('isNativeRunId checks raw length without trimming', () => {
    expect(isNativeRunId('run-1')).toBe(true);
    expect(isNativeRunId('a'.repeat(128))).toBe(true);
    expect(isNativeRunId(` ${'a'.repeat(128)} `)).toBe(false);
    expect(isNativeRunId('')).toBe(false);
    expect(isNativeRunId('   \t\n  ')).toBe(false);
    expect(isNativeRunId('a'.repeat(129))).toBe(false);
    expect(isNativeRunId(null)).toBe(false);
    expect(isNativeRunId(undefined)).toBe(false);
    expect(isNativeRunId(123)).toBe(false);
    expect(isNativeRunId({})).toBe(false);
  });

  it('normalizeRunId trims before enforcing 1..128 bounds', () => {
    expect(normalizeRunId('  run-1 \n')).toBe('run-1');
    expect(normalizeRunId(`  ${'a'.repeat(128)}  `)).toBe('a'.repeat(128));
    expect(normalizeRunId('')).toBeUndefined();
    expect(normalizeRunId('   \t ')).toBeUndefined();
    expect(normalizeRunId('a'.repeat(129))).toBeUndefined();
    expect(normalizeRunId(null)).toBeUndefined();
    expect(normalizeRunId(42)).toBeUndefined();
  });
});

describe('normalizeStringMap', () => {
  it('returns undefined for non-records and keeps only string values including empty records', () => {
    expect(normalizeStringMap(null)).toBeUndefined();
    expect(normalizeStringMap(['a'])).toBeUndefined();
    expect(normalizeStringMap('str')).toBeUndefined();
    expect(normalizeStringMap({})).toEqual({});
    expect(normalizeStringMap({ A: '1', B: 2, C: null, D: 'ok' })).toEqual({ A: '1', D: 'ok' });
  });
});

describe('normalizeBoundedEnvMap', () => {
  it('returns undefined for non-records or when no valid entries survive', () => {
    expect(normalizeBoundedEnvMap(null)).toBeUndefined();
    expect(normalizeBoundedEnvMap([])).toBeUndefined();
    expect(normalizeBoundedEnvMap({})).toBeUndefined();
    expect(normalizeBoundedEnvMap({ '1BAD': 'x', 'HAS-DASH': 'y', OK: 123 })).toBeUndefined();
  });

  it('creates a null-prototype map, enforces key regex and 128-char key cap, slices values at 32768, and caps at 100 entries', () => {
    const input: Record<string, unknown> = {
      ['__proto__']: 'ignored-or-safe',
      VALID_1: 'v'.repeat(40_000),
      ['A'.repeat(128)]: 'max-key',
      ['B'.repeat(129)]: 'too-long-key',
      'bad.key': 'skip',
      NON_STR: 99,
    };
    const normalized = normalizeBoundedEnvMap(input);
    expect(normalized).toBeDefined();
    expect(Object.getPrototypeOf(normalized)).toBeNull();
    expect(normalized?.VALID_1).toHaveLength(32_768);
    expect(normalized?.['A'.repeat(128)]).toBe('max-key');
    expect(normalized?.['B'.repeat(129)]).toBeUndefined();
    expect(normalized?.['bad.key']).toBeUndefined();
    expect(normalized?.NON_STR).toBeUndefined();

    const many: Record<string, string> = {};
    for (let i = 0; i < 120; i += 1) many[`VAR_${i}`] = String(i);
    const capped = normalizeBoundedEnvMap(many);
    expect(capped).toBeDefined();
    expect(Object.keys(capped ?? {})).toHaveLength(100);
  });
});

describe('normalizeNativeMessages', () => {
  it('keeps only stdoutTruncated and stderrTruncated, omits compileOutputTruncated, and preserves empty records', () => {
    expect(normalizeNativeMessages(null)).toBeUndefined();
    expect(normalizeNativeMessages(['x'])).toBeUndefined();
    expect(normalizeNativeMessages({})).toEqual({});
    expect(
      normalizeNativeMessages({
        stdoutTruncated: 'out cut',
        stderrTruncated: 'err cut',
        compileOutputTruncated: 'compile cut',
      })
    ).toEqual({ stdoutTruncated: 'out cut', stderrTruncated: 'err cut' });
    expect(normalizeNativeMessages({ stdoutTruncated: 123, stderrTruncated: 'err cut' })).toEqual({
      stderrTruncated: 'err cut',
    });
  });
});

describe('clampNativeTimeout', () => {
  it('falls back to default on missing or non-finite values, clamps bounds, and floors fractions', () => {
    expect(clampNativeTimeout(undefined, 30_000)).toBe(30_000);
    expect(clampNativeTimeout(Number.NaN, 30_000)).toBe(30_000);
    expect(clampNativeTimeout(Number.POSITIVE_INFINITY, 30_000)).toBe(30_000);
    expect(clampNativeTimeout(Number.NEGATIVE_INFINITY, 30_000)).toBe(30_000);
    expect(clampNativeTimeout(-500, 30_000)).toBe(100);
    expect(clampNativeTimeout(50, 30_000)).toBe(100);
    expect(clampNativeTimeout(0, 30_000)).toBe(100);
    expect(clampNativeTimeout(999_999, 30_000)).toBe(5 * 60 * 1000);
    expect(clampNativeTimeout(1234.9, 30_000)).toBe(1234);
    expect(clampNativeTimeout(100.6, 30_000, 1000, 100.5)).toBe(100.5);
    expect(clampNativeTimeout(250, 30_000, 1000, 500)).toBe(500);
    expect(clampNativeTimeout(2000, 30_000, 1000, 500)).toBe(1000);
  });
});

describe('nativeTruncationMarkers', () => {
  it('returns default markers when omitted or empty, supports partial overrides, and prepends newlines to custom strings', () => {
    expect(nativeTruncationMarkers()).toEqual({
      compile: DEFAULT_COMPILE_TRUNCATION_MARKER,
      stdout: '\n[stdout truncated]',
      stderr: '\n[stderr truncated]',
    });
    expect(
      nativeTruncationMarkers({
        compileOutputTruncated: '',
        stdoutTruncated: '',
        stderrTruncated: '',
      })
    ).toEqual({
      compile: DEFAULT_COMPILE_TRUNCATION_MARKER,
      stdout: '\n[stdout truncated]',
      stderr: '\n[stderr truncated]',
    });
    expect(nativeTruncationMarkers({ stdoutTruncated: '[out]' })).toEqual({
      compile: DEFAULT_COMPILE_TRUNCATION_MARKER,
      stdout: '\n[out]',
      stderr: '\n[stderr truncated]',
    });
    expect(
      nativeTruncationMarkers({
        compileOutputTruncated: '[comp cut]',
        stdoutTruncated: '[out cut]',
        stderrTruncated: '[err cut]',
      })
    ).toEqual({
      compile: '\n[comp cut]',
      stdout: '\n[out cut]',
      stderr: '\n[err cut]',
    });
  });
});
