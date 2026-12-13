/** @vitest-environment node */
import { describe, expect, it, vi } from 'vitest';
import { createPinnedLookup } from '../../src/main/pinnedLookup';

const V4 = { address: '93.184.216.34', family: 4 };
const V6 = { address: '2606:2800:220:1::1', family: 6 };

function resolve(addresses: Parameters<typeof createPinnedLookup>[0], options: unknown) {
  const callback = vi.fn();
  (createPinnedLookup(addresses) as unknown as (h: string, o: unknown, c: typeof callback) => void)(
    'attacker-controlled.example',
    options,
    callback
  );
  return callback.mock.calls[0];
}

describe('createPinnedLookup', () => {
  it('answers with a pinned address whatever hostname is asked', () => {
    expect(resolve([V4, V6], {})).toEqual([null, V4.address, 4]);
  });

  it('honours the requested family, as a number or as an option', () => {
    expect(resolve([V4, V6], 6)).toEqual([null, V6.address, 6]);
    expect(resolve([V4, V6], { family: 6 })).toEqual([null, V6.address, 6]);
  });

  it('stays on the pinned set when the requested family has no address', () => {
    expect(resolve([V4], { family: 6 })).toEqual([null, V4.address, 4]);
    expect(resolve([V4], { family: 6, all: true })).toEqual([null, [V4]]);
  });

  it('returns every eligible address for all: true', () => {
    expect(resolve([V4, V6], { all: true })).toEqual([null, [V4, V6]]);
    expect(resolve([V4, V6], { all: true, family: 4 })).toEqual([null, [V4]]);
  });

  it('fails instead of falling back to real DNS when nothing is pinned', () => {
    const [error] = resolve([], {}) ?? [];
    expect(error).toBeInstanceOf(Error);
  });
});
