import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { stageWindowsUpdateManifest } from '../../scripts/stage-windows-update-manifest.mjs';
import {
  mergeWindowsUpdateManifestData,
  mergeWindowsUpdateManifests,
  serializeWindowsUpdateManifestYaml,
} from '../../scripts/lib/windowsUpdateManifest.mjs';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(__dirname, '../..');
const roots: string[] = [];

async function makeTempRoot() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lingua-win-manifest-'));
  roots.push(root);
  return root;
}

async function stageLeg(
  outDir: string,
  arch: 'x64' | 'arm64',
  options: {
    version?: string;
    releaseDate?: string;
    blockMapSize?: number;
  } = {}
) {
  const version = options.version ?? '2.9.0';
  const installer = `Lingua-${version}-win-${arch}.exe`;
  const sha512 = `${arch === 'x64' ? 'x64' : 'arm64'}Hash==`;
  const size = arch === 'x64' ? 169061704 : 164000000;
  const releaseDate =
    options.releaseDate ??
    (arch === 'x64' ? '2026-12-26T10:00:00.000Z' : '2026-12-26T10:05:00.000Z');
  const blockMapLine =
    options.blockMapSize === undefined ? '' : `\n    blockMapSize: ${options.blockMapSize}`;

  const legRoot = await makeTempRoot();
  await writeFile(
    path.join(legRoot, 'latest.yml'),
    [
      `version: ${version}`,
      'files:',
      `  - url: ${installer}`,
      `    sha512: ${sha512}`,
      `    size: ${size}${blockMapLine}`,
      `path: ${installer}`,
      `sha512: ${sha512}`,
      `releaseDate: '${releaseDate}'`,
      '',
    ].join('\n'),
    'utf8'
  );
  const stagedPath = await stageWindowsUpdateManifest(legRoot, arch);
  const stagedJson = await readFile(stagedPath, 'utf8');

  await mkdir(path.join(outDir, 'win-manifests'), { recursive: true });
  await writeFile(
    path.join(outDir, 'win-manifests', `latest-win-${arch}.json`),
    stagedJson,
    'utf8'
  );
  await writeFile(path.join(outDir, installer), `installer-${arch}`);
  await writeFile(path.join(outDir, `${installer}.blockmap`), `blockmap-${arch}`);
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('Windows update manifest staging and zero-dependency merge', () => {
  it('stages both legs and merges them into canonical latest.yml with x64 first and blockMapSize preserved', async () => {
    const outDir = await makeTempRoot();
    await stageLeg(outDir, 'x64', { blockMapSize: 177731 });
    await stageLeg(outDir, 'arm64', { blockMapSize: 173210 });

    const { manifestPath, manifest } = await mergeWindowsUpdateManifests(outDir);
    expect(manifestPath).toBe(path.join(outDir, 'latest.yml'));
    expect(manifest.version).toBe('2.9.0');
    expect(manifest.path).toBe('Lingua-2.9.0-win-x64.exe');
    expect(manifest.sha512).toBe('x64Hash==');
    expect(manifest.releaseDate).toBe('2026-12-26T10:05:00.000Z');
    expect(manifest.files.map((file) => file.url)).toEqual([
      'Lingua-2.9.0-win-x64.exe',
      'Lingua-2.9.0-win-arm64.exe',
    ]);
    expect(manifest.files.map((file) => file.blockMapSize)).toEqual([177731, 173210]);

    // The staging directory is removed so it never leaks into the release payload.
    await expect(stat(path.join(outDir, 'win-manifests'))).rejects.toThrow();

    // Class-level electron-updater verification: parseUpdateInfo + resolveFiles + findFile.
    const { parseUpdateInfo, resolveFiles, findFile } =
      require('electron-updater/out/providers/Provider.js') as {
        parseUpdateInfo: (raw: string, channelFile: string, url: string) => Record<string, unknown>;
        resolveFiles: (
          info: Record<string, unknown>,
          baseUrl: URL
        ) => Array<{ url: URL; info: { url: string; blockMapSize?: number } }>;
        findFile: (
          files: Array<{ url: URL; info: { url: string; blockMapSize?: number } }>,
          ext: string
        ) => { url: URL; info: { url: string; blockMapSize?: number } };
      };

    const rawYaml = await readFile(manifestPath, 'utf8');
    const parsed = parseUpdateInfo(rawYaml, 'latest.yml', 'https://example.test/latest.yml');
    expect(typeof parsed.releaseDate).toBe('string');
    expect(parsed.releaseDate).toBe('2026-12-26T10:05:00.000Z');
    const resolved = resolveFiles(
      parsed,
      new URL('https://example.test/releases/download/v2.9.0/')
    );

    const originalArch = process.arch;
    try {
      Object.defineProperty(process, 'arch', { value: 'x64', configurable: true });
      expect(findFile(resolved, 'exe').info.url).toBe('Lingua-2.9.0-win-x64.exe');
      expect(findFile(resolved, 'exe').info.blockMapSize).toBe(177731);

      Object.defineProperty(process, 'arch', { value: 'arm64', configurable: true });
      expect(findFile(resolved, 'exe').info.url).toBe('Lingua-2.9.0-win-arm64.exe');
      expect(findFile(resolved, 'exe').info.blockMapSize).toBe(173210);
    } finally {
      Object.defineProperty(process, 'arch', { value: originalArch, configurable: true });
    }
  });

  it('rejects missing architecture, version mismatch, duplicate URLs, or missing installer/blockmap files', async () => {
    const missingArchDir = await makeTempRoot();
    await stageLeg(missingArchDir, 'x64');
    await expect(mergeWindowsUpdateManifests(missingArchDir)).rejects.toThrow(
      /latest-win-arm64\.json/u
    );

    const mismatchDir = await makeTempRoot();
    await stageLeg(mismatchDir, 'x64', { version: '2.9.0' });
    await stageLeg(mismatchDir, 'arm64', { version: '2.9.1' });
    await expect(mergeWindowsUpdateManifests(mismatchDir)).rejects.toThrow(/version mismatch/iu);

    const missingBlockmapDir = await makeTempRoot();
    await stageLeg(missingBlockmapDir, 'x64');
    await stageLeg(missingBlockmapDir, 'arm64');
    await rm(path.join(missingBlockmapDir, 'Lingua-2.9.0-win-arm64.exe.blockmap'));
    await expect(mergeWindowsUpdateManifests(missingBlockmapDir)).rejects.toThrow(/blockmap/iu);

    expect(() =>
      mergeWindowsUpdateManifestData({
        x64: {
          arch: 'x64',
          version: '2.9.0',
          path: 'Lingua-2.9.0-win-x64.exe',
          sha512: 'a',
          releaseDate: '2026-12-26T10:00:00.000Z',
          files: [{ url: 'Lingua-2.9.0-win-x64.exe', sha512: 'a', size: 10 }],
        },
        arm64: {
          arch: 'arm64',
          version: '2.9.0',
          path: 'Lingua-2.9.0-win-arm64.exe',
          sha512: 'b',
          releaseDate: '2026-12-26T10:00:00.000Z',
          files: [
            { url: 'Lingua-2.9.0-win-arm64.exe', sha512: 'b', size: 10 },
            { url: 'Lingua-2.9.0-win-arm64.exe', sha512: 'b', size: 10 },
          ],
        },
      })
    ).toThrow(/duplicate/iu);
  });

  it('rejects stray cross-arch entries and primary path or sha512 mismatches when staging and merging', async () => {
    const strayRoot = await makeTempRoot();
    await writeFile(
      path.join(strayRoot, 'latest.yml'),
      [
        'version: 2.9.0',
        'files:',
        '  - url: Lingua-2.9.0-win-arm64.exe',
        '    sha512: arm64Hash==',
        '    size: 164000000',
        '  - url: Lingua-2.9.0-win-x64.exe',
        '    sha512: x64Hash==',
        '    size: 169061704',
        'path: Lingua-2.9.0-win-arm64.exe',
        'sha512: arm64Hash==',
        "releaseDate: '2026-12-26T10:05:00.000Z'",
        '',
      ].join('\n'),
      'utf8'
    );
    await expect(stageWindowsUpdateManifest(strayRoot, 'arm64')).rejects.toThrow(
      /does not match target arch arm64/iu
    );

    const mismatchedShaRoot = await makeTempRoot();
    await writeFile(
      path.join(mismatchedShaRoot, 'latest.yml'),
      [
        'version: 2.9.0',
        'files:',
        '  - url: Lingua-2.9.0-win-x64.exe',
        '    sha512: fileHash==',
        '    size: 169061704',
        'path: Lingua-2.9.0-win-x64.exe',
        'sha512: differentHash==',
        "releaseDate: '2026-12-26T10:00:00.000Z'",
        '',
      ].join('\n'),
      'utf8'
    );
    await expect(stageWindowsUpdateManifest(mismatchedShaRoot, 'x64')).rejects.toThrow(
      /must match an entry in files\[\]/iu
    );

    const mismatchedPathRoot = await makeTempRoot();
    await writeFile(
      path.join(mismatchedPathRoot, 'latest.yml'),
      [
        'version: 2.9.0',
        'files:',
        '  - url: Lingua-2.9.0-win-x64.exe',
        '    sha512: fileHash==',
        '    size: 169061704',
        'path: Lingua-2.9.0-windows-x64.exe',
        'sha512: fileHash==',
        "releaseDate: '2026-12-26T10:00:00.000Z'",
        '',
      ].join('\n'),
      'utf8'
    );
    await expect(stageWindowsUpdateManifest(mismatchedPathRoot, 'x64')).rejects.toThrow(
      /must match an entry in files\[\]/iu
    );

    const validX64 = {
      arch: 'x64',
      version: '2.9.0',
      path: 'Lingua-2.9.0-win-x64.exe',
      sha512: 'a',
      releaseDate: '2026-12-26T10:00:00.000Z',
      files: [{ url: 'Lingua-2.9.0-win-x64.exe', sha512: 'a', size: 10 }],
    };

    expect(() =>
      mergeWindowsUpdateManifestData({
        x64: validX64,
        arm64: {
          arch: 'arm64',
          version: '2.9.0',
          path: 'Lingua-2.9.0-win-arm64.exe',
          sha512: 'b',
          releaseDate: '2026-12-26T10:00:00.000Z',
          files: [
            { url: 'Lingua-2.9.0-win-arm64.exe', sha512: 'b', size: 10 },
            { url: 'Lingua-2.9.0-win-x64.exe', sha512: 'a', size: 10 },
          ],
        },
      })
    ).toThrow(/does not match arm64/iu);

    expect(() =>
      mergeWindowsUpdateManifestData({
        x64: validX64,
        arm64: {
          arch: 'arm64',
          version: '2.9.0',
          path: 'Lingua-2.9.0-win-arm64.exe',
          sha512: 'wrong',
          releaseDate: '2026-12-26T10:00:00.000Z',
          files: [{ url: 'Lingua-2.9.0-win-arm64.exe', sha512: 'b', size: 10 }],
        },
      })
    ).toThrow(/must match an entry in files\[\]/iu);
  });

  it('quotes releaseDate and string scalars in serialized YAML', () => {
    const yaml = serializeWindowsUpdateManifestYaml({
      version: '2.9.0',
      path: 'Lingua-2.9.0-win-x64.exe',
      sha512: 'abc==',
      releaseDate: '2026-12-26T10:05:00.000Z',
      files: [{ url: 'Lingua-2.9.0-win-x64.exe', sha512: 'abc==', size: 42 }],
    });
    expect(yaml).toContain('releaseDate: "2026-12-26T10:05:00.000Z"');
    expect(yaml).not.toContain('blockMapSize:');
  });

  it('imports only node:* built-ins in publish-time merge scripts', async () => {
    for (const relPath of [
      'scripts/merge-windows-update-manifests.mjs',
      'scripts/lib/windowsUpdateManifest.mjs',
    ]) {
      const source = await readFile(path.join(repoRoot, relPath), 'utf8');
      const specifiers = [...source.matchAll(/\bfrom\s+['"]([^'"]+)['"]/gu)].map((m) => m[1]!);
      for (const specifier of specifiers) {
        const allowed = specifier.startsWith('node:') || specifier.startsWith('./');
        expect(allowed, `${relPath} must not import third-party module "${specifier}"`).toBe(true);
      }
    }
  });
});
