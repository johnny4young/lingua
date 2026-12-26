/**
 * Lazy TypeScript and JSX/TSX transpilation for Browser Preview.
 *
 * Plain JavaScript buffers stay zero-overhead (no esbuild-wasm load): a fast
 * tag-like `<` check + `acorn` parse lets valid JS run verbatim. Desktop
 * non-JSX TypeScript tries `window.lingua.typescript.strip` first and checks
 * cancellation before falling back to `loadEsbuild()`.
 */

import { Parser } from 'acorn';
import type { ExecutionError } from '../types/execution';
import { esbuildErrorLocation, loadEsbuild } from './esbuildLoader';

export interface BrowserPreviewTranspileOptions {
  language?: string;
  tabNameOrPath?: string;
  isCurrent?: () => boolean;
}

export type BrowserPreviewTranspileResult =
  | { ok: true; js: string; usesJsx: boolean; transpiled: boolean }
  | { ok: false; error: ExecutionError }
  | { ok: false; cancelled: true };

const TS_EXTENSION_RE = /\.(?:ts|tsx|mts|cts)$/iu;
const JSX_EXTENSION_RE = /\.(?:jsx|tsx)$/iu;
const JSX_TAG_LIKE_RE = /<(?:>|\/?[A-Za-z_$])/;

type StripInMain = (code: string) => Promise<string | null>;

function stripBridge(): StripInMain | undefined {
  return typeof window === 'undefined' ? undefined : window.lingua?.typescript?.strip;
}

async function stripInMain(strip: StripInMain, code: string): Promise<string | null> {
  try {
    return await strip(code);
  } catch {
    return null;
  }
}

function isPlainJavaScriptScript(code: string): boolean {
  try {
    Parser.parse(code, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      allowReturnOutsideFunction: true,
    });
    return true;
  } catch {
    return false;
  }
}

export async function transpileBrowserPreviewCode(
  code: string,
  options: BrowserPreviewTranspileOptions = {}
): Promise<BrowserPreviewTranspileResult> {
  const tabNameOrPath = options.tabNameOrPath ?? '';
  const isTsFile = TS_EXTENSION_RE.test(tabNameOrPath);
  const isTypeScript = options.language === 'typescript' || isTsFile;
  const isJsxFile = JSX_EXTENSION_RE.test(tabNameOrPath);

  if (!isTypeScript && !isJsxFile) {
    if (!JSX_TAG_LIKE_RE.test(code) || isPlainJavaScriptScript(code)) {
      return { ok: true, js: code, usesJsx: false, transpiled: false };
    }
  }

  if (isTypeScript && !isJsxFile) {
    const strip = stripBridge();
    if (strip) {
      const stripped = await stripInMain(strip, code);
      if (stripped !== null) {
        return { ok: true, js: stripped, usesJsx: false, transpiled: true };
      }
      // Main drops superseded strip requests; do not load esbuild for a dead run.
      if (options.isCurrent && !options.isCurrent()) {
        return { ok: false, cancelled: true };
      }
    }
  }

  const label = isTypeScript ? 'TypeScript' : 'JSX';
  let esbuild: Awaited<ReturnType<typeof loadEsbuild>>;
  try {
    esbuild = await loadEsbuild();
  } catch (err) {
    if (!isTypeScript && !isJsxFile) {
      // Plain JS tab with a syntax error containing `<`: let the browser report it natively.
      return { ok: true, js: code, usesJsx: false, transpiled: false };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: { message: `${label} transpilation error: ${msg}` },
    };
  }

  if (options.isCurrent && !options.isCurrent()) {
    return { ok: false, cancelled: true };
  }

  try {
    const result = await esbuild.transform(code, {
      loader: isTypeScript ? 'tsx' : 'jsx',
      target: 'es2022',
      jsx: 'transform',
      jsxFactory: '__linguaJsx',
      jsxFragment: '__linguaFragment',
      sourcemap: false,
    });
    const usesJsx = result.code.includes('__linguaJsx') || result.code.includes('__linguaFragment');
    return { ok: true, js: result.code, usesJsx, transpiled: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const { line, column } = esbuildErrorLocation(err);
    return {
      ok: false,
      error: {
        message: `${label} transpilation error: ${msg}`,
        line,
        column,
      },
    };
  }
}
