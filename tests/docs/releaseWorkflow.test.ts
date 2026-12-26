/**
 * Guard for `.github/workflows/release.yml`.
 *
 * The publish job runs on a Linux runner that downloads pre-built macOS,
 * Windows, and Linux artifacts produced by electron-builder, then uploads them
 * — together with the electron-updater `latest*.yml` feed manifests — to a
 * draft GitHub Release. This test pins that shape so a regression cannot
 * silently drop a platform, omit the update feed, or reintroduce the retired
 * Cloudflare R2 mirror / Electron Forge makers.
 */

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const WORKFLOW_PATH = resolve(__dirname, '../../.github/workflows/release.yml');
const RETIRED_LINUX_VALIDATOR_PATH = resolve(
  __dirname,
  '../../scripts/validate-linux-release-artifacts.mjs'
);
const DEPLOY_WEB_WORKFLOW_PATH = resolve(__dirname, '../../.github/workflows/deploy-web.yml');
const PACKAGE_JSON_PATH = resolve(__dirname, '../../package.json');

describe('release workflow', () => {
  it('exists at the expected path', () => {
    expect(existsSync(WORKFLOW_PATH)).toBe(true);
  });

  const workflow = existsSync(WORKFLOW_PATH) ? readFileSync(WORKFLOW_PATH, 'utf-8') : '';
  const deployWebWorkflow = existsSync(DEPLOY_WEB_WORKFLOW_PATH)
    ? readFileSync(DEPLOY_WEB_WORKFLOW_PATH, 'utf-8')
    : '';
  const publishJob = workflow.match(/\n {2}publish:[\s\S]*?(?=\n {2}deploy-web:)/u)?.[0] ?? '';
  const packageJson = existsSync(PACKAGE_JSON_PATH)
    ? (JSON.parse(readFileSync(PACKAGE_JSON_PATH, 'utf-8')) as {
        scripts: Record<string, string>;
        devDependencies: Record<string, string>;
      })
    : { scripts: {}, devDependencies: {} };

  it('builds each platform with electron-builder (not Electron Forge makers)', () => {
    expect(workflow).toMatch(/pnpm exec electron-builder --mac/u);
    expect(workflow).toMatch(/pnpm exec electron-builder --win/u);
    expect(workflow).toMatch(/pnpm exec electron-builder --linux/u);
    expect(workflow).toContain('pnpm run build:desktop-bundles');
    // The Forge maker/publish path is retired.
    expect(workflow).not.toContain('electron-forge');
    expect(workflow).not.toContain('make:desktop');
  });

  it('validates the shipped Linux AppImage and update manifest without the retired Forge package verifier', () => {
    const linuxJob = workflow.match(/\n {2}build-linux:[\s\S]*?(?=\n {2}publish:)/u)?.[0] ?? '';
    expect(linuxJob).toContain('pnpm exec electron-builder --linux --publish never');
    expect(linuxJob).toContain('node scripts/validate-linux-package.mjs --root out-builder');
    expect(linuxJob).toContain('out-builder/*.AppImage');
    expect(linuxJob).not.toContain('validate-linux-release-artifacts.mjs');
    expect(existsSync(RETIRED_LINUX_VALIDATOR_PATH)).toBe(false);
  });

  it('downloads pre-built artifacts before publishing', () => {
    expect(workflow).toMatch(/uses:\s*actions\/download-artifact@[0-9a-f]{40}/u);
    expect(publishJob).toContain("pattern: '*-artifacts'");
    expect(workflow).toContain('merge-multiple: true');
  });

  it('publishes the electron-updater feed manifests to the release', () => {
    // electron-updater reads latest*.yml from the GitHub Release to auto-update.
    // The validated helper output is the only upload source.
    expect(publishJob).toContain('scripts/prepare-release-payload.mjs');
    expect(workflow).toContain('--github-output "$GITHUB_OUTPUT"');
    expect(workflow).toContain('RELEASE_ASSETS: ${{ steps.release-payload.outputs.assets }}');
    expect(publishJob).toContain('payload_args+=(--require-manifest latest-mac.yml)');
    expect(publishJob).toContain('payload_args+=(--require-manifest latest.yml)');
    expect(publishJob).toContain('payload_args+=(--require-manifest latest-linux.yml)');
    expect(publishJob).toContain('payload_args+=(--require-cli)');
    expect(publishJob).toContain('payload_args+=(--allow-no-desktop)');
  });

  it('builds and validates the CLI package plus native Windows/Linux archives', () => {
    expect(workflow).toContain('build-cli-package:');
    expect(workflow).toContain('build-cli-binaries:');
    expect(workflow).toContain('pnpm run package:cli -- --package-only');
    expect(workflow).toContain('target: linux-x64');
    expect(workflow).toContain('target: windows-x64');
    expect(workflow).toContain('Smoke installed CLI package');
    expect(workflow).toContain('linguacode-cli-*.tgz');
    expect(workflow).toContain('package_path="$(realpath "${package_path}")"');
    expect(workflow).toContain('out-cli/*.tar.gz');
  });

  it('generates SHA256SUMS.txt before the draft release is created', () => {
    expect(workflow).toContain('scripts/prepare-release-payload.mjs');
    expect(workflow).toContain('--write-checksums');
    expect(workflow).toContain('--verify-checksums');
    const checksumIndex = workflow.indexOf('Prepare and verify release payload');
    const publishIndex = workflow.indexOf('Publish draft GitHub Release');
    expect(checksumIndex).toBeGreaterThan(0);
    expect(publishIndex).toBeGreaterThan(checksumIndex);
  });

  it('publishes the required compliance artifacts through the validated payload', () => {
    expect(workflow).toContain('name: compliance-artifacts');
    expect(workflow).toContain('output/release-compliance/*');
    expect(workflow).toContain('scripts/prepare-release-payload.mjs');
    expect(workflow).toContain('mapfile -t assets <<< "${RELEASE_ASSETS}"');
    expect(workflow).toContain('if [[ -z "${RELEASE_ASSETS}" ]]; then');
    expect(publishJob).not.toMatch(/out-builder\/\*\.(?:dmg|zip|exe|AppImage)/u);
  });

  it('uses the GitHub CLI to upload the downloaded assets as a draft release', () => {
    expect(workflow).not.toMatch(/(^|\s)npm run publish:desktop/u);
    expect(workflow).toMatch(/gh release create[\s\S]*?--draft/u);
    expect(workflow).toMatch(/gh release upload "\$\{RELEASE_TAG\}"/u);
  });

  it('refuses to clobber an existing published release', () => {
    expect(workflow).toMatch(/gh release view "\$\{RELEASE_TAG\}" --json isDraft --jq \.isDraft/u);
    expect(workflow).toContain('Release ${RELEASE_TAG} already exists and is not a draft');
    expect(workflow).toMatch(
      /if \[\[ "\$\{release_is_draft\}" != "true" \]\]; then[\s\S]*?exit 1/u
    );
  });

  it('verifies macOS, Windows, and Linux artifacts before publishing', () => {
    expect(workflow).toContain('Verify macOS artifacts');
    expect(workflow).toContain('latest-mac.yml does not reference a macOS .zip update asset');
    expect(workflow).toContain('latest-mac.yml references missing macOS .zip asset');
    expect(workflow).toContain('Verify Windows artifacts');
    expect(workflow).toContain('scripts/validate-windows-package.mjs');
    expect(workflow).toContain('Verify Windows Authenticode state');
    expect(workflow).toContain("$signature.Status -ne 'Valid'");
    expect(workflow).toContain('Configure both WIN_CERT_FILE and WIN_CERT_PASSWORD, or neither.');
    expect(workflow).toContain('unsigned preview build');
    expect(workflow).toContain('Verify standalone Windows Authenticode state');
    expect(workflow).toContain('Windows CLI: Authenticode signature valid');
    expect(workflow).toContain('args+=(--sign-windows)');
    expect(workflow).toContain('Verify Linux artifacts');
  });

  it('no longer mirrors release artifacts to Cloudflare R2', () => {
    expect(workflow).not.toContain('mirror-r2');
    expect(workflow).not.toContain('infra-readiness');
    expect(workflow).not.toContain('R2_ACCESS_KEY_ID');
    expect(workflow).not.toContain('aws s3 cp');
  });

  it('publishes only when every selected platform build succeeded', () => {
    expect(workflow).toContain("!inputs.release_macos || needs['build-macos'].result == 'success'");
    expect(workflow).toContain(
      "!inputs.release_windows || needs['build-windows'].result == 'success'"
    );
    expect(workflow).toContain("!inputs.release_linux || needs['build-linux'].result == 'success'");
    expect(workflow).toContain(
      "!inputs.release_cli || needs['build-cli-package'].result == 'success'"
    );
    expect(workflow).toContain(
      "!inputs.release_cli || needs['build-cli-binaries'].result == 'success'"
    );
  });

  it('allows web-only releases without publishing partial desktop failures', () => {
    expect(workflow).toContain(
      '!inputs.release_macos && !inputs.release_windows && !inputs.release_linux && !inputs.release_cli'
    );
    expect(workflow).toContain("needs.publish.result == 'success'");
  });

  it('runs a release-blocking production audit before any platform build', () => {
    expect(workflow).toMatch(/security-audit:\s*\n\s*name: Security audit \(release-blocking\)/u);
    expect(workflow).toMatch(/Run blocking production audit[\s\S]*?pnpm run check:prod-audit/u);
    expect(workflow).toMatch(
      /Run blocking bundled-dependency audit[\s\S]*?pnpm run check:bundled-audit/u
    );
    expect(workflow).toContain('pnpm --dir license-server audit --prod --audit-level high');
    expect(workflow).toContain('pnpm --dir update-server audit --prod --audit-level high');
    expect(workflow).toContain('pnpm run check:website-audit || failed=1');
    // Every independent audit runs before the step fails, so one red graph
    // cannot hide another.
    expect(workflow).toMatch(
      /Audit independent production graphs\n\s+run: \|\n\s+failed=0\n(?:\s+pnpm [^\n]+ \|\| failed=1\n){3}\s+exit "\$failed"/u
    );
    expect(workflow).toMatch(
      /Run advisory full audit[\s\S]*?pnpm audit --audit-level high[\s\S]*?continue-on-error: true/u
    );
    expect(workflow).not.toContain('pnpm audit --internal');
    expect(workflow).toMatch(
      /Check changelog and release version[\s\S]*?pnpm run changelog:check -- --release-tag "\$\{RELEASE_TAG\}" --from "\$\{RELEASE_TAG\}"/u
    );

    // Every platform build depends on security-audit so a failure aborts the
    // release before any platform runner-minute is spent.
    const inlineDeps =
      workflow.match(/needs:\s*\[\s*prepare-release-tag\s*,\s*security-audit\b[^\]]*\]/gu) ?? [];
    const multiLineDeps =
      workflow.match(/needs:\s*\n\s*-\s*prepare-release-tag\s*\n\s*-\s*security-audit/gu) ?? [];
    expect(inlineDeps.length + multiLineDeps.length).toBeGreaterThanOrEqual(3);
    expect(workflow).toMatch(/deploy-web:[\s\S]*?needs:\s*\[\s*publish\s*,\s*security-audit\s*\]/u);
    expect(workflow).toContain("needs.security-audit.result == 'success'");
  });

  it('runs a release-blocking packaged desktop smoke before uploading the macOS artifact', () => {
    // The packaged smoke proves the produced app boots + runs offline; it sits
    // after the build/sign step and before the artifact upload, with no
    // continue-on-error opt-out, so a failure aborts the release.
    expect(workflow).toContain('Packaged desktop smoke');
    expect(workflow).toMatch(/pnpm run smoke:desktop:packaged/u);
    expect(packageJson.scripts['smoke:desktop:packaged']).toContain('--offline');
    const buildIndex = workflow.indexOf('Build and sign macOS installers');
    const packagedSmokeIndex = workflow.indexOf('Packaged desktop smoke');
    const uploadIndex = workflow.indexOf('Upload macOS artifacts');
    expect(buildIndex).toBeGreaterThan(0);
    expect(packagedSmokeIndex).toBeGreaterThan(buildIndex);
    expect(uploadIndex).toBeGreaterThan(packagedSmokeIndex);

    const stepMatch = workflow.match(
      /- name: Packaged desktop smoke\s*\n([\s\S]*?)(?=\n\s*-\s+name:|$)/u
    );
    expect(stepMatch, 'Packaged desktop smoke step body not found').not.toBeNull();
    expect(stepMatch![1]).not.toMatch(/continue-on-error:\s*true/u);
  });

  it('runs a release-blocking packaged desktop smoke and stages/merges Windows manifests', () => {
    const windowsJob =
      workflow.match(/\n {2}build-windows:[\s\S]*?(?=\n {2}build-linux:)/u)?.[0] ?? '';
    expect(windowsJob).toContain('Packaged desktop smoke');
    expect(windowsJob).toContain('pnpm run smoke:desktop:packaged');
    const winSmokeMatch = windowsJob.match(
      /- name: Packaged desktop smoke\s*\n([\s\S]*?)(?=\n\s*-\s+name:|$)/u
    );
    expect(winSmokeMatch).not.toBeNull();
    expect(winSmokeMatch![1]).not.toMatch(/continue-on-error:\s*true/u);
    expect(windowsJob).toContain('name: windows-${{ matrix.arch }}-packaged-smoke');
    expect(windowsJob).toContain('name: windows-${{ matrix.arch }}-artifacts');
    expect(windowsJob).toContain('stage-windows-update-manifest.mjs');

    const mergeIndex = publishJob.indexOf('scripts/merge-windows-update-manifests.mjs');
    const prepareIndex = publishJob.indexOf('scripts/prepare-release-payload.mjs');
    expect(mergeIndex).toBeGreaterThan(0);
    expect(prepareIndex).toBeGreaterThan(mergeIndex);
  });

  it('deploys the web bundle from the validated release tag ref', () => {
    expect(existsSync(DEPLOY_WEB_WORKFLOW_PATH)).toBe(true);
    expect(workflow).toMatch(
      /uses:\s*\.\/\.github\/workflows\/deploy-web\.yml[\s\S]*?with:[\s\S]*?ref:\s*refs\/tags\/\$\{\{\s*inputs\.release_tag\s*\}\}/u
    );
    expect(deployWebWorkflow).toMatch(
      /workflow_call:[\s\S]*?inputs:[\s\S]*?ref:[\s\S]*?default:\s*refs\/heads\/main/u
    );
    expect(deployWebWorkflow).toMatch(
      /uses:\s*actions\/checkout@[0-9a-f]{40}[^\n]*[\s\S]*?ref:\s*\$\{\{\s*inputs\.ref\s*\}\}/u
    );
  });
});
