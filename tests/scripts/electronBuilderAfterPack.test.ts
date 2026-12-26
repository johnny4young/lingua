import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error -- plain ESM build script without type declarations
import afterPack from '../../scripts/electron-builder-after-pack.mjs';
import { createPeBinaryFixture } from './peFixture';

let appOutDir: string;
const context = (platform: string, arch = 3) => ({
  electronPlatformName: platform,
  arch,
  appOutDir,
  packager: { appInfo: { productFilename: 'Lingua' } },
});

async function writePe(filePath: string, arch: 'x64' | 'arm64' | 'unknown') {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, createPeBinaryFixture(arch));
}

async function createWindowsTree(
  arch: 'x64' | 'arm64',
  options: {
    buildReleaseConptyArch?: 'x64' | 'arm64';
    buildReleaseAddonArch?: 'x64' | 'arm64';
  } = {}
) {
  const resources = path.join(appOutDir, 'resources');
  const unpacked = path.join(resources, 'app.asar.unpacked', 'node_modules');
  const duckdbDir = path.join(unpacked, '@duckdb', `node-bindings-win32-${arch}`);
  await writePe(path.join(duckdbDir, 'duckdb.node'), arch);
  await writePe(path.join(duckdbDir, 'duckdb.dll'), arch);
  await writePe(path.join(resources, 'ripgrep', 'rg.exe'), arch);

  const prebuildDir = path.join(unpacked, 'node-pty', 'prebuilds', `win32-${arch}`);
  for (const addon of ['conpty.node', 'conpty_console_list.node', 'pty.node']) {
    await writePe(path.join(prebuildDir, addon), arch);
  }
  for (const helper of ['conpty.dll', 'OpenConsole.exe']) {
    await writePe(path.join(prebuildDir, 'conpty', helper), arch);
  }

  if (options.buildReleaseConptyArch) {
    const releaseConptyDir = path.join(unpacked, 'node-pty', 'build', 'Release', 'conpty');
    for (const helper of ['conpty.dll', 'OpenConsole.exe']) {
      await writePe(path.join(releaseConptyDir, helper), options.buildReleaseConptyArch);
    }
  }

  if (options.buildReleaseAddonArch) {
    await writePe(
      path.join(unpacked, 'node-pty', 'build', 'Release', 'conpty.node'),
      options.buildReleaseAddonArch
    );
  }

  return { resources, unpacked, duckdbDir, prebuildDir };
}

beforeEach(async () => {
  appOutDir = await mkdtemp(path.join(os.tmpdir(), 'lingua-after-pack-'));
});

afterEach(async () => {
  await rm(appOutDir, { recursive: true, force: true });
});

describe('electron-builder afterPack', () => {
  it('leaves other platforms alone', async () => {
    await expect(afterPack(context('linux', 1))).resolves.toBeUndefined();
  });

  it('fails a macOS build whose app lost the DuckDB binding', async () => {
    await expect(afterPack(context('darwin', 3))).rejects.toThrow(
      /DuckDB binding missing from the packaged app: .*Lingua\.app\/Contents\/Resources\/app\.asar\.unpacked\/node_modules\/@duckdb\/node-bindings-darwin-arm64\/libduckdb\.dylib/
    );
  });

  it('refuses an architecture it cannot thin to', async () => {
    await expect(afterPack(context('darwin', 4))).rejects.toThrow(
      /No lipo architecture for electron-builder arch 4/
    );
  });

  it('accepts matching Windows x64 and arm64 native trees', async () => {
    await createWindowsTree('x64');
    await expect(afterPack(context('win32', 1))).resolves.toBeUndefined();

    await rm(appOutDir, { recursive: true, force: true });
    await mkdir(appOutDir, { recursive: true });
    await createWindowsTree('arm64');
    await expect(afterPack(context('win32', 3))).resolves.toBeUndefined();
  });

  it('still validates prebuilt node-pty addons when build/Release only contains conpty helpers', async () => {
    const { prebuildDir } = await createWindowsTree('arm64', { buildReleaseConptyArch: 'arm64' });
    await expect(afterPack(context('win32', 3))).resolves.toBeUndefined();

    await writePe(path.join(prebuildDir, 'pty.node'), 'x64');
    await expect(afterPack(context('win32', 3))).rejects.toThrow(
      /pty\.node.*targets x64, expected arm64/u
    );
  });

  it('validates ConPTY helpers relative to resolved conpty.node instead of build/Release/conpty/', async () => {
    await createWindowsTree('arm64', { buildReleaseConptyArch: 'x64' });
    await expect(afterPack(context('win32', 3))).resolves.toBeUndefined();

    await rm(appOutDir, { recursive: true, force: true });
    await mkdir(appOutDir, { recursive: true });
    const { prebuildDir } = await createWindowsTree('arm64', { buildReleaseConptyArch: 'arm64' });

    await writePe(path.join(prebuildDir, 'conpty', 'conpty.dll'), 'x64');
    await expect(afterPack(context('win32', 3))).rejects.toThrow(
      /conpty\.dll.*targets x64, expected arm64/u
    );

    await writePe(path.join(prebuildDir, 'conpty', 'conpty.dll'), 'arm64');
    await unlink(path.join(prebuildDir, 'conpty', 'OpenConsole.exe'));
    await expect(afterPack(context('win32', 3))).rejects.toThrow(/OpenConsole\.exe/u);
  });

  it('rejects cross-arch contamination in node-pty build/Release', async () => {
    await createWindowsTree('arm64', { buildReleaseAddonArch: 'x64' });
    await expect(afterPack(context('win32', 3))).rejects.toThrow(
      /conpty\.node.*targets x64, expected arm64/u
    );
  });

  it('rejects missing or wrong-arch DuckDB dll/node or ripgrep binaries on Windows', async () => {
    const { duckdbDir, resources } = await createWindowsTree('arm64');

    await writePe(path.join(duckdbDir, 'duckdb.dll'), 'x64');
    await expect(afterPack(context('win32', 3))).rejects.toThrow(
      /duckdb\.dll.*targets x64, expected arm64/u
    );

    await writePe(path.join(duckdbDir, 'duckdb.dll'), 'arm64');
    await unlink(path.join(duckdbDir, 'duckdb.node'));
    await expect(afterPack(context('win32', 3))).rejects.toThrow(/duckdb\.node/u);

    await writePe(path.join(duckdbDir, 'duckdb.node'), 'arm64');
    await writePe(path.join(resources, 'ripgrep', 'rg.exe'), 'x64');
    await expect(afterPack(context('win32', 3))).rejects.toThrow(
      /rg\.exe.*targets x64, expected arm64/u
    );
  });

  it('refuses unsupported Windows architectures', async () => {
    await expect(afterPack(context('win32', 4))).rejects.toThrow(/Unsupported Windows.*arch 4/u);
  });
});
