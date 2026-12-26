/**
 * Runtime-asset registry.
 *
 * Single source of truth for any runtime asset that ships outside the
 * normal JS / CSS bundles. Consumed by:
 *
 *   - `src/renderer/workers/python-worker.ts` — to resolve the local
 *     Pyodide directory under packaged + dev modes.
 *   - `src/renderer/workers/ruby-worker.ts` — to resolve the bundled
 *     Ruby WASM in desktop/dev, unless the web build injects an R2 URL.
 *   - `src/renderer/runtime/duckdbClient.ts` — to load DuckDB's vendored
 *     extensions on every surface.
 *   - `build/copyRuntimeAssetsPlugin.mts` — to copy/serve selected
 *     runtime files for desktop, dev, and same-origin web assets.
 *   - `scripts/build-runtime-asset-manifest.mjs` — to compute and
 *     enforce the `runtime-assets.lock.json` integrity snapshot.
 *   - `tests/shared/runtimeAssets.test.ts` — to assert the lock matches
 *     the freshly-installed runtime files.
 *
 * The integrity hash is recorded only in the lock file (committed to
 * git). This module names the files we care about and the version we
 * pin against.
 *
 * Runtime URL policy lives in the Vite configs, not here. Desktop/dev
 * generally serve these files from the copied local tree. The web build keeps
 * Pyodide same-origin but may inject public R2 URLs for oversized WASM files
 * (currently Ruby; DuckDB's WASM is handled by its package import path)
 * because Cloudflare Pages rejects single assets above 25 MiB. `sourceUrl`
 * remains upstream provenance for docs, lock drift review, and version checks.
 */

export type RuntimeAssetId = 'pyodide' | 'ruby' | 'ruby34' | 'duckdbExtensions';

export type RuntimeAssetEntry = {
  /** Semver string. Must match the dependency pin in package.json. */
  readonly version: string;
  /** Upstream source URL where the same files can be fetched. */
  readonly sourceUrl: string;
  /** Upstream version named in `sourceUrl`, when it differs from `version`. */
  readonly sourceVersion?: string;
  /** Path under `node_modules/...` (or `vendor/...`) where the files are read at build/check time. */
  readonly nodeModulesPath: string;
  /** Path under the renderer build output (and dev server) where copies are served. */
  readonly servedPath: string;
  /**
   * Files that MUST exist for the runtime to boot. Integrity is asserted
   * over this exact list — anything not in here is best-effort.
   */
  readonly criticalFiles: readonly string[];
  /**
   * Superset of `criticalFiles`. The build-time copy plugin iterates
   * this list; entries missing from `node_modules` warn but do not
   * fail the build (use `criticalFiles` for boot-blocking assets).
   * Defaults to `criticalFiles` when omitted.
   */
  readonly copyFiles?: readonly string[];
  /**
   * Directory holding the upstream `package.json` for version checks.
   * Defaults to `nodeModulesPath` when omitted. Ruby keeps its WASM
   * payload in `node_modules/@ruby/3.4-wasm-wasi/dist/` but the
   * `package.json` lives one level up at the package root, so the
   * runtimeAssets integrity check needs an explicit pointer.
   */
  readonly packageDir?: string;
};

export const RUNTIME_ASSETS: { readonly [K in RuntimeAssetId]: RuntimeAssetEntry } = {
  pyodide: {
    version: '314.0.8',
    sourceUrl: 'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/',
    nodeModulesPath: 'node_modules/pyodide',
    servedPath: 'pyodide',
    criticalFiles: [
      'pyodide.mjs',
      'pyodide.asm.mjs',
      'pyodide.asm.wasm',
      'pyodide-lock.json',
      'python_stdlib.zip',
    ],
    copyFiles: [
      'pyodide.mjs',
      'pyodide.js',
      'pyodide.asm.mjs',
      'pyodide.asm.wasm',
      'pyodide-lock.json',
      'python_stdlib.zip',
      'ffi.d.ts',
      'pyodide.d.ts',
      'package.json',
    ],
  },
  // Ruby web runtimes via `@ruby/wasm-wasi`. Ruby 4.0 is the default
  // (`@ruby/4.0-wasm-wasi`, served under `<outDir>/ruby/`); Ruby 3.4
  // (`@ruby/3.4-wasm-wasi`, served under `<outDir>/ruby-3.4/`) stays
  // selectable during the transition period.
  ruby: {
    version: '2.10.1',
    sourceUrl:
      'https://cdn.jsdelivr.net/npm/@ruby/4.0-wasm-wasi@2.10.1/dist/ruby+stdlib.wasm',
    nodeModulesPath: 'node_modules/@ruby/4.0-wasm-wasi/dist',
    packageDir: 'node_modules/@ruby/4.0-wasm-wasi',
    servedPath: 'ruby',
    criticalFiles: ['ruby+stdlib.wasm'],
  },
  ruby34: {
    version: '2.10.1',
    sourceUrl:
      'https://cdn.jsdelivr.net/npm/@ruby/3.4-wasm-wasi@2.10.1/dist/ruby+stdlib.wasm',
    nodeModulesPath: 'node_modules/@ruby/3.4-wasm-wasi/dist',
    packageDir: 'node_modules/@ruby/3.4-wasm-wasi',
    servedPath: 'ruby-3.4',
    criticalFiles: ['ruby+stdlib.wasm'],
  },
  // The npm package leaves these extensions out, so the signed upstream builds are
  // vendored. They only load into the DuckDB version and platform in their path.
  duckdbExtensions: {
    version: '1.32.0',
    sourceVersion: 'v1.4.3',
    sourceUrl: 'https://extensions.duckdb.org/v1.4.3/wasm_eh/',
    nodeModulesPath: 'vendor/duckdb-extensions/v1.4.3/wasm_eh',
    packageDir: 'node_modules/@duckdb/duckdb-wasm',
    servedPath: 'duckdb-extensions/v1.4.3/wasm_eh',
    criticalFiles: [
      'json.duckdb_extension.wasm',
      'icu.duckdb_extension.wasm',
      'parquet.duckdb_extension.wasm',
    ],
  },
} as const;
