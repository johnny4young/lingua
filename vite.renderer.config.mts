import { shellCspPlugin } from './build/shellCsp.mts';
import { nodeTypingChunkPlugin } from './build/nodeTypingChunkPlugin.mts';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applySharedEnvDefaults, getSharedBuildDefines } from './build/appBuildMetadata.mts';
import { copyRuntimeAssetsPlugin } from './build/copyRuntimeAssetsPlugin.mts';
import { loadRepoRootEnv } from './build/resolveEnv.mts';
import { createRendererViteAliases } from './build/viteAliases.mts';
import { bootSmallGroup } from './build/bootChunk.mts';
import {
  JS_SANDBOX_RUNNER_CSP,
  JS_SANDBOX_RUNNER_HTML,
  JS_SANDBOX_RUNNER_PATH,
} from './src/shared/jsSandbox.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function jsRunnerDocumentPlugin() {
  return {
    name: 'lingua-js-runner-document',
    apply: 'serve' as const,
    configureServer(server: {
      middlewares: {
        use: (
          handler: (
            req: { url?: string },
            res: {
              statusCode: number;
              setHeader: (name: string, value: string) => void;
              end: (body: string) => void;
            },
            next: () => void
          ) => void
        ) => void;
      };
    }) {
      server.middlewares.use((req, res, next) => {
        const pathname = req.url?.split('?')[0];
        if (pathname !== JS_SANDBOX_RUNNER_PATH) {
          next();
          return;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Content-Security-Policy', JS_SANDBOX_RUNNER_CSP);
        res.end(JS_SANDBOX_RUNNER_HTML);
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadRepoRootEnv(mode, __dirname);
  applySharedEnvDefaults(env);

  return {
  plugins: [shellCspPlugin(), nodeTypingChunkPlugin(), jsRunnerDocumentPlugin(), react(), copyRuntimeAssetsPlugin()],
  define: {
    ...getSharedBuildDefines(env),
    // Desktop renderer loads Pyodide from the local copy placed under
    // <renderer-out-dir>/pyodide/. The web build overrides this to
    // the CDN until implementation picks the first-party hosting path.
    __LINGUA_PYODIDE_INDEX_URL__: JSON.stringify(null),
    // Desktop packages keep large WASM runtimes inside the app bundle.
    // The standalone web build overrides these to public R2 URLs so
    // Cloudflare Pages never receives >25 MiB single assets.
    __LINGUA_DUCKDB_WASM_URL__: JSON.stringify(null),
    __LINGUA_RUBY_WASM_URL__: JSON.stringify(null),
    __LINGUA_RUBY_34_WASM_URL__: JSON.stringify(null),
    // Same-origin / bundled payloads skip runtime sha256 verification
    // (integrity is covered by runtime-assets.lock.json + pnpm-lock);
    // only the web build's R2-mirrored fetches carry expected hashes.
    __LINGUA_DUCKDB_WASM_SHA256__: JSON.stringify(null),
    __LINGUA_RUBY_WASM_SHA256__: JSON.stringify(null),
    __LINGUA_RUBY_34_WASM_SHA256__: JSON.stringify(null),
  },
  // Repo-root `.env` / `.env.production` are the canonical source for
  // VITE_* values across all build configs (renderer, web, main). Pin this
  // independently of the bundler's working directory so packaged builds keep
  // the public license key and other production environment substitutions.
  envDir: __dirname,
  server: {
    watch: {
      ignored: [
        '**/.playwright-cli/**',
        '**/Library/**',
        '**/dist/**',
        '**/out/**',
        '**/output/**',
      ],
    },
  },
  resolve: {
    alias: createRendererViteAliases(__dirname),
    // Keep a single React/i18n instance in the Electron renderer dev
    // server. Mirrors vite.web.config.mts — see the optimizeDeps note
    // below for why the include list matters.
    dedupe: ['react', 'react-dom', 'i18next', 'react-i18next'],
  },
  optimizeDeps: {
    // Pre-bundle every React entrypoint in one optimize pass so the dev
    // server never re-optimizes a React subpath late and splits it into
    // a second instance. `src/renderer/main.tsx` renders via
    // `react-dom/client`; the JSX runtimes are pulled in by every
    // component. Without listing them here, late discovery behind the
    // lazy Monaco/CodeEditor boundary produces mismatched optimize-dep
    // hashes (`react.js?v=A` vs `react-dom_client.js?v=B`) → two React
    // copies → "Invalid hook call … more than one copy of React" on the
    // first hook. Web config hit this first; the renderer (dev:desktop)
    // shares the same crawl shape, so it gets the same guard.
    include: [
      'react',
      'react-dom',
      'react-dom/client',
      'react/jsx-runtime',
      'react/jsx-dev-runtime',
      'react-i18next',
      'i18next',
    ],
  },
  build: {
    rollupOptions: {
      output: {
        // Same defect, same fix as vite.web.config.mts: Vite's dynamic-import
        // preload helper is a ~1 KB shared module every chunk with a dynamic
        // import needs, the entry included. Rolldown otherwise parks it inside
        // the monaco chunk, which turns that need into a static edge onto the
        // whole editor and pins Monaco to the initial graph. The helper's id
        // is the virtual `\0vite/preload-helper.js`; keep its pin alongside
        // the vendor groups rather than in a second policy.
        // Rolldown ignores manualChunks when codeSplitting
        // is also supplied. The former mixed config therefore emitted no
        // named vendor chunks; keep all grouping in this one policy.
        codeSplitting: {
          // Per-group threshold, not a global merge: a vendor group that
          // captures under 4 KB is not worth its own request, so rolldown
          // drops the group and lets those modules fall back to automatic
          // chunking. Unrelated small chunks are not coalesced by this.
          minSize: 4096,
          groups: [
            // This correctness pin is smaller than the vendor threshold.
            { name: 'vite-preload', test: /preload-helper/, priority: 100, minSize: 0 },
            // Desktop only: there every chunk is a round trip through main.
            bootSmallGroup(__dirname),
            // Vendor code below is split so a deploy that touches app code
            // does not invalidate the framework bytes returning visitors
            // already cached. Every group below is vendor-only on purpose: app
            // modules keep following their lazy boundaries, Monaco stays
            // owned by its dynamic import plus monacoInitialGraph.test.ts,
            // and worker entries must remain separate files for
            // `new Worker(new URL(...))`, so neither gets a group.
            { name: 'react', test: /node_modules\/(?:react|react-dom|scheduler)\//, priority: 50 },
            { name: 'zustand', test: /node_modules\/zustand\//, priority: 50 },
            // No icon group: one would pull every icon a lazy chunk uses into the initial bundle.
            { name: 'i18next', test: /node_modules\/(?:i18next|react-i18next)\//, priority: 50 },
            // vega-embed chart renderer stays in its own chunk so the charting
            // bundle only loads when <RichValueChart> mounts.
            { name: 'vega-embed', test: /node_modules\/(?:vega-embed|vega-lite|vega)\//, priority: 50 },
            // DuckDB-WASM SQL engine plus Apache Arrow ride together behind the
            // first SQL workspace open.
            { name: 'duckdb-wasm', test: /node_modules\/(?:@duckdb\/duckdb-wasm|apache-arrow)\//, priority: 50 },
            { name: 'esbuild-wasm', test: /node_modules\/esbuild-wasm\//, priority: 50 },
          ],
        },
      },
    },
  },
  };
});
