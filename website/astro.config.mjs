import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';
import icon from 'astro-icon';
import tailwindcss from '@tailwindcss/vite';
import { SYNTAX_THEME } from './src/lib/shiki.ts';

export default defineConfig({
  site: 'https://linguacode.dev',
  trailingSlash: 'never',
  prerenderConflictBehavior: 'error',
  i18n: {
    locales: ['en', 'es'],
    defaultLocale: 'en',
    routing: {
      prefixDefaultLocale: false,
      redirectToDefaultLocale: false,
    },
  },
  markdown: {
    shikiConfig: { theme: SYNTAX_THEME },
  },
  integrations: [
    sitemap({
      filter: (page) => !page.includes('/_') && !/\/thanks\/?$/.test(page),
    }),
    icon({
      include: {
        lucide: ['*'],
      },
    }),
  ],
  vite: {
    plugins: [tailwindcss()],
  },
  build: {
    inlineStylesheets: 'auto',
    assets: 'static',
  },
  experimental: {
    contentIntellisense: true,
  },
});
