/**
 * Build and release gate ensuring official desktop and web release builds ship
 * with telemetry and crash reporting disabled at build time and no ingest
 * endpoints configured.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import yaml from 'js-yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadRepoRootEnv } from '../../build/resolveEnv.mts';
import mainConfigExport from '../../vite.main.config.mts';
import rendererConfigExport from '../../vite.renderer.config.mts';
import webConfigExport from '../../vite.web.config.mts';

const ROOT = resolve(__dirname, '../..');

interface WorkflowStep {
  name?: string;
  env?: Record<string, unknown>;
}

interface WorkflowJob {
  steps?: WorkflowStep[];
}

interface WorkflowDocument {
  jobs?: Record<string, WorkflowJob>;
}

interface ResolvedConfig {
  define?: Record<string, unknown>;
}

async function resolveConfig(configExport: unknown, mode: string): Promise<ResolvedConfig> {
  if (typeof configExport === 'function') {
    return (await configExport({
      command: 'build',
      mode,
      isSsrBuild: false,
      isPreview: false,
    })) as ResolvedConfig;
  }
  return configExport as ResolvedConfig;
}

function parseEnvAssignments(text: string): Map<string, string> {
  const assignments = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u);
    if (!match) continue;
    const [, name, rawValue] = match;
    if (name === undefined || rawValue === undefined) continue;
    let value = rawValue.trim();
    if (
      (value.startsWith("'") && value.endsWith("'")) ||
      (value.startsWith('"') && value.endsWith('"'))
    ) {
      value = value.slice(1, -1);
    }
    assignments.set(name, value);
  }
  return assignments;
}

describe('release builds disable telemetry and crash reporting', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('.env.production sets both kill switches and omits ingest URLs', () => {
    const envText = readFileSync(resolve(ROOT, '.env.production'), 'utf-8');
    const assignments = parseEnvAssignments(envText);

    expect(assignments.get('VITE_LINGUA_TELEMETRY_DISABLED')).toBe('1');
    expect(assignments.get('LINGUA_CRASH_REPORTER_DISABLED')).toBe('1');
    expect(assignments.has('VITE_LINGUA_TELEMETRY_URL')).toBe(false);
    expect(assignments.has('LINGUA_CRASH_REPORTER_URL')).toBe(false);
  });

  it('loadRepoRootEnv in production mode resolves telemetry disabled and no endpoint URL', () => {
    vi.stubEnv('VITE_LINGUA_TELEMETRY_DISABLED', undefined);
    vi.stubEnv('VITE_LINGUA_TELEMETRY_URL', undefined);

    const fileEnv = loadRepoRootEnv('production', ROOT);
    expect(fileEnv.VITE_LINGUA_TELEMETRY_DISABLED).toBe('1');
    expect(fileEnv.VITE_LINGUA_TELEMETRY_URL).toBeUndefined();
  });

  it('deploy-web.yml disables telemetry and omits VITE_LINGUA_TELEMETRY_URL', () => {
    const raw = readFileSync(resolve(ROOT, '.github/workflows/deploy-web.yml'), 'utf-8');
    expect(raw).not.toMatch(/^\s*VITE_LINGUA_TELEMETRY_URL\s*:/mu);

    const doc = yaml.load(raw) as WorkflowDocument;
    const buildSteps = Object.values(doc.jobs ?? {})
      .flatMap((job) => job.steps ?? [])
      .filter((step) => step.name === 'Build web bundle');

    expect(buildSteps.length).toBeGreaterThanOrEqual(1);
    for (const step of buildSteps) {
      expect(String(step.env?.VITE_LINGUA_TELEMETRY_DISABLED ?? '')).toBe('1');
      expect(step.env?.VITE_LINGUA_TELEMETRY_URL).toBeUndefined();
    }
  });

  it('release.yml sets both kill switches on every desktop bundle step and omits ingest URLs', () => {
    const raw = readFileSync(resolve(ROOT, '.github/workflows/release.yml'), 'utf-8');
    expect(raw).not.toMatch(/^\s*VITE_LINGUA_TELEMETRY_URL\s*:/mu);
    expect(raw).not.toMatch(/^\s*LINGUA_CRASH_REPORTER_URL\s*:/mu);

    const doc = yaml.load(raw) as WorkflowDocument;
    const buildSteps = Object.values(doc.jobs ?? {})
      .flatMap((job) => job.steps ?? [])
      .filter((step) => step.name === 'Build desktop bundles');

    expect(buildSteps).toHaveLength(3);
    for (const step of buildSteps) {
      expect(String(step.env?.VITE_LINGUA_TELEMETRY_DISABLED ?? '')).toBe('1');
      expect(String(step.env?.LINGUA_CRASH_REPORTER_DISABLED ?? '')).toBe('1');
      expect(step.env?.VITE_LINGUA_TELEMETRY_URL).toBeUndefined();
      expect(step.env?.LINGUA_CRASH_REPORTER_URL).toBeUndefined();
    }
  });

  it('production Vite configs bake crash reporting disabled and unavailable across main, renderer, and web', async () => {
    vi.stubEnv('LINGUA_CRASH_REPORTER_URL', undefined);
    vi.stubEnv('LINGUA_CRASH_REPORTER_DISABLED', undefined);
    vi.stubEnv('VITE_LINGUA_CRASH_REPORTER_URL', undefined);
    vi.stubEnv('VITE_LINGUA_CRASH_REPORTER_DISABLED', undefined);

    const mainConfig = await resolveConfig(mainConfigExport, 'production');
    const rendererConfig = await resolveConfig(rendererConfigExport, 'production');
    const webConfig = await resolveConfig(webConfigExport, 'production');

    expect(mainConfig.define?.__LINGUA_CRASH_REPORTER_DISABLED__).toBe('"1"');
    expect(mainConfig.define?.__LINGUA_CRASH_REPORTER_URL__).toBe('""');
    expect(mainConfig.define?.__LINGUA_CRASH_REPORTER_AVAILABLE__).toBe('false');
    expect(rendererConfig.define?.__LINGUA_CRASH_REPORTER_AVAILABLE__).toBe('false');
    expect(webConfig.define?.__LINGUA_CRASH_REPORTER_AVAILABLE__).toBe('false');
  });

  it('web Vite config pins __LINGUA_CRASH_REPORTER_AVAILABLE__ to false even when desktop crash-reporter env vars are set', async () => {
    vi.stubEnv('LINGUA_CRASH_REPORTER_URL', 'https://crash.example.test/submit');
    vi.stubEnv('LINGUA_CRASH_REPORTER_DISABLED', '0');
    vi.stubEnv('VITE_LINGUA_CRASH_REPORTER_DISABLED', '0');

    const rendererConfig = await resolveConfig(rendererConfigExport, 'production');
    const webConfig = await resolveConfig(webConfigExport, 'production');

    expect(rendererConfig.define?.__LINGUA_CRASH_REPORTER_AVAILABLE__).toBe('true');
    expect(webConfig.define?.__LINGUA_CRASH_REPORTER_AVAILABLE__).toBe('false');
  });

  it('update-server wrangler.toml leaves TELEMETRY_ENABLED unset', () => {
    const wrangler = readFileSync(resolve(ROOT, 'update-server/wrangler.toml'), 'utf-8');
    expect(wrangler).not.toMatch(/^\s*TELEMETRY_ENABLED\s*=/mu);
  });
});
