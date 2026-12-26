import { describe, expect, it } from 'vitest';
import { regexReplaceAdapter } from '../../../src/shared/utilities/regexReplace';

describe('regexReplaceAdapter single-pass safety and caps', () => {
  it('expands $&, $$, $1, and named $<group> replacements accurately', async () => {
    const result = await regexReplaceAdapter.run('foo-12 bar-34', {
      pattern: '(?<word>[a-z]+)-(\\d+)',
      flags: 'g',
      replacement: '$$[$<word>:$2:$&]',
    });
    expect(result).toEqual({
      ok: true,
      value: '$[foo:12:foo-12] $[bar:34:bar-34]',
    });
  });

  it('handles non-global single replacement with prefix/suffix backreferences', async () => {
    const result = await regexReplaceAdapter.run('abc-def-ghi', {
      pattern: 'def',
      flags: '',
      replacement: "[$`|$']",
    });
    expect(result).toEqual({
      ok: true,
      value: 'abc-[abc-|-ghi]-ghi',
    });
  });

  it('fails closed when replacement expansion exceeds the output character cap', async () => {
    const bigReplacement = 'x'.repeat(20_000);
    const input = 'a'.repeat(600);
    const result = await regexReplaceAdapter.run(input, {
      pattern: 'a',
      flags: 'g',
      replacement: bigReplacement,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('execution-error');
      expect(result.detail).toMatch(/character cap/u);
    }
  });

  it('rejects global patterns exceeding the 10,000 match cap', async () => {
    const result = await regexReplaceAdapter.run('a'.repeat(10_005), {
      pattern: 'a',
      flags: 'g',
      replacement: 'b',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('execution-error');
      expect(result.detail).toMatch(/10,000/u);
    }
  });
});
