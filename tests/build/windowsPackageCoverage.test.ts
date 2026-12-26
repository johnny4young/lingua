import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { resolveMakeDesktopArgs } from '../../scripts/make-desktop.mjs';
import { resolveMakeDesktopWinArgs } from '../../scripts/make-desktop-win.mjs';

const BUILDER_CONFIG_PATH = resolve(__dirname, '../../electron-builder.yml');
const PACKAGE_JSON_PATH = resolve(__dirname, '../../package.json');
const RELEASE_WORKFLOW_PATH = resolve(__dirname, '../../.github/workflows/release.yml');
const require = createRequire(import.meta.url);

interface WindowsTargetEntry {
  target: string;
  arch?: string[];
}

interface BuilderConfig {
  win?: {
    target?: (string | WindowsTargetEntry)[];
  };
  nsis?: {
    oneClick?: boolean;
    perMachine?: boolean;
    buildUniversalInstaller?: boolean;
  };
  artifactName?: string;
}

interface ElectronBuilderNormalized {
  targets: Map<unknown, Map<number, string[]>>;
}

interface AppBuilderTargetFactory {
  computeArchToTargetNamesMap: (
    raw: Map<number, string[]>,
    packager: {
      platformSpecificBuildOptions: { target: WindowsTargetEntry[] };
      defaultTarget: string[];
    },
    platform: unknown
  ) => Map<number, string[]>;
}

const config = load(readFileSync(BUILDER_CONFIG_PATH, 'utf-8')) as BuilderConfig;
const releaseWorkflow = readFileSync(RELEASE_WORKFLOW_PATH, 'utf-8');

