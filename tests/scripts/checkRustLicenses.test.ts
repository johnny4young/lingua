import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  auditRustLicenses,
  discoverRustManifests,
  findCratesWithoutNotice,
  isCargoLicenseAllowed,
} from '../../scripts/check-rust-licenses.mjs';

const repoRoot = path.resolve(__dirname, '../..');

describe('check-rust-licenses', () => {
  it('allows permissive and dual-licensed permissive Cargo expressions and blocks copyleft or unknown', () => {
    expect(isCargoLicenseAllowed('MIT')).toBe(true);
    expect(isCargoLicenseAllowed('MIT OR Apache-2.0')).toBe(true);
    expect(isCargoLicenseAllowed('Apache-2.0 WITH LLVM-exception')).toBe(true);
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

  it('requires every AND term to be approved, including around parentheses', () => {
    expect(isCargoLicenseAllowed('(MIT OR Apache-2.0) AND Unicode-3.0')).toBe(true);
    expect(isCargoLicenseAllowed('ISC AND (Apache-2.0 OR LGPL-3.0-only)')).toBe(true);
    expect(isCargoLicenseAllowed('MIT/Apache-2.0')).toBe(true);
    expect(isCargoLicenseAllowed('(MIT OR Apache-2.0) AND GPL-3.0-only')).toBe(false);
    expect(isCargoLicenseAllowed('MIT OR (Apache-2.0')).toBe(false);
  });

  it('rejects licenses nobody reviewed instead of only known copyleft ones', () => {
    expect(isCargoLicenseAllowed('CC-BY-NC-4.0')).toBe(false);
    expect(isCargoLicenseAllowed('FILE:LICENSE.txt')).toBe(false);
    expect(isCargoLicenseAllowed('Apache-2.0 WITH Unreviewed-exception')).toBe(false);
    expect(isCargoLicenseAllowed('GPL-3.0-only WITH LLVM-exception')).toBe(false);
    expect(isCargoLicenseAllowed('Apache-2.0 WITH')).toBe(false);
  });

  it('reports direct runtime crates that have no third-party notice', () => {
    const registry = 'registry+https://github.com/rust-lang/crates.io-index';
    const metadata = {
      packages: [
        {
          id: 'app',
          dependencies: [
            { name: 'listed', source: registry, kind: null },
            { name: 'missing', source: registry, kind: null },
            { name: 'test-only', source: registry, kind: 'dev' },
            { name: 'local-rs', source: null, kind: null },
          ],
        },
      ],
      resolve: { root: 'app' },
    };
    const notices = '| `listed` | MIT |';
    expect(findCratesWithoutNotice(metadata, notices)).toEqual(['missing']);
  });

  it('fails when the shipped crate or its dependencies are missing from the metadata', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'lingua-rust-lic-app-'));
    const audit = (metadata: unknown) =>
      auditRustLicenses({ root, execFileSyncImpl: () => JSON.stringify(metadata) }).errors;
    const cargo = 'license-file = "../../LICENSE"\n';
    const other = { id: 'other', name: 'other', version: '1.0.0', license: 'MIT', source: 'registry' };
    const app = { id: 'app', name: 'lingua', dependencies: [] };
    try {
      writeFileSync(path.join(root, 'THIRD_PARTY_NOTICES.md'), '');
      mkdirSync(path.join(root, 'rust', 'helper'), { recursive: true });
      writeFileSync(path.join(root, 'rust', 'helper', 'Cargo.toml'), cargo);
      const unchecked = `${path.join('rust', 'app', 'Cargo.toml')}: third-party notices were not checked`;
      expect(audit({ packages: [other] })).toEqual([unchecked]);

      mkdirSync(path.join(root, 'rust', 'app'));
      writeFileSync(path.join(root, 'rust', 'app', 'Cargo.toml'), cargo);
      expect(audit({ packages: [other], resolve: { root: 'app' } })).toEqual([unchecked]);
      expect(audit({ packages: [other, app], resolve: { root: 'app' } })).toEqual([unchecked]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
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

  it('enforces THIRD_PARTY_NOTICES.md coverage for rust/desktop/Cargo.toml as well as rust/app', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'lingua-rust-lic-desktop-'));
    const cargo = 'license-file = "../../LICENSE"\n';
    const registry = 'registry+https://github.com/rust-lang/crates.io-index';
    try {
      writeFileSync(path.join(root, 'THIRD_PARTY_NOTICES.md'), '| `listed` | MIT |\n');
      mkdirSync(path.join(root, 'rust', 'app'), { recursive: true });
      mkdirSync(path.join(root, 'rust', 'desktop'), { recursive: true });
      writeFileSync(path.join(root, 'rust', 'app', 'Cargo.toml'), cargo);
      writeFileSync(path.join(root, 'rust', 'desktop', 'Cargo.toml'), cargo);

      const result = auditRustLicenses({
        root,
        execFileSyncImpl: (_cmd, args) => {
          const manifest = String(args?.[3] ?? '');
          const depName = manifest.includes('desktop') ? 'missing-desktop-crate' : 'listed';
          return JSON.stringify({
            packages: [
              {
                id: 'root-pkg',
                name: 'root-pkg',
                version: '1.0.0',
                dependencies: [{ name: depName, source: registry, kind: null }],
              },
              { id: depName, name: depName, version: '1.0.0', license: 'MIT', source: registry },
            ],
            resolve: { root: 'root-pkg' },
          });
        },
      });
      expect(result.ok).toBe(false);
      expect(result.errors).toContain(
        `missing-desktop-crate: missing from THIRD_PARTY_NOTICES.md (${path.join('rust', 'desktop', 'Cargo.toml')})`
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('discovers all repository Rust manifests', () => {
    const manifests = discoverRustManifests(repoRoot);
    expect(manifests.length).toBeGreaterThanOrEqual(12);
    expect(manifests.some((p) => p.endsWith(path.join('rust', 'app', 'Cargo.toml')))).toBe(true);
    expect(manifests.some((p) => p.endsWith(path.join('rust', 'desktop', 'Cargo.toml')))).toBe(true);
  });
});
