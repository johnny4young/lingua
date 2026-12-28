import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  auditRustLicenses,
  discoverRustManifests,
  isCargoLicenseAllowed,
} from '../../scripts/check-rust-licenses.mjs';

const repoRoot = path.resolve(__dirname, '../..');

describe('check-rust-licenses', () => {
  it('allows permissive and dual-licensed permissive Cargo expressions and blocks copyleft or unknown', () => {
    expect(isCargoLicenseAllowed('MIT')).toBe(true);
    expect(isCargoLicenseAllowed('MIT OR Apache-2.0')).toBe(true);
    expect(isCargoLicenseAllowed('Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT')).toBe(true);
    expect(isCargoLicenseAllowed('Unlicense OR MIT')).toBe(true);
    expect(isCargoLicenseAllowed('GPL-3.0 OR MIT')).toBe(true);
    expect(isCargoLicenseAllowed('GPL-3.0-only')).toBe(false);
    expect(isCargoLicenseAllowed('AGPL-3.0')).toBe(false);
    expect(isCargoLicenseAllowed('LGPL-2.1-only')).toBe(false);
    expect(isCargoLicenseAllowed('SSPL-1.0')).toBe(false);
    expect(isCargoLicenseAllowed('BUSL-1.1')).toBe(false);
    expect(isCargoLicenseAllowed('UNKNOWN')).toBe(false);
    expect(isCargoLicenseAllowed('')).toBe(false);
  });

  it('fails closed when no Rust manifests exist under root', () => {
    const emptyRoot = mkdtempSync(path.join(os.tmpdir(), 'lingua-rust-lic-empty-'));
    try {
      const result = auditRustLicenses({ root: emptyRoot });
      expect(result.ok).toBe(false);
      expect(result.manifests).toBe(0);
      expect(result.errors[0]).toContain('No Rust Cargo.toml manifests found');
    } finally {
      rmSync(emptyRoot, { recursive: true, force: true });
    }
  });

  it('discovers all repository Rust manifests', () => {
    const manifests = discoverRustManifests(repoRoot);
    expect(manifests.length).toBeGreaterThanOrEqual(12);
    expect(manifests.some(p => p.endsWith(path.join('rust', 'app', 'Cargo.toml')))).toBe(true);
  });
});
