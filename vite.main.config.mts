import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { applySharedEnvDefaults, getSharedBuildDefines } from './build/appBuildMetadata.mts';
import { loadRepoRootEnv, resolveBuildTimeEnvVar } from './build/resolveEnv.mts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig(({ mode }) => {
  const isProductionBuild = mode === 'production';
  const env = loadRepoRootEnv(mode, __dirname);
  applySharedEnvDefaults(env);
  const publicKeyJwk = resolveBuildTimeEnvVar(env, 'LINGUA_LICENSE_PUBLIC_KEY_JWK');
  const licenseServerUrl = resolveBuildTimeEnvVar(env, 'LINGUA_LICENSE_SERVER_URL');
  const crashReporterUrl = resolveBuildTimeEnvVar(env, 'LINGUA_CRASH_REPORTER_URL');
  const crashReporterDisabled = resolveBuildTimeEnvVar(env, 'LINGUA_CRASH_REPORTER_DISABLED');

  return {
    define: {
      __LINGUA_LICENSE_PUBLIC_KEY_JWK__: JSON.stringify(publicKeyJwk),
      __LINGUA_LICENSE_SERVER_URL__: JSON.stringify(licenseServerUrl),
      __LINGUA_CRASH_REPORTER_URL__: JSON.stringify(crashReporterUrl),
      __LINGUA_CRASH_REPORTER_DISABLED__: JSON.stringify(crashReporterDisabled),
      ...getSharedBuildDefines(env),
    },
    build: {
      // Keep desktop release bundles smaller and avoid shipping main-process
      // source maps with packaged apps. Development builds keep sourcemaps and
      // readable output for stack traces while `make:desktop` / package builds
      // run through Vite's production mode before electron-builder packages
      // `.vite/`.
      sourcemap: !isProductionBuild,
      minify: isProductionBuild ? 'esbuild' : false,
      rollupOptions: {
        // node-pty owns a native .node addon. Keep it as a production
        // dependency for electron-builder to rebuild/package instead of
        // asking Vite to inline an architecture-specific binary. DuckDB's
        // binding loads only in the Local SQL process, never inlined.
        external: ['electron', 'electron-updater', 'node-pty', '@duckdb/node-api'],
        output: {
          format: 'cjs',
          entryFileNames: 'main.js',
        },
      },
    },
  };
});
