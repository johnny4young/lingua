import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { VENDORED_DUCKDB_EXTENSIONS } from '#src/renderer/runtime/duckdbClient';
import { RUNTIME_ASSETS } from '#src/shared/runtimeAssets';

const execFileAsync = promisify(execFile);

/**
 * Integrity gate for vendored runtime assets.
 *
 * The committed `runtime-assets.lock.json` is the authoritative
 * fingerprint of runtime files we ship inside desktop/dev builds or
 * mirror for web runtime hosting. If `node_modules` changes
 * (intentional upgrade or accidental postinstall mutation) without a
 * matching lock update, this test fails — the same diff that bumps a
 * runtime package must also run `pnpm run build:runtime-assets`.
 *
 * The script in `scripts/build-runtime-asset-manifest.mjs` does the
 * same work for CLI / CI use; this test is a Vitest mirror so failures
 * surface alongside the rest of the test suite.
 */

const __filename = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(__filename), '..', '..');
const lockPath = path.join(repoRoot, 'runtime-assets.lock.json');
const packageJsonPath = path.join(repoRoot, 'package.json');
const rendererConfigPath = path.join(repoRoot, 'vite.renderer.config.mts');
const webConfigPath = path.join(repoRoot, 'vite.web.config.mts');
const serviceWorkerPath = path.join(repoRoot, 'public', 'sw.js');

async function sha256OfFile(absolutePath: string): Promise<string> {
  const buf = await readFile(absolutePath);
  return `sha256-${createHash('sha256').update(buf).digest('hex')}`;
}

type LockShape = Record<
  string,
  { version: string; sourceUrl: string; integrity: Record<string, string> }
>;

