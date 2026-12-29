import { describe, expect, it } from 'vitest';

import { median, parsePeakRssBytes, parseRunsArg } from '../../scripts/bench-rust-desktop.mjs';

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

  it('clamps --runs values including zero and falls back to 3 when missing or non-numeric', () => {
    expect(parseRunsArg([])).toBe(3);
    expect(parseRunsArg(['--runs=0'])).toBe(1);
    expect(parseRunsArg(['--runs=-5'])).toBe(1);
    expect(parseRunsArg(['--runs=25'])).toBe(10);
    expect(parseRunsArg(['--runs=abc'])).toBe(3);
    expect(parseRunsArg(['--runs=4'])).toBe(4);
  });
});
