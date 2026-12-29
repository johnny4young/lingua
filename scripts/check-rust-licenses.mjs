#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { isDirectInvocation } from './lib/isDirectInvocation.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SHIPPED_MANIFEST = path.join('rust', 'app', 'Cargo.toml');
const NOTICED_MANIFESTS = new Set([
  SHIPPED_MANIFEST,
  path.join('rust', 'desktop', 'Cargo.toml'),
]);

const APPROVED_LICENSE_IDS = new Set([
  '0BSD',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'CC0-1.0',
  // Permissive data license of the Mozilla root certificates in webpki-roots.
  'CDLA-Permissive-2.0',
  'ISC',
  'MIT',
  'MPL-2.0',
  'Unicode-3.0',
  'Unlicense',
  'Zlib',
]);

const APPROVED_LICENSE_EXCEPTIONS = new Set([
  // Standard LLVM exception on Apache-2.0 (more permissive than Apache-2.0 alone; used by target-lexicon).
  'Apache-2.0 WITH LLVM-exception',
]);

/** Evaluates an SPDX expression; `/` is Cargo's legacy spelling of `OR`. */
export function isCargoLicenseAllowed(expression) {
  if (typeof expression !== 'string') return false;
  const tokens = expression.replaceAll('/', ' OR ').match(/[()]|[^\s()]+/gu) ?? [];
  let index = 0;

  const parseTerm = () => {
    const token = tokens[index++];
    if (token === '(') {
      const allowed = parseOr();
      return tokens[index++] === ')' && allowed;
    }
    // A `WITH` exception is a different license, so only explicitly reviewed exceptions pass.
    if (tokens[index] === 'WITH') {
      const exception = tokens[index + 1];
      index += 2;
      return APPROVED_LICENSE_EXCEPTIONS.has(`${token} WITH ${exception}`);
    }
    return APPROVED_LICENSE_IDS.has(token);
  };
  const parseAnd = () => {
    let allowed = parseTerm();
    while (tokens[index] === 'AND') {
      index += 1;
      allowed = parseTerm() && allowed;
    }
    return allowed;
  };
  const parseOr = () => {
    let allowed = parseAnd();
    while (tokens[index] === 'OR') {
      index += 1;
      allowed = parseAnd() || allowed;
    }
    return allowed;
  };

  const allowed = parseOr();
  return allowed && index === tokens.length;
}

export function discoverRustManifests(root = repoRoot) {
  const rustDir = path.join(root, 'rust');
  if (!fs.existsSync(rustDir)) return [];
  return fs
    .readdirSync(rustDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(rustDir, entry.name, 'Cargo.toml'))
    .filter((manifestPath) => fs.existsSync(manifestPath))
    .sort();
}

/**
 * Direct runtime crates of the metadata's root package that the notices file does
 * not list, or `null` when there is no such package or it has no crates to check.
 */
export function findCratesWithoutNotice(metadata, notices) {
  const app = (metadata.packages ?? []).find((pkg) => pkg.id === metadata.resolve?.root);
  const crates = (app?.dependencies ?? []).filter((dep) => dep.source && dep.kind === null);
  if (crates.length === 0) return null;
  return crates.map((dep) => dep.name).filter((name) => !notices.includes(`| \`${name}\` |`));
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
  const noticesChecked = new Set();
  const discoveredNoticed = new Set();

  for (const manifestPath of manifests) {
    const rel = path.relative(root, manifestPath);
    if (NOTICED_MANIFESTS.has(rel)) {
      discoveredNoticed.add(rel);
    }
    const manifestText = readFileSyncImpl(manifestPath, 'utf8');
    if (!/license-file\s*=\s*"\.\.\/\.\.\/LICENSE"/u.test(manifestText)) {
      errors.push(`${rel}: missing license-file = "../../LICENSE" (FSL-1.1-MIT)`);
    }

    let raw;
    try {
      raw = execFileSyncImpl(
        'cargo',
        ['metadata', '--locked', '--manifest-path', manifestPath, '--format-version', '1'],
        { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
      );
    } catch (error) {
      errors.push(`${rel}: cargo metadata failed: ${error.message}`);
      continue;
    }

    const meta = JSON.parse(raw);
    if (NOTICED_MANIFESTS.has(rel)) {
      const notices = readFileSyncImpl(path.join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8');
      const missing = findCratesWithoutNotice(meta, notices);
      if (missing !== null) {
        noticesChecked.add(rel);
      }
      for (const name of missing ?? []) {
        errors.push(`${name}: missing from THIRD_PARTY_NOTICES.md (${rel})`);
      }
    }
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

  const requiredNotices = new Set([SHIPPED_MANIFEST, ...discoveredNoticed]);
  if (errors.length === 0) {
    for (const rel of requiredNotices) {
      if (!noticesChecked.has(rel)) {
        errors.push(`${rel}: third-party notices were not checked`);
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
