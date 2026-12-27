import { defineConfig } from 'vite';

export default defineConfig(({ mode }) => {
  const isProductionBuild = mode === 'production';

  return {
    build: {
      sourcemap: !isProductionBuild,
      minify: isProductionBuild ? 'esbuild' : false,
      rollupOptions: {
        external: ['electron'],
        output: {
          format: 'cjs',
          entryFileNames: 'jsRunnerPreload.js',
        },
      },
    },
  };
});
