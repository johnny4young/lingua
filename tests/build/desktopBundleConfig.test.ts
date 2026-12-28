import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { getDesktopBuildConfigs } from '../../scripts/lib/desktopViteConfig.mjs';

const root = resolve(__dirname, '../..');
type DesktopConfig = Awaited<ReturnType<typeof getDesktopBuildConfigs>>[number];
let main: DesktopConfig;
let preload: DesktopConfig;
let renderer: DesktopConfig;
let sqlHost: DesktopConfig;
let sqlLocal: DesktopConfig;
let jsRunnerPreload: DesktopConfig;

beforeAll(async () => {
  const configs = await getDesktopBuildConfigs(root);
  const [
    mainConfig,
    preloadConfig,
    rendererConfig,
    sqlHostConfig,
    sqlLocalConfig,
    jsRunnerPreloadConfig,
  ] = configs;
  if (
    !mainConfig ||
    !preloadConfig ||
    !rendererConfig ||
    !sqlHostConfig ||
    !sqlLocalConfig ||
    !jsRunnerPreloadConfig
  ) {
    throw new Error(
      `expected main, preload, renderer, both SQL process and jsRunner preload configs, got ${configs.length}`
    );
  }
  sqlHost = sqlHostConfig;
  sqlLocal = sqlLocalConfig;
  jsRunnerPreload = jsRunnerPreloadConfig;
  main = mainConfig;
  preload = preloadConfig;
  renderer = rendererConfig;
});

describe('production desktop bundle contract', () => {
  it('types app-owned window defines through the desktop ambient declarations', () => {
    const ambientName = 'desktop.env.d.ts';
    const declarations = readFileSync(resolve(root, ambientName), 'utf8');
    const declaredNames = [...declarations.matchAll(/^declare const (\w+):/gmu)]
      .map((match) => match[1]!)
      .sort();
    expect(declaredNames).toEqual([
      'MAIN_WINDOW_VITE_DEV_SERVER_URL',
      'MAIN_WINDOW_VITE_NAME',
    ]);

    for (const configName of ['tsconfig.json', 'tsconfig.test.json']) {
      const configPath = resolve(root, configName);
      const config = readFileSync(configPath, 'utf8');
      expect(config, configName).toContain(`"${ambientName}"`);
      expect(config, configName).not.toContain('"forge.env.d.ts"');
    }

    for (const name of declaredNames) {
      expect(main.define, `${name} must be injected into the main bundle`).toHaveProperty(name);
    }
  });

  it('preserves main/preload entries, native externals and shared output', () => {
    for (const config of [main, preload]) {
      expect(config).toMatchObject({
        root,
        mode: 'production',
        define: {
          MAIN_WINDOW_VITE_NAME: '"main_window"',
          MAIN_WINDOW_VITE_DEV_SERVER_URL: 'undefined',
        },
        build: {
          outDir: '.vite/build', emptyOutDir: false, copyPublicDir: false,
          sourcemap: false, minify: 'esbuild', watch: null,
        },
      });
      expect(config.build.rollupOptions.external).toEqual(
        expect.arrayContaining(['electron', 'fs', 'node:fs', 'node:path'])
      );
    }
    expect(main.build.lib).toMatchObject({ entry: 'src/main/index.ts', formats: ['cjs'] });
    expect(main.build.rollupOptions.output).toMatchObject({ format: 'cjs', entryFileNames: 'main.js' });
    expect(main.build.rollupOptions.external).toEqual(
      expect.arrayContaining(['electron-updater', 'node-pty', 'electron/main'])
    );
    expect(main.resolve).toMatchObject({ conditions: ['node'], mainFields: ['module', 'jsnext:main', 'jsnext'] });
    expect(preload.build.rollupOptions).toMatchObject({
      input: 'src/preload/index.ts',
      output: { format: 'cjs', inlineDynamicImports: true, entryFileNames: 'preload.js' },
    });
    expect(preload.build.lib).toBeUndefined();
  });

  it('builds the SQL host beside main with its drivers left to node_modules', () => {
    expect(sqlHost.build.lib).toMatchObject({ entry: 'src/main/sqlHost/hostEntry.ts', formats: ['cjs'] });
    expect(sqlHost.build.outDir).toBe('.vite/build');
    expect(sqlHost.build.rollupOptions.output).toMatchObject({ format: 'cjs', entryFileNames: 'sqlHost.js' });
    expect(sqlHost.build.rollupOptions.external).toEqual(expect.arrayContaining(['pg', 'pg-cursor', 'mysql2', 'ssh2', 'tedious', '@clickhouse/client', '@duckdb/node-api', 'node:sqlite']));
  });

  it('builds the native Local SQL process beside main with DuckDB left to node_modules', () => {
    expect(sqlLocal.build.lib).toMatchObject({ entry: 'src/main/sqlLocal/localEntry.ts', formats: ['cjs'] });
    expect(sqlLocal.build.outDir).toBe('.vite/build');
    expect(sqlLocal.build.rollupOptions.output).toMatchObject({ format: 'cjs', entryFileNames: 'sqlLocal.js' });
    expect(sqlLocal.build.rollupOptions.external).toEqual(expect.arrayContaining(['electron', '@duckdb/node-api']));
  });

  it('builds the isolated JS runner preload beside preload with shared CJS output', () => {
    expect(jsRunnerPreload.build.outDir).toBe('.vite/build');
    expect(jsRunnerPreload.build.rollupOptions).toMatchObject({
      input: 'src/preload/jsRunner.ts',
      output: { format: 'cjs', inlineDynamicImports: true, entryFileNames: 'jsRunnerPreload.js' },
    });
    expect(jsRunnerPreload.build.rollupOptions.external).toEqual(
      expect.arrayContaining(['electron', 'electron/renderer'])
    );
    expect(jsRunnerPreload.build.lib).toBeUndefined();
  });

  it('preserves file-protocol renderer assets and repository environment defines', () => {
    expect(renderer).toMatchObject({
      root, mode: 'production', base: './', envDir: root,
      build: { outDir: '.vite/renderer/main_window', copyPublicDir: true },
      resolve: { preserveSymlinks: true },
    });
    expect(main.define).toHaveProperty('__LINGUA_LICENSE_PUBLIC_KEY_JWK__');
    expect(main.define).toHaveProperty('__LINGUA_LICENSE_SERVER_URL__');
    expect(renderer.define.__LINGUA_PYODIDE_INDEX_URL__).toBe('null');
    expect(renderer.plugins.length).toBeGreaterThan(0);
  });
});
