/**
 * Lazy TypeScript and JSX/TSX transpilation for Browser Preview.
 *
 * Plain JavaScript buffers stay zero-overhead (no esbuild-wasm load): a fast
 * tag-like `<` check + `acorn` parse lets valid JS run verbatim. Desktop
 * non-JSX TypeScript tries `window.lingua.typescript.strip` first and checks
 * cancellation before falling back to `loadEsbuild()`.
 */

import { Parser } from 'acorn';
import { stripJsCommentsAndStrings } from '../../shared/autoRunGating';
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
const STRONG_JSX_RE = /<\/[A-Za-z_$]|\/>|<\/?>/;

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

function isPlainJavaScript(code: string): boolean {
  try {
    Parser.parse(code, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      allowReturnOutsideFunction: true,
    });
    return true;
  } catch {
    try {
      Parser.parse(code, {
        ecmaVersion: 'latest',
        sourceType: 'module',
      });
      return true;
    } catch {
      return false;
    }
  }
}

function formatTranspileError(label: string, err: unknown): BrowserPreviewTranspileResult {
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

/**
 * Synchronous fast path for plain JavaScript buffers that need no transpilation.
 * Returns `null` when TypeScript or JSX transpilation is required.
 */
export function tryPlainJsBrowserPreview(
  code: string,
  options: Pick<BrowserPreviewTranspileOptions, 'language' | 'tabNameOrPath'> = {}
): Extract<BrowserPreviewTranspileResult, { ok: true }> | null {
  const tabNameOrPath = options.tabNameOrPath ?? '';
  const isTypeScript = options.language === 'typescript' || TS_EXTENSION_RE.test(tabNameOrPath);
  const isJsxFile = JSX_EXTENSION_RE.test(tabNameOrPath);
  if (isTypeScript || isJsxFile) return null;

  const stripped = stripJsCommentsAndStrings(code);
  if (!JSX_TAG_LIKE_RE.test(stripped) || isPlainJavaScript(code)) {
    return { ok: true, js: code, usesJsx: false, transpiled: false };
  }
  return null;
}

export async function transpileBrowserPreviewCode(
  code: string,
  options: BrowserPreviewTranspileOptions = {}
): Promise<BrowserPreviewTranspileResult> {
  const fastPath = tryPlainJsBrowserPreview(code, options);
  if (fastPath) return fastPath;

  const tabNameOrPath = options.tabNameOrPath ?? '';
  const isTypeScript = options.language === 'typescript' || TS_EXTENSION_RE.test(tabNameOrPath);
  const isJsxFile = JSX_EXTENSION_RE.test(tabNameOrPath);
  const stripped = isTypeScript && !isJsxFile ? stripJsCommentsAndStrings(code) : '';
  // Nested JSX like `<div><span>1</span></div>` parses in `ts` as type casts + regex flags.
  const hasStrongJsx = isTypeScript && !isJsxFile && STRONG_JSX_RE.test(stripped);

  if (isTypeScript && !isJsxFile && !hasStrongJsx) {
    const strip = stripBridge();
    if (strip) {
      const strippedJs = await stripInMain(strip, code);
      if (strippedJs !== null) {
        return { ok: true, js: strippedJs, usesJsx: false, transpiled: true };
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

  // Non-.tsx TypeScript without strong JSX syntax tries `ts` first so generic arrows and `<T>x` casts work.
  if (isTypeScript && !isJsxFile && !hasStrongJsx) {
    try {
      const tsResult = await esbuild.transform(code, {
        loader: 'ts',
        target: 'es2022',
        sourcemap: false,
      });
      return { ok: true, js: tsResult.code, usesJsx: false, transpiled: true };
    } catch (tsErr) {
      if (options.isCurrent && !options.isCurrent()) {
        return { ok: false, cancelled: true };
      }
      if (!JSX_TAG_LIKE_RE.test(stripped)) {
        return formatTranspileError(label, tsErr);
      }
      try {
        const tsxResult = await esbuild.transform(code, {
          loader: 'tsx',
          target: 'es2022',
          jsx: 'transform',
          jsxFactory: '__linguaJsx',
          jsxFragment: '__linguaFragment',
          sourcemap: false,
        });
        const usesJsx =
          tsxResult.code.includes('__linguaJsx') || tsxResult.code.includes('__linguaFragment');
        return { ok: true, js: tsxResult.code, usesJsx, transpiled: true };
      } catch {
        return formatTranspileError(label, tsErr);
      }
    }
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
    if (options.isCurrent && !options.isCurrent()) {
      return { ok: false, cancelled: true };
    }
    // Non-.tsx TypeScript routed here by strong-JSX heuristics falls back to `ts` if `tsx` fails.
    if (isTypeScript && !isJsxFile) {
      try {
        const tsResult = await esbuild.transform(code, {
          loader: 'ts',
          target: 'es2022',
          sourcemap: false,
        });
        return { ok: true, js: tsResult.code, usesJsx: false, transpiled: true };
      } catch {
        return formatTranspileError(label, err);
      }
    }
    return formatTranspileError(label, err);
  }
}