describe('runtime-assets.lock.json integrity', () => {
  it('lock matches the freshly-installed Pyodide payload', async () => {
    const lockRaw = await readFile(lockPath, 'utf8');
    const lock = JSON.parse(lockRaw) as LockShape;

    for (const [id, entry] of Object.entries(RUNTIME_ASSETS)) {
      const lockEntry = lock[id];
      if (lockEntry === undefined) throw new Error(`lock missing entry for ${id}`);
      expect(lockEntry.version).toBe(entry.version);
      expect(lockEntry.sourceUrl).toBe(entry.sourceUrl);

      const baseDir = path.join(repoRoot, entry.nodeModulesPath);
      const packageDir = path.join(
        repoRoot,
        entry.packageDir ?? entry.nodeModulesPath
      );
      const packageJson = JSON.parse(
        await readFile(path.join(packageDir, 'package.json'), 'utf8')
      ) as { version?: string };
      expect(entry.version, `${id} runtime registry version must match package.json`).toBe(
        packageJson.version
      );
      // Source URL must mention the package version, but the format
      // varies per CDN: Pyodide uses `/v<version>/`, jsdelivr's npm-mode
      // URL for Ruby uses `@2.9.3-2.9.4`. Either path counts as
      // version-pinned integrity.
      expect(
        entry.sourceUrl,
        `${id} runtime registry source URL must include the package version`
      ).toContain(entry.sourceVersion ?? packageJson.version);

      for (const file of entry.criticalFiles) {
        const expected = lockEntry.integrity[file];
        expect(expected, `lock missing integrity for ${id}/${file}`).toBeDefined();
        const actual = await sha256OfFile(path.join(baseDir, file));
        expect(actual, `${id}/${file} drifted from lock`).toBe(expected);
      }

      for (const file of entry.copyFiles ?? entry.criticalFiles) {
        await expect(
          access(path.join(baseDir, file)),
          `${id} copyFiles entry ${file} is missing from ${entry.nodeModulesPath}`
        ).resolves.toBeUndefined();
      }

      const lockedFiles = new Set(Object.keys(lockEntry.integrity));
      const expectedFiles = new Set(entry.criticalFiles);
      for (const file of lockedFiles) {
        expect(
          expectedFiles.has(file),
          `lock has stale integrity entry ${id}/${file}; either add to RUNTIME_ASSETS.criticalFiles or rebuild the lock`
        ).toBe(true);
      }
    }
  });

  it('keeps Pyodide copied locally and oversized web WASM routed through R2 defines', async () => {
    const rendererConfig = await readFile(rendererConfigPath, 'utf8');
    const webConfig = await readFile(webConfigPath, 'utf8');

    expect(rendererConfig).toContain('__LINGUA_PYODIDE_INDEX_URL__');
    expect(rendererConfig).toContain('JSON.stringify(null)');
    expect(rendererConfig).toContain('__LINGUA_DUCKDB_WASM_URL__');
    expect(rendererConfig).toContain('__LINGUA_RUBY_WASM_URL__');
    expect(rendererConfig).toContain('__LINGUA_RUBY_34_WASM_URL__');
    expect(webConfig).toContain('__LINGUA_PYODIDE_INDEX_URL__');
    expect(webConfig).toContain('JSON.stringify(null)');
    expect(webConfig).toContain('VITE_LINGUA_WEB_RUNTIME_BASE');
    expect(webConfig).toContain('__LINGUA_DUCKDB_WASM_URL__');
    expect(webConfig).toContain('__LINGUA_RUBY_WASM_URL__');
    expect(webConfig).toContain('__LINGUA_RUBY_34_WASM_URL__');
    expect(webConfig).toContain("copyRuntimeAssetsPlugin({ exclude: useExternalWebRuntime ? ['ruby', 'ruby34'] : [] })");
  });

  it('service worker no longer pins or caches the Pyodide CDN prefix', async () => {
    const sw = await readFile(serviceWorkerPath, 'utf8');
    expect(sw).not.toContain('PYODIDE_CACHE_PREFIX');
    expect(sw).not.toContain(RUNTIME_ASSETS.pyodide.sourceUrl);
  });

  it('pins the vendored extensions to the DuckDB build that loads them', async () => {
    const { servedPath, sourceVersion, nodeModulesPath, criticalFiles } = RUNTIME_ASSETS.duckdbExtensions;
    expect(servedPath).toBe(`duckdb-extensions/${sourceVersion}/wasm_eh`);
    expect(criticalFiles).toEqual(VENDORED_DUCKDB_EXTENSIONS.map((name) => `${name}.duckdb_extension.wasm`));
    for (const file of criticalFiles) {
      const footer = (await readFile(path.join(repoRoot, nodeModulesPath, file))).subarray(-512).toString('latin1');
      expect(footer).toContain(`${sourceVersion}`);
      expect(footer).toContain('wasm_eh');
    }
    const extensionsModule = await readFile(
      path.join(repoRoot, 'src/renderer/runtime/duckdbExtensions.ts'),
      'utf8'
    );
    expect(extensionsModule).toContain(`'../${servedPath}'`);
    const engine = await readFile(path.join(repoRoot, 'node_modules/@duckdb/duckdb-wasm/dist/duckdb-eh.wasm'));
    expect(engine.includes(`${sourceVersion}\0`, 0, 'latin1')).toBe(true);
  });

  it('keeps Ruby JS bindings paired with the version-specific WASM package', async () => {
    const pkg = JSON.parse(await readFile(packageJsonPath, 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };

    // The runtime-asset packages are build-time copy sources (copyRuntimeAssetsPlugin
    // copies them into the renderer bundle), so they live in devDependencies — the
    // electron-builder migration keeps only runtime-externalized modules in
    // dependencies. Accept either section to stay pinned to the same version.
    const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
    expect(allDeps['@ruby/4.0-wasm-wasi']).toBe(RUNTIME_ASSETS.ruby.version);
    expect(allDeps['@ruby/3.4-wasm-wasi']).toBe(RUNTIME_ASSETS.ruby34.version);
    expect(allDeps['@ruby/wasm-wasi']).toBe(RUNTIME_ASSETS.ruby.version);
  });

  it('keeps public docs and website Pyodide version callouts aligned with RUNTIME_ASSETS', async () => {
    const expected = RUNTIME_ASSETS.pyodide.version;
    const files = [
      'docs/RUNTIME_ASSETS_ADR.md',
      'website/src/pages/features.astro',
      'website/src/pages/security.astro',
      'website/src/pages/es/security.astro',
      'website/src/lib/featureSnippets.ts',
      'website/src/i18n/en.ts',
      'website/src/i18n/es.ts',
      'website/src/components/features/LanguageDeepDive.astro',
    ];
    for (const rel of files) {
      const content = await readFile(path.join(repoRoot, rel), 'utf8');
      const matches = [...content.matchAll(/Pyodide v(\d+\.\d+\.\d+)/g)];
      expect(matches.length, `${rel} should mention Pyodide version`).toBeGreaterThan(0);
      for (const match of matches) {
        expect(match[1], `${rel} has stale Pyodide version ${match[0]}`).toBe(expected);
      }
    }
  });

  it('boots the vendored Pyodide 3.14 runtime from staged criticalFiles only', async () => {
    const sourceDir = path.join(repoRoot, RUNTIME_ASSETS.pyodide.nodeModulesPath);
    const stagedDir = await mkdtemp(path.join(os.tmpdir(), 'lingua-pyodide-critical-'));
    try {
      for (const file of RUNTIME_ASSETS.pyodide.criticalFiles) {
        await copyFile(path.join(sourceDir, file), path.join(stagedDir, file));
      }
      // Boot in plain Node so Vite's SSR loader cannot fall back to node_modules
      // or warn about omitted .map files.
      const moduleUrl = pathToFileURL(path.join(stagedDir, 'pyodide.mjs')).href;
      const indexUrl = `${stagedDir}${path.sep}`;
      const script = [
        'const [moduleUrl, indexURL] = process.argv.slice(1);',
        'const { loadPyodide } = await import(moduleUrl);',
        'const pyodide = await loadPyodide({ indexURL });',
        'const pyVersion = String(pyodide.runPython("import sys; sys.version"));',
        'const zstdRoundTrip = String(pyodide.runPython(\'from compression import zstd; zstd.decompress(zstd.compress(b"ok")).decode()\'));',
        'process.stdout.write(JSON.stringify({ version: pyodide.version, pyVersion, zstdRoundTrip }));',
      ].join('\n');
      const { stdout } = await execFileAsync(
        process.execPath,
        ['--input-type=module', '-e', script, moduleUrl, indexUrl],
        { cwd: stagedDir, encoding: 'utf8', timeout: 30_000 }
      );
      const result = JSON.parse(stdout) as {
        version: string;
        pyVersion: string;
        zstdRoundTrip: string;
      };
      expect(result.version).toBe(RUNTIME_ASSETS.pyodide.version);
      expect(result.pyVersion.startsWith('3.14.')).toBe(true);
      expect(result.zstdRoundTrip).toBe('ok');
    } finally {
      await rm(stagedDir, { recursive: true, force: true });
    }
  }, 30_000);
});
