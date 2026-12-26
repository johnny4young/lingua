#!/usr/bin/env node

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';

import { load as parseYaml } from 'js-yaml';

import { stripArgSeparator } from './lib/cli-args.mjs';
import { isDirectInvocation } from './lib/isDirectInvocation.mjs';

const SUPPORTED_ARCHES = new Set(['x64', 'arm64']);

function normalizeReleaseDate(value) {
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value.toISOString();
  }
  if (typeof value === 'string' && value.trim().length > 0 && Number.isFinite(Date.parse(value))) {
    return value.trim();
  }
  throw new Error('latest.yml must contain a valid releaseDate timestamp');
}

function normalizeFileEntry(entry, index) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`latest.yml files[${index}] must be an object`);
  }
  if (typeof entry.url !== 'string' || entry.url.trim().length === 0) {
    throw new Error(`latest.yml files[${index}].url must be a non-empty string`);
  }
  if (typeof entry.sha512 !== 'string' || entry.sha512.trim().length === 0) {
    throw new Error(`latest.yml files[${index}].sha512 must be a non-empty string`);
  }
  if (typeof entry.size !== 'number' || !Number.isFinite(entry.size) || entry.size <= 0) {
    throw new Error(`latest.yml files[${index}].size must be a positive number`);
  }
  const normalized = {
    url: path.basename(entry.url.trim()),
    sha512: entry.sha512.trim(),
    size: entry.size,
  };
  if (entry.blockMapSize !== undefined) {
    if (
      typeof entry.blockMapSize !== 'number' ||
      !Number.isFinite(entry.blockMapSize) ||
      entry.blockMapSize < 0
    ) {
      throw new Error(`latest.yml files[${index}].blockMapSize must be a non-negative number`);
    }
    normalized.blockMapSize = entry.blockMapSize;
  }
  return normalized;
}

/**
 * Parse a single-architecture `latest.yml` produced by electron-builder and
 * stage it as validated JSON under `<root>/win-manifests/latest-win-<arch>.json`
 * so the dependency-free `publish` job can merge both legs with Node built-ins.
 *
 * @param {string} root
 * @param {'x64' | 'arm64'} arch
 * @returns {Promise<string>}
 */
export async function stageWindowsUpdateManifest(root, arch) {
  if (!SUPPORTED_ARCHES.has(arch)) {
    throw new Error(`Unsupported Windows manifest architecture "${arch}". Expected x64 or arm64.`);
  }

  const resolvedRoot = path.resolve(root);
  const latestPath = path.join(resolvedRoot, 'latest.yml');
  const parsed = parseYaml(await readFile(latestPath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${latestPath} must contain a YAML object`);
  }

  const record = /** @type {Record<string, unknown>} */ (parsed);
  if (typeof record.version !== 'string' || record.version.trim().length === 0) {
    throw new Error('latest.yml is missing a string version');
  }
  if (typeof record.path !== 'string' || record.path.trim().length === 0) {
    throw new Error('latest.yml is missing a string path');
  }
  if (typeof record.sha512 !== 'string' || record.sha512.trim().length === 0) {
    throw new Error('latest.yml is missing a string sha512');
  }
  if (!Array.isArray(record.files) || record.files.length === 0) {
    throw new Error('latest.yml must contain a non-empty files list');
  }

  const files = record.files.map((entry, index) => normalizeFileEntry(entry, index));
  const expectedPattern = new RegExp(`-(?:win|windows)-${arch}\\.exe$`, 'iu');
  const primaryPath = path.basename(record.path.trim());
  const primarySha512 = record.sha512.trim();
  if (!expectedPattern.test(primaryPath)) {
    throw new Error(`latest.yml path "${primaryPath}" does not match target arch ${arch}`);
  }
  if (!files.every((file) => expectedPattern.test(file.url))) {
    throw new Error(`latest.yml files[] contains an entry that does not match target arch ${arch}`);
  }
  const primaryFile = files.find((file) => file.url === primaryPath);
  if (!primaryFile || primaryFile.sha512 !== primarySha512) {
    throw new Error(`latest.yml path "${primaryPath}" and sha512 must match an entry in files[]`);
  }

  const staged = {
    arch,
    version: record.version.trim(),
    path: primaryPath,
    sha512: primarySha512,
    releaseDate: normalizeReleaseDate(record.releaseDate),
    files,
  };

  const outDir = path.join(resolvedRoot, 'win-manifests');
  await mkdir(outDir, { recursive: true });
  const outPath = path.join(outDir, `latest-win-${arch}.json`);
  await writeFile(outPath, `${JSON.stringify(staged, null, 2)}\n`, 'utf8');
  return outPath;
}

if (isDirectInvocation(import.meta.url)) {
  const { values } = parseArgs({
    args: stripArgSeparator(process.argv.slice(2)),
    options: {
      root: { type: 'string', default: 'out-builder' },
      arch: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: false,
  });

  if (values.help) {
    console.log(
      'Usage: node scripts/stage-windows-update-manifest.mjs --root out-builder --arch <x64|arm64>'
    );
    process.exit(0);
  }
  if (!values.arch) {
    console.error('stage-windows-update-manifest: --arch <x64|arm64> is required');
    process.exit(1);
  }

  stageWindowsUpdateManifest(values.root, /** @type {'x64' | 'arm64'} */ (values.arch)).then(
    (outPath) => {
      console.log(`Staged ${outPath}`);
    },
    (error) => {
      console.error(
        `stage-windows-update-manifest: ${error instanceof Error ? error.message : String(error)}`
      );
      process.exit(1);
    }
  );
}
