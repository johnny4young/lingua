import { describe, expect, it } from 'vitest';
import { isNativeRunId, isStringRecord } from '../../src/main/runners/nativeRunRequest';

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

describe('isNativeRunId', () => {
  it('accepts non-empty strings up to 128 characters', () => {
    expect(isNativeRunId('run-1')).toBe(true);
    expect(isNativeRunId('a'.repeat(128))).toBe(true);
  });

  it('rejects non-strings, empty/whitespace-only strings, and oversized ids', () => {
    expect(isNativeRunId('')).toBe(false);
    expect(isNativeRunId('   \t\n  ')).toBe(false);
    expect(isNativeRunId('a'.repeat(129))).toBe(false);
    expect(isNativeRunId(null)).toBe(false);
    expect(isNativeRunId(undefined)).toBe(false);
    expect(isNativeRunId(123)).toBe(false);
    expect(isNativeRunId({})).toBe(false);
  });
});
