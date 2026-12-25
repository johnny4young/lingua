/**
 * Advisory check for the pinned package manager.
 *
 * `pnpm audit` reads lockfiles, and no lockfile lists pnpm itself, so a pin
 * with published advisories went unnoticed on the runners that sign and
 * publish releases. This asks npm's bulk advisory endpoint about the
 * `packageManager` value of every pnpm project in the repository.
 *
 * Fail-closed: a pin that is not an exact pnpm version, a request that fails
 * and a payload that cannot be read all throw.
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { DEFAULT_AUDIT_LEVEL, SEVERITY_RANK } from './prodAudit.mjs';

export const ADVISORY_ENDPOINT = 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk';

/** Every first-party project that installs with pnpm. */
export const PNPM_MANIFESTS = Object.freeze([
  'package.json',
  'license-server/package.json',
  'update-server/package.json',
]);

/**
 * @param {unknown} packageManager
 * @param {string} manifest Named in the error.
 * @returns {string}
 */
export function pinnedPnpmVersion(packageManager, manifest) {
  // Corepack may append `+sha512.<hash>`.
  const match = /^pnpm@(\d+\.\d+\.\d+)(?:\+\S+)?$/u.exec(String(packageManager));
  if (!match) {
    throw new Error(`${manifest} must pin packageManager to an exact pnpm version, found ${JSON.stringify(packageManager)}.`);
  }
  return match[1];
}

/**
 * Advisories at or above `level`, worst first.
 *
 * @param {unknown} payload Parsed answer of the bulk endpoint for one pnpm version.
 * @param {string} [level]
 * @returns {Array<{ severity: string; title: string; url: string }>}
 */
export function offendingPnpmAdvisories(payload, level = DEFAULT_AUDIT_LEVEL) {
  const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  // A clean version answers `{}`; an error body has other keys.
  if (!isRecord(payload) || Object.keys(payload).some((name) => name !== 'pnpm')) {
    throw new Error('The advisory endpoint returned an unexpected payload.');
  }
  const advisories = payload.pnpm ?? [];
  if (!Array.isArray(advisories)) throw new Error('The advisory endpoint returned no pnpm advisory list.');
  for (const advisory of advisories) {
    if (!isRecord(advisory) || !Object.hasOwn(SEVERITY_RANK, String(advisory.severity))) {
      throw new Error('The advisory endpoint returned a pnpm advisory without a known severity.');
    }
  }
  return advisories
    .filter(({ severity }) => SEVERITY_RANK[severity] >= SEVERITY_RANK[level])
    .sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity])
    .map(({ severity, title, url }) => ({ severity, title: String(title ?? ''), url: String(url ?? '') }));
}

/**
 * @param {{ repoRoot: string; level?: string; timeout: number; fetchImpl?: typeof fetch }} options
 * @returns {Promise<{ versions: string[]; failures: string[] }>}
 */
export async function auditPinnedPnpm({ repoRoot, level, timeout, fetchImpl = fetch }) {
  /** @type {Map<string, string[]>} */
  const manifestsByVersion = new Map();
  for (const manifest of PNPM_MANIFESTS) {
    const { packageManager } = JSON.parse(await readFile(path.join(repoRoot, manifest), 'utf8'));
    const version = pinnedPnpmVersion(packageManager, manifest);
    manifestsByVersion.set(version, [...(manifestsByVersion.get(version) ?? []), manifest]);
  }
  const failures = [];
  for (const [version, manifests] of manifestsByVersion) {
    const response = await fetchImpl(ADVISORY_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pnpm: [version] }),
      signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok) throw new Error(`The advisory endpoint answered ${response.status}.`);
    for (const { severity, title, url } of offendingPnpmAdvisories(await response.json(), level)) {
      failures.push(`  [${severity}] pnpm@${version} (${manifests.join(', ')}): ${title}\n    ${url}`);
    }
  }
  return { versions: [...manifestsByVersion.keys()], failures };
}
