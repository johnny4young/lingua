import { access, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Pure Node built-in helpers for merging per-architecture staged Windows
 * updater manifests (`latest-win-x64.json` + `latest-win-arm64.json`) into a
 * single canonical `latest.yml` inside the dependency-free `publish` job.
 */

function assertNonEmptyString(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Windows update manifest field "${field}" must be a non-empty string`);
  }
  return value.trim();
}

function validateStagedManifest(manifest, expectedArch) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error(`Staged Windows ${expectedArch} manifest must be a JSON object`);
  }
  if (manifest.arch !== expectedArch) {
    throw new Error(
      `Staged Windows manifest arch mismatch: expected ${expectedArch}, got ${String(manifest.arch)}`
    );
  }
  const version = assertNonEmptyString(manifest.version, `${expectedArch}.version`);
  const primaryPath = path.basename(assertNonEmptyString(manifest.path, `${expectedArch}.path`));
  const sha512 = assertNonEmptyString(manifest.sha512, `${expectedArch}.sha512`);
  const releaseDate = assertNonEmptyString(manifest.releaseDate, `${expectedArch}.releaseDate`);
  if (!Number.isFinite(Date.parse(releaseDate))) {
    throw new Error(`Invalid releaseDate "${releaseDate}" in ${expectedArch} manifest`);
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error(`Staged Windows ${expectedArch} manifest has no files`);
  }

  const expectedPattern = new RegExp(`-(?:win|windows)-${expectedArch}\\.exe$`, 'iu');
  if (!expectedPattern.test(primaryPath)) {
    throw new Error(
      `Staged Windows ${expectedArch} path "${primaryPath}" does not match ${expectedArch}`
    );
  }

  const files = manifest.files.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`Staged ${expectedArch} files[${index}] must be an object`);
    }
    const url = path.basename(
      assertNonEmptyString(entry.url, `${expectedArch}.files[${index}].url`)
    );
    const fileSha512 = assertNonEmptyString(entry.sha512, `${expectedArch}.files[${index}].sha512`);
    if (typeof entry.size !== 'number' || !Number.isFinite(entry.size) || entry.size <= 0) {
      throw new Error(`Staged ${expectedArch} files[${index}].size must be a positive number`);
    }
    const normalized = { url, sha512: fileSha512, size: entry.size };
    if (entry.blockMapSize !== undefined) {
      if (
        typeof entry.blockMapSize !== 'number' ||
        !Number.isFinite(entry.blockMapSize) ||
        entry.blockMapSize < 0
      ) {
        throw new Error(
          `Staged ${expectedArch} files[${index}].blockMapSize must be a non-negative number`
        );
      }
      normalized.blockMapSize = entry.blockMapSize;
    }
    return normalized;
  });

  if (!files.every((file) => expectedPattern.test(file.url))) {
    throw new Error(
      `Staged Windows ${expectedArch} files[] contains an entry that does not match ${expectedArch}`
    );
  }
  const primaryFile = files.find((file) => file.url === primaryPath);
  if (!primaryFile || primaryFile.sha512 !== sha512) {
    throw new Error(
      `Staged Windows ${expectedArch} path "${primaryPath}" and sha512 must match an entry in files[]`
    );
  }

  return { arch: expectedArch, version, path: primaryPath, sha512, releaseDate, files };
}

/**
 * Merge validated `x64` and `arm64` staged manifests into a single updater
 * payload with `x64` entries first and top-level `path`/`sha512` pointing at
 * the `x64` installer for backward compatibility with older clients.
 *
 * @param {{ x64: Record<string, unknown>; arm64: Record<string, unknown> }} manifestsByArch
 */
export function mergeWindowsUpdateManifestData(manifestsByArch) {
  if (!manifestsByArch?.x64) {
    throw new Error('Missing staged x64 Windows update manifest');
  }
  if (!manifestsByArch?.arm64) {
    throw new Error('Missing staged arm64 Windows update manifest');
  }

  const x64 = validateStagedManifest(manifestsByArch.x64, 'x64');
  const arm64 = validateStagedManifest(manifestsByArch.arm64, 'arm64');

  if (x64.version !== arm64.version) {
    throw new Error(
      `Windows update manifest version mismatch: x64 is ${x64.version}, arm64 is ${arm64.version}`
    );
  }

  const combinedFiles = [...x64.files, ...arm64.files];
  const seenUrls = new Set();
  for (const file of combinedFiles) {
    if (seenUrls.has(file.url)) {
      throw new Error(`Duplicate installer URL in merged Windows update manifest: ${file.url}`);
    }
    seenUrls.add(file.url);
  }

  const releaseDate =
    Date.parse(arm64.releaseDate) > Date.parse(x64.releaseDate)
      ? arm64.releaseDate
      : x64.releaseDate;

  return {
    version: x64.version,
    files: combinedFiles,
    path: x64.path,
    sha512: x64.sha512,
    releaseDate,
  };
}

/**
 * Serialize a merged Windows updater manifest as canonical block YAML with
 * quoted string scalars so `js-yaml` parses `releaseDate` and `version` as
 * strings rather than `Date` or numeric values.
 */
export function serializeWindowsUpdateManifestYaml(manifest) {
  const lines = [`version: ${JSON.stringify(manifest.version)}`, 'files:'];
  for (const file of manifest.files) {
    lines.push(`  - url: ${JSON.stringify(file.url)}`);
    lines.push(`    sha512: ${JSON.stringify(file.sha512)}`);
    lines.push(`    size: ${file.size}`);
    if (file.blockMapSize !== undefined) {
      lines.push(`    blockMapSize: ${file.blockMapSize}`);
    }
  }
  lines.push(`path: ${JSON.stringify(manifest.path)}`);
  lines.push(`sha512: ${JSON.stringify(manifest.sha512)}`);
  lines.push(`releaseDate: ${JSON.stringify(manifest.releaseDate)}`);
  return `${lines.join('\n')}\n`;
}

async function fileExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read `win-manifests/latest-win-{x64,arm64}.json`, verify every referenced
 * installer and `.blockmap` exists in `root`, write `latest.yml`, and remove
 * the staging folder.
 *
 * @param {string} root
 */
export async function mergeWindowsUpdateManifests(root) {
  const resolvedRoot = path.resolve(root);
  const stagingDir = path.join(resolvedRoot, 'win-manifests');
  const x64Path = path.join(stagingDir, 'latest-win-x64.json');
  const arm64Path = path.join(stagingDir, 'latest-win-arm64.json');

  const [x64Raw, arm64Raw] = await Promise.all([
    readFile(x64Path, 'utf8').catch(() => {
      throw new Error(`Missing staged Windows manifest: ${x64Path}`);
    }),
    readFile(arm64Path, 'utf8').catch(() => {
      throw new Error(`Missing staged Windows manifest: ${arm64Path}`);
    }),
  ]);

  const merged = mergeWindowsUpdateManifestData({
    x64: JSON.parse(x64Raw),
    arm64: JSON.parse(arm64Raw),
  });

  for (const file of merged.files) {
    const installerPath = path.join(resolvedRoot, file.url);
    if (!(await fileExists(installerPath))) {
      throw new Error(`Merged Windows manifest references missing installer: ${file.url}`);
    }
    const blockmapName = `${file.url}.blockmap`;
    if (!(await fileExists(path.join(resolvedRoot, blockmapName)))) {
      throw new Error(`Merged Windows manifest is missing differential blockmap: ${blockmapName}`);
    }
  }

  const manifestPath = path.join(resolvedRoot, 'latest.yml');
  await writeFile(manifestPath, serializeWindowsUpdateManifestYaml(merged), 'utf8');
  await rm(stagingDir, { recursive: true, force: true });
  return { manifestPath, manifest: merged };
}
