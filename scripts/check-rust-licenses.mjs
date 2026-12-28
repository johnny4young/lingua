#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { isDirectInvocation } from './lib/isDirectInvocation.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const BLOCKED_LICENSE_PATTERN =
  /\b(AGPL|GPL|LGPL|SSPL|BUSL|CPAL|EUPL|OSL|Commons-Clause|Elastic-2\.0|LicenseRef-Commercial|Commercial|Proprietary)\b/i;

export function isCargoLicenseAllowed(expression) {
  if (typeof expression !== 'string') return false;
  const trimmed = expression.trim();
  if (!trimmed || /^unknown$/i.test(trimmed)) return false;

  // For dual/multi-licensed crates (`A OR B`), allow when at least one
  // alternative is free of blocked copyleft/proprietary terms.
  const alternatives = trimmed
    .split(/\s+OR\s+/i)
    .map(part => part.replace(/[()]/g, '').trim())
    .filter(Boolean);
  if (alternatives.length === 0) return false;
  return alternatives.some(alt => !BLOCKED_LICENSE_PATTERN.test(alt));
}

export function discoverRustManifests(root = repoRoot) {
  const rustDir = path.join(root, 'rust');
  if (!fs.existsSync(rustDir)) return [];
  return fs
    .readdirSync(rustDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => path.join(rustDir, entry.name, 'Cargo.toml'))
    .filter(manifestPath => fs.existsSync(manifestPath))
    .sort();
}

export function auditRustLicenses({
  root = repoRoot,
  readFileSyncImpl = fs.readFileSync,
  execFileSyncImpl = execFileSync,
} = {}) {
  const manifests = discoverRustManifests(root);
  if (manifests.length === 0) {
    return {
      ok: false,
      manifests: 0,
      thirdPartyCount: 0,
      errors: [`No Rust Cargo.toml manifests found under ${path.join(root, 'rust')}`],
    };
  }

  const errors = [];
  const seen = new Map();

  for (const manifestPath of manifests) {
    const rel = path.relative(root, manifestPath);
    const manifestText = readFileSyncImpl(manifestPath, 'utf8');
    if (!/license-file\s*=\s*"\.\.\/\.\.\/LICENSE"/u.test(manifestText)) {
      errors.push(`${rel}: missing license-file = "../../LICENSE" (FSL-1.1-MIT)`);
    }

    let raw;
    try {
      raw = execFileSyncImpl(
        'cargo',
        ['metadata', '--manifest-path', manifestPath, '--format-version', '1'],
        { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
      );
    } catch (error) {
      errors.push(`${rel}: cargo metadata failed: ${error.message}`);
      continue;
    }

    const meta = JSON.parse(raw);
    for (const pkg of meta.packages ?? []) {
      if (!pkg.source) continue;
      const key = `${pkg.name}@${pkg.version}`;
      const license = pkg.license || (pkg.license_file ? `FILE:${pkg.license_file}` : 'UNKNOWN');
      if (!seen.has(key)) {
        seen.set(key, license);
        if (!isCargoLicenseAllowed(license)) {
          errors.push(`${key}: disallowed or unknown license "${license}" (from ${rel})`);
        }
      }
    }
  }

  if (seen.size === 0 && errors.length === 0) {
    errors.push('No third-party Cargo packages were resolved across discovered manifests');
  }

  return {
    ok: errors.length === 0,
    manifests: manifests.length,
    thirdPartyCount: seen.size,
    errors,
  };
}

export function main({ root = repoRoot, stdout = process.stdout, stderr = process.stderr } = {}) {
  const result = auditRustLicenses({ root });
  if (!result.ok) {
    for (const err of result.errors) {
      stderr.write(`rust-licenses: ${err}\n`);
    }
    return 1;
  }
  stdout.write(
    `rust-licenses: ${result.manifests} manifest(s), ${result.thirdPartyCount} third-party crate(s) passed.\n`
  );
  return 0;
}

if (isDirectInvocation(import.meta.url)) {
  process.exitCode = main();
}