describe('Windows package coverage', () => {
  it('targets per-arch x64 and arm64 NSIS installers without a universal wrapper', () => {
    const targets = config.win?.target ?? [];
    expect(targets).toHaveLength(1);
    expect(targets[0]).toEqual({ target: 'nsis', arch: ['x64', 'arm64'] });
    expect(config.nsis?.buildUniversalInstaller).toBe(false);
  });

  it('keeps the installer compatible with per-user silent updates', () => {
    expect(config.nsis).toMatchObject({
      oneClick: true,
      perMachine: false,
      buildUniversalInstaller: false,
    });
  });

  it('keeps the architecture in the published filename', () => {
    expect(config.artifactName).toContain('${arch}');
  });

  it('resolves --win nsis:<arch> to strictly one architecture in electron-builder', () => {
    const { Arch, Platform } = require('electron-builder') as {
      Arch: { x64: number; arm64: number };
      Platform: { WINDOWS: unknown };
    };
    const { normalizeOptions } = require('electron-builder/out/builder.js') as {
      normalizeOptions: (args: Record<string, unknown>) => ElectronBuilderNormalized;
    };
    // Resolve targetFactory through electron-builder's own dependency graph so
    // this test does not import an unlisted transitive package directly.
    const builderRequire = createRequire(require.resolve('electron-builder/package.json'));
    const targetFactorySpecifier = ['app-builder-lib', 'out', 'targets', 'targetFactory.js'].join(
      '/'
    );
    const { computeArchToTargetNamesMap } = builderRequire(
      targetFactorySpecifier
    ) as AppBuilderTargetFactory;

    const packager = {
      platformSpecificBuildOptions: {
        target: [{ target: 'nsis', arch: ['x64', 'arm64'] }],
      },
      defaultTarget: ['nsis'],
    };

    const x64Raw = normalizeOptions({ win: ['nsis:x64'] }).targets.get(Platform.WINDOWS)!;
    const x64Map = computeArchToTargetNamesMap(x64Raw, packager, Platform.WINDOWS);
    expect([...x64Map.entries()]).toEqual([[Arch.x64, ['nsis']]]);

    const arm64Raw = normalizeOptions({ win: ['nsis:arm64'] }).targets.get(Platform.WINDOWS)!;
    const arm64Map = computeArchToTargetNamesMap(arm64Raw, packager, Platform.WINDOWS);
    expect([...arm64Map.entries()]).toEqual([[Arch.arm64, ['nsis']]]);
  });

  it('resolves local Windows build arguments per architecture and rejects invalid values', () => {
    expect(resolveMakeDesktopWinArgs([], 'x64')).toEqual({
      arch: 'x64',
      args: [
        '--win',
        'nsis:x64',
        '--publish',
        'never',
        '-c.extraMetadata.linguaBuildChannel=local',
        '-c.appId=com.lingua.app.local',
      ],
    });
    expect(resolveMakeDesktopWinArgs(['--arch', 'arm64'], 'x64')).toEqual({
      arch: 'arm64',
      args: [
        '--win',
        'nsis:arm64',
        '--publish',
        'never',
        '-c.extraMetadata.linguaBuildChannel=local',
        '-c.appId=com.lingua.app.local',
      ],
    });
    expect(resolveMakeDesktopWinArgs(['--', '--arch=x64'], 'arm64').arch).toBe('x64');
    expect(() => resolveMakeDesktopWinArgs(['--arch', 'ia32'], 'x64')).toThrow(
      /Unsupported Windows architecture/u
    );
  });

  it('routes make:desktop through single-arch Windows nsis:<arch> on win32 and leaves macOS/Linux args untouched', () => {
    const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, 'utf-8')) as {
      scripts?: Record<string, string>;
    };
    expect(pkg.scripts?.['make:desktop']).toBe(
      'pnpm run build:desktop-bundles && node ./scripts/make-desktop.mjs'
    );

    expect(resolveMakeDesktopArgs([], { platform: 'win32', arch: 'x64' })).toEqual([
      '--win',
      'nsis:x64',
      '--publish',
      'never',
      '-c.extraMetadata.linguaBuildChannel=local',
      '-c.appId=com.lingua.app.local',
    ]);
    expect(resolveMakeDesktopArgs([], { platform: 'win32', arch: 'arm64' })).toEqual([
      '--win',
      'nsis:arm64',
      '--publish',
      'never',
      '-c.extraMetadata.linguaBuildChannel=local',
      '-c.appId=com.lingua.app.local',
    ]);
    expect(resolveMakeDesktopArgs(['--arch', 'arm64'], { platform: 'win32', arch: 'x64' })).toEqual(
      [
        '--win',
        'nsis:arm64',
        '--publish',
        'never',
        '-c.extraMetadata.linguaBuildChannel=local',
        '-c.appId=com.lingua.app.local',
      ]
    );
    expect(resolveMakeDesktopArgs([], { platform: 'darwin', arch: 'arm64' })).toEqual([
      '--publish',
      'never',
      '-c.extraMetadata.linguaBuildChannel=local',
      '-c.appId=com.lingua.app.local',
    ]);
    expect(resolveMakeDesktopArgs(['--', '--x64'], { platform: 'linux', arch: 'x64' })).toEqual([
      '--publish',
      'never',
      '-c.extraMetadata.linguaBuildChannel=local',
      '-c.appId=com.lingua.app.local',
      '--x64',
    ]);
    expect(resolveMakeDesktopArgs(['--dir'], { platform: 'win32', arch: 'x64' })).toEqual([
      '--publish',
      'never',
      '-c.extraMetadata.linguaBuildChannel=local',
      '-c.appId=com.lingua.app.local',
      '--dir',
      '--x64',
    ]);
    expect(
      resolveMakeDesktopArgs(['--arch', 'arm64', '--dir'], { platform: 'win32', arch: 'x64' })
    ).toEqual([
      '--publish',
      'never',
      '-c.extraMetadata.linguaBuildChannel=local',
      '-c.appId=com.lingua.app.local',
      '--dir',
      '--arm64',
    ]);
    expect(
      resolveMakeDesktopArgs(['--', '--config', 'custom.yml'], { platform: 'win32', arch: 'x64' })
    ).toEqual([
      '--win',
      'nsis:x64',
      '--publish',
      'never',
      '-c.extraMetadata.linguaBuildChannel=local',
      '-c.appId=com.lingua.app.local',
      '--config',
      'custom.yml',
    ]);
    expect(resolveMakeDesktopWinArgs(['-c.compression=store'], 'x64').args).toEqual([
      '--win',
      'nsis:x64',
      '--publish',
      'never',
      '-c.extraMetadata.linguaBuildChannel=local',
      '-c.appId=com.lingua.app.local',
      '-c.compression=store',
    ]);
    expect(resolveMakeDesktopArgs(['--', '--mac'], { platform: 'win32', arch: 'x64' })).toEqual([
      '--publish',
      'never',
      '-c.extraMetadata.linguaBuildChannel=local',
      '-c.appId=com.lingua.app.local',
      '--mac',
    ]);
    expect(resolveMakeDesktopArgs(['-ml'], { platform: 'win32', arch: 'x64' })).toEqual([
      '--publish',
      'never',
      '-c.extraMetadata.linguaBuildChannel=local',
      '-c.appId=com.lingua.app.local',
      '-ml',
    ]);
    expect(resolveMakeDesktopArgs(['--', '--x64'], { platform: 'win32', arch: 'arm64' })).toEqual([
      '--win',
      'nsis:x64',
      '--publish',
      'never',
      '-c.extraMetadata.linguaBuildChannel=local',
      '-c.appId=com.lingua.app.local',
    ]);
    expect(
      resolveMakeDesktopArgs(['--', '--win', '--x64'], { platform: 'win32', arch: 'arm64' })
    ).toEqual([
      '--win',
      'nsis:x64',
      '--publish',
      'never',
      '-c.extraMetadata.linguaBuildChannel=local',
      '-c.appId=com.lingua.app.local',
    ]);
    expect(
      resolveMakeDesktopArgs(['--arch', 'arm64', '--win', 'portable'], {
        platform: 'win32',
        arch: 'x64',
      })
    ).toEqual([
      '--publish',
      'never',
      '-c.extraMetadata.linguaBuildChannel=local',
      '-c.appId=com.lingua.app.local',
      '--win',
      'portable',
      '--arm64',
    ]);
  });

  it('resolves every Windows make:desktop CLI combination to exact single-arch targets in electron-builder', () => {
    const { Arch, Platform } = require('electron-builder') as {
      Arch: { x64: number; arm64: number };
      Platform: { WINDOWS: unknown; current: () => unknown };
    };
    const { normalizeOptions, configureBuildCommand } =
      require('electron-builder/out/builder.js') as {
        normalizeOptions: (args: Record<string, unknown>) => ElectronBuilderNormalized;
        configureBuildCommand: (y: unknown) => { parseSync: () => Record<string, unknown> };
      };
    const builderRequire = createRequire(require.resolve('electron-builder/package.json'));
    const yargs = builderRequire('yargs') as (argv: string[]) => unknown;
    const targetFactorySpecifier = ['app-builder-lib', 'out', 'targets', 'targetFactory.js'].join(
      '/'
    );
    const { computeArchToTargetNamesMap } = builderRequire(
      targetFactorySpecifier
    ) as AppBuilderTargetFactory;

    const packager = {
      platformSpecificBuildOptions: {
        target: [{ target: 'nsis', arch: ['x64', 'arm64'] }],
      },
      defaultTarget: ['nsis'],
    };

    const originalCurrent = Platform.current;
    Platform.current = () => Platform.WINDOWS;
    try {
      const resolveTargets = (argv: string[], arch: 'x64' | 'arm64') => {
        const cliArgs = resolveMakeDesktopArgs(argv, { platform: 'win32', arch });
        const parsed = configureBuildCommand(yargs(cliArgs)).parseSync();
        const norm = normalizeOptions(parsed);
        const result: Record<string, Array<[number, string[]]>> = {};
        for (const [platform, raw] of norm.targets.entries()) {
          const p = platform as { name: string };
          result[p.name] =
            platform === Platform.WINDOWS
              ? [...computeArchToTargetNamesMap(raw, packager, Platform.WINDOWS).entries()]
              : [...raw.entries()];
        }
        return result;
      };

      expect(resolveTargets([], 'x64')).toEqual({ windows: [[Arch.x64, ['nsis']]] });
      expect(resolveTargets(['--dir'], 'x64')).toEqual({ windows: [[Arch.x64, ['dir']]] });
      expect(resolveTargets(['--arch', 'arm64', '--dir'], 'x64')).toEqual({
        windows: [[Arch.arm64, ['dir']]],
      });
      expect(resolveTargets(['--x64'], 'arm64')).toEqual({ windows: [[Arch.x64, ['nsis']]] });
      expect(resolveTargets(['--arm64'], 'x64')).toEqual({ windows: [[Arch.arm64, ['nsis']]] });
      expect(resolveTargets(['--win', '--x64'], 'arm64')).toEqual({
        windows: [[Arch.x64, ['nsis']]],
      });
      expect(resolveTargets(['--arch', 'arm64', '--win', 'portable'], 'x64')).toEqual({
        windows: [[Arch.arm64, ['portable']]],
      });
      expect(resolveTargets(['-ml'], 'x64')).toEqual({ mac: [], linux: [] });
    } finally {
      Platform.current = originalCurrent;
    }
  });

  it('builds and merges Windows x64 and arm64 legs on native runners in release.yml', () => {
    const buildWindows =
      releaseWorkflow.match(/\n {2}build-windows:[\s\S]*?(?=\n {2}build-linux:)/u)?.[0] ?? '';
    const publishJob =
      releaseWorkflow.match(/\n {2}publish:[\s\S]*?(?=\n {2}deploy-web:)/u)?.[0] ?? '';

    expect(buildWindows).toContain('runner: windows-latest');
    expect(buildWindows).toContain('arch: x64');
    expect(buildWindows).toContain('runner: windows-11-arm');
    expect(buildWindows).toContain('arch: arm64');
    expect(buildWindows).toContain('architecture: ${{ matrix.arch }}');
    expect(buildWindows).toContain(
      'pnpm exec electron-builder --win nsis:${{ matrix.arch }} --publish never'
    );
    expect(buildWindows).toContain('pnpm run smoke:desktop:packaged');
    expect(buildWindows).toContain(
      'stage-windows-update-manifest.mjs --root out-builder --arch ${{ matrix.arch }}'
    );

    const mergeIndex = publishJob.indexOf('scripts/merge-windows-update-manifests.mjs');
    const prepareIndex = publishJob.indexOf('scripts/prepare-release-payload.mjs');
    expect(mergeIndex).toBeGreaterThan(0);
    expect(prepareIndex).toBeGreaterThan(mergeIndex);
  });
});
