import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseChangelog } from '../src/shared/changelog.ts';
import { resolveBuildTimeEnvVar } from './resolveEnv.mts';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const packageJson = JSON.parse(
  readFileSync(path.resolve(rootDir, 'package.json'), 'utf8')
) as { homepage?: string | null; version?: string };

function resolveWebsiteUrl(fileEnv: Record<string, string> = {}) {
  return resolveBuildTimeEnvVar(fileEnv, 'LINGUA_WEBSITE_URL') || packageJson.homepage || '';
}

function resolveAppVersion() {
  return packageJson.version ?? '0.0.0';
}

function resolveChangelogJson() {
  // CHANGELOG lives at the repo root — it is a product surface (shown
  // in the in-app What's New overlay) rather than an engineering doc,
  // so it does NOT belong under docs/. Keep this path at the root.
  const markdown = readFileSync(path.resolve(rootDir, 'CHANGELOG.md'), 'utf8');
  return JSON.stringify(JSON.stringify(parseChangelog(markdown)));
}

function resolveCrashReporterAvailable(fileEnv: Record<string, string> = {}): boolean {
  const disabled = resolveBuildTimeEnvVar(fileEnv, 'LINGUA_CRASH_REPORTER_DISABLED');
  if (disabled === '1' || disabled === 'true') return false;
  return resolveBuildTimeEnvVar(fileEnv, 'LINGUA_CRASH_REPORTER_URL').length > 0;
}

export function getSharedBuildDefines(fileEnv: Record<string, string> = {}) {
  return {
    __LINGUA_BUILD_DATE__: JSON.stringify(new Date().toISOString()),
    __LINGUA_WEBSITE_URL__: JSON.stringify(resolveWebsiteUrl(fileEnv)),
    __LINGUA_APP_VERSION__: JSON.stringify(resolveAppVersion()),
    __LINGUA_CHANGELOG_JSON__: resolveChangelogJson(),
    __LINGUA_E2E_HOOKS__: JSON.stringify(process.env.LINGUA_E2E_HOOKS === '1'),
    __LINGUA_CRASH_REPORTER_AVAILABLE__: JSON.stringify(resolveCrashReporterAvailable(fileEnv)),
  };
}

/**
 * Seed `VITE_LINGUA_APP_VERSION` from `package.json#version` only when neither
 * `process.env` nor the repo-root `.env*` files already provide it.
 */
export function applySharedEnvDefaults(fileEnv: Record<string, string> = {}) {
  if (!process.env.VITE_LINGUA_APP_VERSION && !fileEnv.VITE_LINGUA_APP_VERSION) {
    process.env.VITE_LINGUA_APP_VERSION = resolveAppVersion();
  }
}
