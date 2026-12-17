import { describe, expect, it } from 'vitest';
import {
  buildTempGoMod,
  goModVersionFromProbe,
  goProbeTimeoutMs,
  goToolchainOverride,
} from '../../src/main/runners/toolchainVersions';
import { resolveRustEdition, rustEditionFromProbe } from '../../src/shared/rustEdition';

describe('toolchainVersions', () => {
  describe('goModVersionFromProbe', () => {
    it('extracts major.minor from standard and pre-release go version output', () => {
      expect(goModVersionFromProbe('go version go1.22.0 linux/amd64')).toBe('1.22');
      expect(goModVersionFromProbe('go version go1.24.3 darwin/arm64')).toBe('1.24');
      expect(goModVersionFromProbe('go version go1.24rc1 windows/amd64')).toBe('1.24');
      expect(goModVersionFromProbe('go version devel go1.25-abc1234 darwin/arm64')).toBe('1.25');
      expect(goModVersionFromProbe('go version go2.0.1 linux/arm64')).toBe('2.0');
    });

    it('falls back to 1.21 when missing or unparseable', () => {
      expect(goModVersionFromProbe(undefined)).toBe('1.21');
      expect(goModVersionFromProbe('')).toBe('1.21');
      expect(goModVersionFromProbe('unknown toolchain')).toBe('1.21');
      expect(goModVersionFromProbe('go version go0.9.0')).toBe('1.21');
    });
  });

  describe('buildTempGoMod', () => {
    it('builds a go.mod file with the detected Go version', () => {
      expect(buildTempGoMod('lingua_temp', 'go version go1.24.1 darwin/arm64')).toBe(
        'module lingua_temp\n\ngo 1.24\n'
      );
      expect(buildTempGoMod('lingua_debug', undefined)).toBe(
        'module lingua_debug\n\ngo 1.21\n'
      );
    });
  });

  describe('Go toolchain choice', () => {
    it('stays on the installed Go unless the user names a toolchain', () => {
      for (const env of [undefined, {} as Record<string, string>, { GOTOOLCHAIN: '' }, { GOTOOLCHAIN: '  ' }]) {
        expect(goToolchainOverride(env)).toEqual({ GOTOOLCHAIN: 'local' });
      }
      expect(goToolchainOverride({ GOTOOLCHAIN: 'go1.24.5' })).toEqual({ GOTOOLCHAIN: 'go1.24.5' });
      expect(goToolchainOverride({ GOTOOLCHAIN: ' go1.24.5 ' })).toEqual({ GOTOOLCHAIN: 'go1.24.5' });
    });

    it('leaves time to download only when a version is named', () => {
      expect(goProbeTimeoutMs()).toBe(5_000);
      expect(goProbeTimeoutMs({ GOTOOLCHAIN: 'auto' })).toBe(5_000);
      expect(goProbeTimeoutMs({ GOTOOLCHAIN: 'go1.24.5+auto' })).toBe(120_000);
    });
  });

  it('a picked Rust edition wins over the detected rustc', () => {
    expect(resolveRustEdition('2021', 'rustc 1.100.0')).toBe('2021');
    expect(resolveRustEdition('2024', 'rustc 1.80.0')).toBe('2024');
    expect(resolveRustEdition('auto', 'rustc 1.100.0')).toBe('2024');
    expect(resolveRustEdition('auto', 'rustc 1.80.0')).toBe('2021');
  });

  describe('rustEditionFromProbe', () => {
    it('returns 2024 for rustc 1.85+ and 2.x', () => {
      expect(rustEditionFromProbe('rustc 1.85.0 (4d91de4e4 2025-02-17)')).toBe('2024');
      expect(rustEditionFromProbe('rustc 1.86.0-nightly (abc123 2025-03-01)')).toBe('2024');
      expect(rustEditionFromProbe('rustc 1.88.0-beta.2')).toBe('2024');
      expect(rustEditionFromProbe('rustc 2.0.0')).toBe('2024');
    });

    it('falls back to 2021 for rustc < 1.85 or non-rustc strings', () => {
      expect(rustEditionFromProbe('rustc 1.84.1 (e71f9a9a9 2025-01-27)')).toBe('2021');
      expect(rustEditionFromProbe('rustc 1.80.0')).toBe('2021');
      expect(rustEditionFromProbe('rustc 0.99.0')).toBe('2021');
      expect(rustEditionFromProbe('rustc 99999999999999999999.0')).toBe('2021');
      expect(rustEditionFromProbe('rustfmt 1.88.0-stable')).toBe('2021');
      expect(rustEditionFromProbe(undefined)).toBe('2021');
      expect(rustEditionFromProbe('')).toBe('2021');
    });
  });
});
