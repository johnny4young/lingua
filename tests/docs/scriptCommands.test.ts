import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { buildCliPackageManifest } from '../../scripts/cli-package-contract.mjs';

const README_PATH = resolve(__dirname, '../../README.md');
const AGENTS_PATH = resolve(__dirname, '../../AGENTS.md');
const RELEASE_PATH = resolve(__dirname, '../../RELEASE.md');
const PACKAGE_PATH = resolve(__dirname, '../../package.json');
const NVMRC_PATH = resolve(__dirname, '../../.nvmrc');
const WEBSITE_PACKAGE_PATH = resolve(__dirname, '../../website/package.json');
const FIRST_PARTY_PACKAGE_PATHS = [
  'package.json',
  'license-server/package.json',
  'update-server/package.json',
];
const GITIGNORE_PATH = resolve(__dirname, '../../.gitignore');
const DEVELOPMENT_PATH = resolve(__dirname, '../../docs/DEVELOPMENT.md');
const CURRENT_OPERATOR_DOC_PATHS = [
  'README.md',
  'RELEASE.md',
  'docs/DEVELOPMENT.md',
  'docs/README.md',
  'docs/PUBLIC_RELEASE_CHECKLIST.md',
  'docs/PUBLIC_RELEASE_CHECKLIST.md',
  'docs/TESTING.md',
  'license-server/README.md',
  'license-server/migrations/0001_initial.sql',
  'license-server/migrations/0002_add_surface_column.sql',
  'license-server/migrations/0003_relax_devices_os_check.sql',
  'license-server/migrations/0004_add_educations_and_pending_tables.sql',
  'license-server/scripts/diagnose-keypair.mjs',
  'license-server/test/emails/templates.test.ts',
  'update-server/wrangler.toml',
];
const WORKFLOWS_DIR = resolve(__dirname, '../../.github/workflows');

