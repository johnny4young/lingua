import { describe, expect, it } from 'vitest';

import { median, parsePeakRssBytes } from '../../scripts/bench-rust-desktop.mjs';

describe('bench-rust-desktop helpers', () => {
  it('parses macOS and Linux peak RSS metrics from /usr/bin/time stderr', () => {
    expect(
      parsePeakRssBytes('       48234496  maximum resident set size\n', 'darwin')
    ).toBe(48_234_496);
    expect(
      parsePeakRssBytes('\tMaximum resident set size (kbytes): 47104\n', 'linux')
    ).toBe(47_104 * 1024);
    expect(parsePeakRssBytes('unrelated stderr', 'darwin')).toBeNull();
  });

  it('computes medians for odd, even, and empty samples', () => {
    expect(median([500, 300, 400])).toBe(400);
    expect(median([100, 400, 200, 300])).toBe(250);
    expect(median([])).toBeNull();
  });
});
