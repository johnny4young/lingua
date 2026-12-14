/**
 * Canonical Vite aliases for every renderer-facing surface.
 *
 * Keep these maps outside the individual configs so build-time graph guards
 * inspect the exact aliases Vite consumes instead of reconstructing them from
 * config source text. Object insertion order is significant: the web-only
 * catalog override must match before the generic renderer alias.
 *
 * The caller supplies its config directory so both shipped configs and the
 * graph test instantiate the same mapping without depending on process cwd or
 * duplicating path literals.
 */

import path from 'node:path';

export function createRendererViteAliases(repoRoot: string) {
  return {
    '@': path.resolve(repoRoot, 'src/renderer'),
    // monaco-vim still imports Monaco's pre-0.56 internal paths, which 0.58's exports map hides.
    'monaco-editor/esm/vs/editor/editor.api': path.resolve(
      repoRoot,
      'node_modules/monaco-editor/esm/vs/editor.js'
    ),
    'monaco-editor/esm/vs/editor/common/commands/shiftCommand': path.resolve(
      repoRoot,
      'node_modules/monaco-editor/esm/vs/editor/common/commands/shiftCommand.js'
    ),
  } as const;
}

export function createWebViteAliases(repoRoot: string) {
  return {
    '@/plugins/catalog': path.resolve(repoRoot, 'src/web/plugin-catalog.ts'),
    ...createRendererViteAliases(repoRoot),
  } as const;
}