describe('Script naming docs guard', () => {
  const readme = existsSync(README_PATH) ? readFileSync(README_PATH, 'utf-8') : '';
  const agents = existsSync(AGENTS_PATH) ? readFileSync(AGENTS_PATH, 'utf-8') : '';
  const release = existsSync(RELEASE_PATH) ? readFileSync(RELEASE_PATH, 'utf-8') : '';
  const gitignore = existsSync(GITIGNORE_PATH) ? readFileSync(GITIGNORE_PATH, 'utf-8') : '';
  const development = existsSync(DEVELOPMENT_PATH) ? readFileSync(DEVELOPMENT_PATH, 'utf-8') : '';
  const packageJson = existsSync(PACKAGE_PATH)
    ? (JSON.parse(readFileSync(PACKAGE_PATH, 'utf-8')) as {
        engines?: Record<string, string>;
        packageManager?: string;
        scripts?: Record<string, string>;
      })
    : {};

  it('README documents the canonical web and desktop dev entrypoints', () => {
    expect(readme).toContain('pnpm run dev:web');
    expect(readme).toContain('pnpm run dev:web:pro');
    expect(readme).toContain('pnpm run dev:desktop');
    expect(readme).toContain('pnpm run dev:desktop:pro');
    expect(readme).toContain('pnpm run smoke:desktop');
  });

  it('AGENTS documents the canonical desktop and paid-tier commands', () => {
    expect(agents).toContain('pnpm run dev:desktop');
    expect(agents).toContain('pnpm run dev:desktop:pro');
    expect(agents).toContain('pnpm run smoke:desktop');
    expect(agents).toContain('pnpm run dev:web:pro');
  });

  it('release docs refer only to the new desktop packaging/smoke commands', () => {
    expect(release).toContain('pnpm run smoke:desktop');
    expect(release).not.toContain('pnpm run desktop:smoke');
  });

  it('key docs do not mention the old desktop command family anymore', () => {
    const combined = `${readme}\n${agents}\n${release}`;
    expect(combined).not.toContain('pnpm run desktop:dev');
    expect(combined).not.toContain('pnpm run desktop:dev:sync');
    expect(combined).not.toContain('pnpm run desktop:smoke');
    expect(combined).not.toContain('npm start');
  });

  it('package.json exposes only the canonical script family and keeps the documented order', () => {
    const scripts = packageJson.scripts ?? {};
    expect(Object.keys(scripts)).toEqual([
      'dev:web',
      'dev:web:pro',
      'dev:desktop',
      'dev:desktop:sync',
      'dev:desktop:pro',
      'dev:desktop:prod',
      'dev:desktop:rust',
      'build:web',
      // CLI bundle (lingua utility, lingua capsule validate)
      'build:cli',
      // npm tarball + native Windows/Linux single-executable archives.
      'package:cli',
      // Read-only verifier for the exact release-owned npm tarball.
      'check:cli-publication',
      // Authenticated read-only audit of GitHub/npm promotion prerequisites.
      'check:cli-publish-prereqs',
      // Authenticated name-only audit of Windows signing prerequisites.
      'check:windows-signing-prereqs',
      // Read-only public release, registry, tap, and manifest evidence.
      'distribution:status',
      'preview:web',
      'smoke:project-templates',
      'smoke:desktop',
      'smoke:desktop:stagewright',
      'smoke:desktop:fs-ipc',
      // runtime-asset lock + offline desktop smoke
      'smoke:desktop:offline',
      // Packaged desktop smoke (release-blocking)
      'smoke:desktop:packaged',
      'build:runtime-assets',
      'check:runtime-assets',
      // public-release SBOM + third-party license compliance
      'sbom:release',
      'check:licenses',
      'check:rust-licenses',
      'check:rust-cli',
      'check:rust-desktop',
      'bench:desktop:rust',
      'license:report',
      'compliance:release',
      // Release hardening — probe the public R2 web-runtime assets
      // (public access + CORS) and the local release preflight that
      // runs the release-blocking gates CI-faithfully before dispatch.
      'check:release-infra',
      'release:preflight',
      // license-signing-key rotation gate (registry +
      // SLA + env-drift assertions); also wired into release.yml,
      // deploy-web.yml, and ci.yml. See docs/RELEASE_SECURITY.md
      // § Licensing for the rotation runbook.
      'check:license-rotation',
      // Blocking production-graph audit gate (pnpm audit --prod
      // wrapper); wired into ci.yml (PR) and release.yml. See
      // docs/RELEASE_SECURITY.md for the prod-vs-full split rationale.
      'check:prod-audit',
      'check:bundled-audit',
      'check:website-audit',
      // bundle/runtime performance budgets and reports
      'performance:report',
      'performance:activation',
      'performance:baseline',
      'check:performance',
      // Public-release changelog helpers — draft notes from
      // conventional commits and block version/changelog drift.
      'changelog:draft',
      'changelog:check',
      'preflight',
      'test',
      // Instrumented v8 coverage with ratcheted thresholds (vitest.config.mts).
      'test:coverage',
      // Complete four-package dead-code gate plus its negative boundary proof.
      'check:deadcode',
      'check:deadcode:config',
      // Scoped tsc gate that type-checks the branded-id
      // swap-attack compile guard under tests/ (tsconfig.test.json).
      'typecheck:tests',
      'test:e2e:web',
      'test:visual:web',
      'test:smoke:web:license',
      'test:watch',
      'lint',
      // Ratcheting AST guard for direct telemetry callers.
      'check:telemetry-call-sites',
      'check:i18n',
      'check:i18n:copy',
      'report:i18n-usage',
      'format',
      'format:check',
      // Restores execute bits on node-pty's Unix companion helper before
      // desktop bundling; pnpm package extraction can strip them.
      'prepare:node-pty',
      // Desktop bundle build (main + preload + renderer via Vite) that
      // electron-builder then packages — the Forge-free build step.
      'build:desktop-bundles',
      'package:desktop',
      'make:desktop',
      'make:desktop:mac',
      'make:desktop:linux',
      'make:desktop:win',
      'publish:desktop',
      // Rebuild CLI bundle on `pnpm install`
      // so a `git pull` doesn't require remembering `pnpm run build:cli`.
      'prepare',
    ]);
    expect(scripts).not.toHaveProperty('start');
    expect(scripts).not.toHaveProperty('package');
    expect(scripts).not.toHaveProperty('make');
    expect(scripts).not.toHaveProperty('make:mac');
    expect(scripts).not.toHaveProperty('make:linux');
    expect(scripts).not.toHaveProperty('make:win');
    expect(scripts).not.toHaveProperty('publish');
    expect(scripts).not.toHaveProperty('desktop:dev');
    expect(scripts).not.toHaveProperty('desktop:dev:sync');
    expect(scripts).not.toHaveProperty('desktop:smoke');
    expect(scripts).not.toHaveProperty('test:smoke:license-web');
    expect(scripts).not.toHaveProperty('test:smoke:license-web:unit');
    expect(scripts['smoke:desktop:packaged']).toContain('--offline');
    expect(scripts['smoke:desktop:packaged']).toContain('--against-packaged out-builder');
    expect(scripts).not.toHaveProperty('check:update-feed');
    expect(scripts).not.toHaveProperty('check:r2-mirror');
  });

  it('keeps every Node pin on the LTS line named in .nvmrc', () => {
    const line = readFileSync(NVMRC_PATH, 'utf-8').trim();
    expect(line).toMatch(/^\d+$/u);

    const floor = packageJson.engines?.node ?? '';
    expect(floor).toMatch(new RegExp(`^>=${line}\\.\\d+\\.\\d+$`, 'u'));
    const websitePackage = JSON.parse(readFileSync(WEBSITE_PACKAGE_PATH, 'utf-8')) as {
      engines?: Record<string, string>;
    };
    expect(websitePackage.engines?.node).toBe(floor);
    expect(buildCliPackageManifest({ version: '0.0.0' }).engines.node).toBe(floor);
    expect(readme).toContain(`Node ${line}`);

    for (const file of readdirSync(WORKFLOWS_DIR)) {
      const workflow = readFileSync(resolve(WORKFLOWS_DIR, file), 'utf-8');
      const setups = workflow.match(/actions\/setup-node@/gu)?.length ?? 0;
      const fromVersionFile =
        workflow.match(/node-version-file: \.nvmrc\r?\n\s+check-latest: true/gu)?.length ?? 0;
      expect(fromVersionFile, file).toBe(setups);
      expect(workflow, file).not.toMatch(/node-version:/u);
    }
  });

  it('keeps every first-party package manager policy pnpm-only', () => {
    for (const path of FIRST_PARTY_PACKAGE_PATHS) {
      const json = JSON.parse(readFileSync(resolve(__dirname, '../..', path), 'utf-8')) as {
        packageManager?: string;
      };
      expect(json, path).toMatchObject({ packageManager: 'pnpm@11.29.1' });
    }
    expect(development).toMatch(/app, license server, and update server are pnpm-only/u);
    expect(development).toContain('website/` remains a standalone npm package');
    expect(development).toContain('license-server/package.json');
    expect(development).toContain('update-server/package.json');
    expect(gitignore).toContain('package-lock.json');
    expect(gitignore).toContain('npm-shrinkwrap.json');
    expect(gitignore).toContain('yarn.lock');
  });

  it('documents every package script in the development workflow reference', () => {
    const scripts = Object.keys(packageJson.scripts ?? {});

    expect(development).toContain('## Package script reference');
    for (const script of scripts) {
      expect(development, `docs/DEVELOPMENT.md must document ${script}`).toContain(`\`${script}\``);
    }
  });

  it('keeps current operator docs on pnpm commands', () => {
    const forbiddenCommand = /\b(?:npm run|npx\s|npm install|npm ci|npm --prefix)\b/u;
    // Installing the PUBLISHED CLI from the registry is a consumer action, not
    // a repository operation: `@linguacode/cli` is a normal npm package and
    // most of its users reach for npm/npx. Telling them to use pnpm instead
    // would be wrong advice. Everything else in these docs still has to stay
    // on pnpm, so the exemption is anchored to the package name.
    const publishedCliInstall = /\b(?:npm install -g|npx) @linguacode\/cli\b/gu;
    const offenders = CURRENT_OPERATOR_DOC_PATHS.filter(path => {
      const text = readFileSync(resolve(__dirname, '../..', path), 'utf-8').replace(
        publishedCliInstall,
        ''
      );
      return forbiddenCommand.test(text);
    });

    expect(offenders).toEqual([]);
  });
});
