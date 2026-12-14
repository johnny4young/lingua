import type { MonacoBasicLanguageId, MonacoBasicLanguageModule } from './types';

/**
 * The single home for every `import('monaco-editor/languages/definitions/…')`.
 *
 * These dynamic imports used to live inline on each language descriptor
 * (`javascript.ts`, `fileTypes.ts`, …). Because those descriptor modules are
 * statically reachable from the app entry (App → monaco.ts → registry.ts →
 * each descriptor), Rolldown placed Vite's `__vitePreload` helper inside the
 * Monaco-core chunk to service those imports, and the entry then statically
 * imported that helper — dragging all of Monaco core into the web `initial`
 * bundle (~3.6 MiB raw / ~987 KB gzip).
 *
 * This module is imported ONLY dynamically, from inside
 * `registerLanguageContribution` in `monaco.ts`, which itself runs lazily on
 * tab activation. Nothing in the eager graph references it, so the basic
 * language imports (and their preload helper) stay in a lazy chunk instead of
 * `initial`.
 *
 * Adding a language: register its basic-language id here AND set
 * `monaco.basicLanguage` to the same id on the descriptor.
 */
const LOADERS: Record<MonacoBasicLanguageId, () => Promise<MonacoBasicLanguageModule>> = {
  javascript: () => import('monaco-editor/languages/definitions/javascript/javascript'),
  typescript: () => import('monaco-editor/languages/definitions/typescript/typescript'),
  go: () => import('monaco-editor/languages/definitions/go/go'),
  python: () => import('monaco-editor/languages/definitions/python/python'),
  rust: () => import('monaco-editor/languages/definitions/rust/rust'),
  lua: () => import('monaco-editor/languages/definitions/lua/lua'),
  ruby: () => import('monaco-editor/languages/definitions/ruby/ruby'),
  yaml: () => import('monaco-editor/languages/definitions/yaml/yaml'),
  dockerfile: () => import('monaco-editor/languages/definitions/dockerfile/dockerfile'),
  shell: () => import('monaco-editor/languages/definitions/shell/shell'),
  ini: () => import('monaco-editor/languages/definitions/ini/ini'),
};

/**
 * Load a bundled Monaco basic language by id. The closed id union and the
 * exhaustive loader record guarantee that every descriptor has a tokenizer.
 */
export async function loadBasicLanguage(
  id: MonacoBasicLanguageId
): Promise<MonacoBasicLanguageModule> {
  return LOADERS[id]();
}
