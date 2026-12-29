import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '../..');
const rootRequire = createRequire(resolve(ROOT, 'package.json'));

interface BuilderConfig {
  electronVersion?: string;
}

interface PnpmLock {
  importers: Record<string, { devDependencies?: Record<string, { version: string }> }>;
  packages?: Record<string, unknown>;
}

// pnpm lockfile v9 appends resolved peer suffixes such as "(supports-color@10.2.2)"
// to importer versions; electron-builder expects the bare release version.
function stripPnpmPeerSuffix(version: string): string {
  const peerStart = version.indexOf('(');
  return peerStart === -1 ? version : version.slice(0, peerStart);
}

describe('packaged Electron version', () => {
  // electron-builder downloads the pinned release, so a bump that only touches
  // package.json ships an Electron the repo no longer tests.
  it('pins electron-builder to the Electron the lockfile resolves', () => {
    const builder = load(
      readFileSync(resolve(ROOT, 'electron-builder.yml'), 'utf-8')
    ) as BuilderConfig;
    const lock = load(readFileSync(resolve(ROOT, 'pnpm-lock.yaml'), 'utf-8')) as PnpmLock;
    const rawResolved = lock.importers['.']?.devDependencies?.electron?.version;

    expect(rawResolved, 'pnpm-lock.yaml has no root electron devDependency').toBeDefined();
    const resolved = stripPnpmPeerSuffix(rawResolved!);
    expect(
      Object.hasOwn(lock.packages ?? {}, `electron@${resolved}`),
      `pnpm-lock.yaml packages has no electron@${resolved} (from ${rawResolved})`
    ).toBe(true);
    expect(
      builder.electronVersion,
      `set electronVersion in electron-builder.yml to ${resolved}`
    ).toBe(resolved);
  });

  // Packaging rebuilds native addons through @electron/rebuild -> node-abi.
  // Verify the resolved node-abi knows the pinned Electron release's ABI so
  // major bumps fail here instead of inside release packaging.
  it('resolves an ABI for the pinned Electron version via node-abi', () => {
    const builder = load(
      readFileSync(resolve(ROOT, 'electron-builder.yml'), 'utf-8')
    ) as BuilderConfig;
    const electronVersion = builder.electronVersion;
    expect(electronVersion).toBeDefined();

    const builderRequire = createRequire(rootRequire.resolve('app-builder-lib/package.json'));
    const rebuildRequire = createRequire(builderRequire.resolve('@electron/rebuild'));
    const nodeAbi = rebuildRequire('node-abi') as {
      getAbi: (target: string, runtime: 'node' | 'electron') => string;
    };

    expect(nodeAbi.getAbi(electronVersion!, 'electron')).toMatch(/^\d+$/u);
  });
});
