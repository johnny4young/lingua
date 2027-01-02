/**
 * electron-builder afterPack hook.
 * - macOS: verifies DuckDB's binding slice matches the target architecture,
 *   thins a universal libduckdb if present, and strips local symbols before signing.
 * - Windows: verifies DuckDB, ripgrep, and unpacked node-pty PE binaries exist
 *   and match the packaged architecture before Authenticode signing.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { readPeMachine } from './lib/peArchitecture.mjs';

// electron-builder's Arch enum: lipo's slice name and Node's arch name.
const ARCHES = { 1: { lipo: 'x86_64', node: 'x64' }, 3: { lipo: 'arm64', node: 'arm64' } };

const NODE_PTY_ADDONS = ['conpty.node', 'conpty_console_list.node', 'pty.node'];
const NODE_PTY_CONPTY_HELPERS = ['conpty.dll', 'OpenConsole.exe'];

async function assertWindowsPeBinary(filePath, expectedArch, label) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing packaged Windows ${label}: ${filePath}`);
  }
  const actualArch = await readPeMachine(filePath);
  if (actualArch !== expectedArch) {
    throw new Error(
      `Packaged Windows ${label} ${filePath} targets ${actualArch}, expected ${expectedArch}`
    );
  }
}

async function verifyWindowsPack(context) {
  const arch = ARCHES[context.arch];
  if (!arch) {
    throw new Error(`Unsupported Windows electron-builder arch ${context.arch}`);
  }

  const expectedArch = arch.node;
  const resourcesDir = path.join(context.appOutDir, 'resources');
  const unpackedNodeModules = path.join(resourcesDir, 'app.asar.unpacked', 'node_modules');
  const duckdbDir = path.join(unpackedNodeModules, '@duckdb', `node-bindings-win32-${expectedArch}`);

  // duckdb.node dynamically loads duckdb.dll from its own folder; missing or
  // wrong-arch DLLs would quietly fall back to WASM at runtime.
  await assertWindowsPeBinary(path.join(duckdbDir, 'duckdb.node'), expectedArch, 'DuckDB addon');
  await assertWindowsPeBinary(path.join(duckdbDir, 'duckdb.dll'), expectedArch, 'DuckDB library');

  await assertWindowsPeBinary(
    path.join(resourcesDir, 'ripgrep', 'rg.exe'),
    expectedArch,
    'ripgrep binary'
  );

  const nodePtyDir = path.join(unpackedNodeModules, 'node-pty');
  const buildReleaseDir = path.join(nodePtyDir, 'build', 'Release');
  const prebuildsDir = path.join(nodePtyDir, 'prebuilds', `win32-${expectedArch}`);

  // Resolve each addon independently, then validate ConPTY helpers relative to
  // the resolved conpty.node directory rather than postinstall build/Release/conpty/.
  let resolvedConptyNodePath;
  for (const addon of NODE_PTY_ADDONS) {
    const builtPath = path.join(buildReleaseDir, addon);
    const targetPath = fs.existsSync(builtPath) ? builtPath : path.join(prebuildsDir, addon);
    await assertWindowsPeBinary(targetPath, expectedArch, `node-pty addon (${addon})`);
    if (addon === 'conpty.node') {
      resolvedConptyNodePath = targetPath;
    }
  }

  const conptyBaseDir = path.dirname(resolvedConptyNodePath);
  for (const helper of NODE_PTY_CONPTY_HELPERS) {
    const targetPath = path.join(conptyBaseDir, 'conpty', helper);
    await assertWindowsPeBinary(targetPath, expectedArch, `node-pty ConPTY helper (${helper})`);
  }
}

export default async function afterPack(context) {
  if (context.electronPlatformName === 'win32') {
    await verifyWindowsPack(context);
    return;
  }
  if (context.electronPlatformName !== 'darwin') return;

  const arch = ARCHES[context.arch];
  if (!arch) throw new Error(`No lipo architecture for electron-builder arch ${context.arch}`);
  const library = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`,
    'Contents/Resources/app.asar.unpacked/node_modules/@duckdb',
    `node-bindings-darwin-${arch.node}`,
    'libduckdb.dylib'
  );
  // A build that lost the binding would otherwise ship and quietly fall back to WASM.
  if (!fs.existsSync(library)) {
    throw new Error(`DuckDB binding missing from the packaged app: ${library}`);
  }
  const slices = execFileSync('lipo', ['-archs', library], { encoding: 'utf8' }).trim().split(/\s+/);
  if (!slices.includes(arch.lipo)) {
    throw new Error(`${library} has no ${arch.lipo} slice (${slices.join(', ')})`);
  }
  if (slices.length > 1) execFileSync('lipo', ['-thin', arch.lipo, library, '-output', library]);
  execFileSync('strip', ['-x', library]);
}
