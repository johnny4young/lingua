/**
 * Browser preview TypeScript / JSX transpilation and detection tests.
 *
 * @vitest-environment node
 *
 * Runs against the real `esbuild-wasm` transformer (node environment is
 * required because jsdom breaks esbuild's Uint8Array check).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const esbuildPromise = (async () => {
  const esbuild = await import('esbuild-wasm');
  await esbuild.initialize({}).catch(() => {});
  return esbuild;
})();

const loadEsbuildMock = vi.fn(async () => esbuildPromise);

vi.mock('../../src/renderer/runners/esbuildLoader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/renderer/runners/esbuildLoader')>();
  return {
    ...actual,
    loadEsbuild: (...args: Parameters<typeof actual.loadEsbuild>) => loadEsbuildMock(...args),
  };
});

import {
  transpileBrowserPreviewCode,
  tryPlainJsBrowserPreview,
} from '../../src/renderer/runners/browserPreviewTranspile';

function stubDesktopStrip(strip: (code: string) => Promise<string | null>): void {
  vi.stubGlobal('window', { lingua: { typescript: { strip } } });
}

describe('transpileBrowserPreviewCode', () => {
  beforeEach(() => {
    loadEsbuildMock.mockReset();
    loadEsbuildMock.mockImplementation(async () => esbuildPromise);
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('strips TypeScript types via real esbuild-wasm without injecting the JSX runtime', async () => {
    const result = await transpileBrowserPreviewCode(
      'const label: string = "ok";\ndocument.body.textContent = label;',
      { language: 'typescript', tabNameOrPath: 'demo.ts' }
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.transpiled).toBe(true);
    expect(result.usesJsx).toBe(false);
    expect(result.js).not.toContain(': string');
    expect(result.js).toContain('document.body.textContent = label');
    expect(loadEsbuildMock).toHaveBeenCalledTimes(1);
  });

  it('lowers TSX and .jsx files to __linguaJsx / __linguaFragment calls', async () => {
    const tsxCode =
      'const App = ({ name }: { name: string }) => <div className="box"><h1>{name}</h1></div>;\nrender(<App name="Lingua" />);';
    const tsxResult = await transpileBrowserPreviewCode(tsxCode, {
      language: 'typescript',
      tabNameOrPath: 'App.tsx',
    });

    expect(tsxResult.ok).toBe(true);
    if (!tsxResult.ok) return;
    expect(tsxResult.transpiled).toBe(true);
    expect(tsxResult.usesJsx).toBe(true);
    expect(tsxResult.js).toContain('__linguaJsx');
    expect(tsxResult.js).not.toContain(': { name: string }');

    const jsxCode = 'render(<><span>Hello</span></>);';
    const jsxResult = await transpileBrowserPreviewCode(jsxCode, {
      language: 'javascript',
      tabNameOrPath: 'Card.jsx',
    });

    expect(jsxResult.ok).toBe(true);
    if (!jsxResult.ok) return;
    expect(jsxResult.transpiled).toBe(true);
    expect(jsxResult.usesJsx).toBe(true);
    expect(jsxResult.js).toContain('__linguaFragment');
  });

  it('runs plain JavaScript verbatim without loading esbuild-wasm, even with <, HTML templates, URLs, or broken JS', async () => {
    const samples = [
      'const ok = a < b && c > d;',
      'document.body.innerHTML = `<h1>${title}</h1>`;',
      'const url = "http://example.com";',
      'for (let i = 0; i < n; i++) { const = 1; }',
      'const re = /<div[^>]*>/g;',
    ];

    for (const sample of samples) {
      const result = await transpileBrowserPreviewCode(sample, {
        language: 'javascript',
        tabNameOrPath: 'scratch.js',
      });
      expect(result).toEqual({
        ok: true,
        js: sample,
        usesJsx: false,
        transpiled: false,
      });
    }

    expect(loadEsbuildMock).not.toHaveBeenCalled();
  });

  it('detects JSX inside an untitled or .js tab via acorn parse fallback and transpiles with jsx loader', async () => {
    const trickySamples = [
      "render(<p>Don't panic</p>);",
      'const count = 1;\nrender(<Button onClick={() => count > 0} />);',
    ];

    for (const sample of trickySamples) {
      const result = await transpileBrowserPreviewCode(sample, {
        language: 'javascript',
        tabNameOrPath: 'scratch.js',
      });
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.transpiled).toBe(true);
      expect(result.usesJsx).toBe(true);
      expect(result.js).toContain('__linguaJsx');
    }

    expect(loadEsbuildMock).toHaveBeenCalledTimes(trickySamples.length);
  });

  it('uses desktop window.lingua.typescript.strip for non-JSX TypeScript without loading esbuild-wasm', async () => {
    const strip = vi.fn(async () => 'const x         = 1;');
    stubDesktopStrip(strip);

    const result = await transpileBrowserPreviewCode('const x: number = 1;', {
      language: 'typescript',
      tabNameOrPath: 'fast.ts',
    });

    expect(strip).toHaveBeenCalledTimes(1);
    expect(loadEsbuildMock).not.toHaveBeenCalled();
    expect(result).toEqual({
      ok: true,
      js: 'const x         = 1;',
      usesJsx: false,
      transpiled: true,
    });
  });

  it('cancels without loading esbuild-wasm when desktop strip returns null for a superseded run', async () => {
    const strip = vi.fn(async () => null);
    stubDesktopStrip(strip);

    const result = await transpileBrowserPreviewCode('enum Mode { Fast }', {
      language: 'typescript',
      tabNameOrPath: 'enum.ts',
      isCurrent: () => false,
    });

    expect(strip).toHaveBeenCalledTimes(1);
    expect(loadEsbuildMock).not.toHaveBeenCalled();
    expect(result).toEqual({ ok: false, cancelled: true });
  });

  it('falls back to esbuild-wasm when desktop strip returns null for enums while still current', async () => {
    const strip = vi.fn(async () => null);
    stubDesktopStrip(strip);

    const result = await transpileBrowserPreviewCode(
      'enum Status { Ok = 1 }\nconsole.log(Status.Ok);',
      {
        language: 'typescript',
        tabNameOrPath: 'index.ts',
        isCurrent: () => true,
      }
    );

    expect(strip).toHaveBeenCalledTimes(1);
    expect(loadEsbuildMock).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.usesJsx).toBe(false);
    expect(result.transpiled).toBe(true);
    expect(result.js).toContain('Status');
  });

  it('falls back to verbatim JS if loadEsbuild fails on a plain .js tab, but errors for TS or .jsx tabs', async () => {
    loadEsbuildMock.mockRejectedValue(new Error('offline wasm fetch'));

    const jsFallback = await transpileBrowserPreviewCode('render(<div />);', {
      language: 'javascript',
      tabNameOrPath: 'scratch.js',
    });
    expect(jsFallback).toEqual({
      ok: true,
      js: 'render(<div />);',
      usesJsx: false,
      transpiled: false,
    });

    const tsError = await transpileBrowserPreviewCode('const x: number = 1;', {
      language: 'typescript',
      tabNameOrPath: 'index.ts',
    });
    expect(tsError.ok).toBe(false);
    if (tsError.ok || 'cancelled' in tsError) return;
    expect(tsError.error.message).toMatch(/TypeScript transpilation error:.*offline wasm fetch/);

    const jsxError = await transpileBrowserPreviewCode('render(<div />);', {
      language: 'javascript',
      tabNameOrPath: 'App.jsx',
    });
    expect(jsxError.ok).toBe(false);
    if (jsxError.ok || 'cancelled' in jsxError) return;
    expect(jsxError.error.message).toMatch(/JSX transpilation error:.*offline wasm fetch/);
  });

  it('reports structured 1-based line and column on real esbuild syntax errors', async () => {
    const badTs = 'const a: number = 1;\nconst b: string = ;\n';
    const result = await transpileBrowserPreviewCode(badTs, {
      language: 'typescript',
      tabNameOrPath: 'broken.ts',
    });

    expect(result.ok).toBe(false);
    if (result.ok || 'cancelled' in result) return;
    expect(result.error.message).toMatch(/^TypeScript transpilation error:/);
    expect(result.error.line).toBe(2);
    expect(result.error.column).toBeGreaterThanOrEqual(1);
  });

  it('transpiles .ts generic arrows and angle-bracket assertions via ts loader before tsx fallback', async () => {
    const samples = [
      'const fn = <T>(x: T): T => x;\ndocument.body.textContent = fn("ok");',
      'enum E { A = 1 }\nconst fn = <T>(x: T): T => x;\nconsole.log(E.A, fn(2));',
      'const raw: unknown = "hi";\nconst s = <string>raw;\nconsole.log(s);',
    ];

    for (const sample of samples) {
      const result = await transpileBrowserPreviewCode(sample, {
        language: 'typescript',
        tabNameOrPath: 'generics.ts',
      });
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.transpiled).toBe(true);
      expect(result.usesJsx).toBe(false);
    }

    // Untitled .ts buffer containing JSX still falls back to tsx
    const untitledTsx = await transpileBrowserPreviewCode(
      'const title: string = "Hi";\nrender(<h1>{title}</h1>);',
      { language: 'typescript', tabNameOrPath: 'untitled.ts' }
    );
    expect(untitledTsx.ok).toBe(true);
    if (untitledTsx.ok) {
      expect(untitledTsx.usesJsx).toBe(true);
      expect(untitledTsx.js).toContain('__linguaJsx');
    }
  });

  it('keeps plain .js with HTML strings/comments + syntax errors or ESM imports verbatim without loading esbuild', async () => {
    const samples = [
      "document.body.innerHTML = '<h1>Hi</h1>'; const x = ;",
      'document.body.innerHTML = `<h1>Hi</h1>`; const x = ;',
      '// <div />\nconst x = ;',
      'import foo from "bar"; const a = x <y;',
      'export const a = x <y;',
    ];

    for (const sample of samples) {
      const result = await transpileBrowserPreviewCode(sample, {
        language: 'javascript',
        tabNameOrPath: 'scratch.js',
      });
      expect(result).toEqual({
        ok: true,
        js: sample,
        usesJsx: false,
        transpiled: false,
      });
    }

    expect(loadEsbuildMock).not.toHaveBeenCalled();
  });

  it('routes non-.tsx TypeScript with nested JSX matching RegExp flags straight to tsx without miscompiling as ts', async () => {
    const strip = vi.fn(async () => 'should-not-run');
    stubDesktopStrip(strip);

    const samples = [
      'const a = <div><span>1</span></div>\nrender(a)',
      'const a = <svg><g>1</g></svg>\nrender(a)',
      'const a = <i><b>1</b></i>\nrender(a)',
      'const a = <img><span>1</span></img>\nrender(a)',
    ];

    for (const sample of samples) {
      const result = await transpileBrowserPreviewCode(sample, {
        language: 'typescript',
        tabNameOrPath: 'untitled.ts',
      });
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.transpiled).toBe(true);
      expect(result.usesJsx).toBe(true);
      expect(result.js).toContain('__linguaJsx');
    }

    expect(strip).not.toHaveBeenCalled();
  });

  it('keeps plain JS with regex literals after ! or ; containing tag-like text on the fast path', () => {
    const samples = [
      'if (!/<div>/.test(s)) {} const x = ;',
      'const a = 1; /<div>/.test(s) const x = ;',
      'const a = ~/<div>/.test(s); const x = ;',
      'if (a) foo(); else /<div>/.test(s) const x = ;',
    ];

    for (const sample of samples) {
      const fast = tryPlainJsBrowserPreview(sample, {
        language: 'javascript',
        tabNameOrPath: 'scratch.js',
      });
      expect(fast).toEqual({
        ok: true,
        js: sample,
        usesJsx: false,
        transpiled: false,
      });
    }
  });

  it('transpiles non-.tsx TS casts and generics even when matching closing tags or <> appear in strings, comments, or regexes', async () => {
    const samples = [
      'const a = <string>x;\nconst html = "</string>";',
      'const f = <T>(x: T) => x;\n// </T>',
      'const ok = a</foo/.source.length;\nconst f = <T>(x: T) => x;',
      'if (ok) /<>/.test(s);\nconst f = <T>(x: T) => x;',
      'export default /<>/;\nconst a = <string>x;',
    ];

    for (const sample of samples) {
      const result = await transpileBrowserPreviewCode(sample, {
        language: 'typescript',
        tabNameOrPath: 'generics.ts',
      });
      expect(result.ok, sample).toBe(true);
      if (!result.ok) continue;
      expect(result.transpiled, sample).toBe(true);
      expect(result.usesJsx, sample).toBe(false);
    }

    // Desktop strip fast path is not bypassed by closing tags inside comments or strings
    const strip = vi.fn(async () => 'const a = x;\nconst html = "</string>";');
    stubDesktopStrip(strip);
    const fast = await transpileBrowserPreviewCode(
      'const a = <string>x;\nconst html = "</string>";',
      { language: 'typescript', tabNameOrPath: 'generics.ts' }
    );
    expect(strip).toHaveBeenCalledTimes(1);
    expect(fast).toEqual({
      ok: true,
      js: 'const a = x;\nconst html = "</string>";',
      usesJsx: false,
      transpiled: true,
    });
  });

  it('falls back from tsx to ts on non-.tsx TypeScript when strong JSX heuristics guess tsx and tsx fails', async () => {
    const transform = vi.fn(async (_code: string, opts: { loader: string }) => {
      if (opts.loader === 'tsx') {
        throw new Error('tsx parse failure');
      }
      return { code: 'const ok = true;\n' };
    });
    loadEsbuildMock.mockResolvedValue({ transform } as never);

    const recovered = await transpileBrowserPreviewCode('const el = <div />;', {
      language: 'typescript',
      tabNameOrPath: 'untitled.ts',
    });
    expect(recovered).toEqual({
      ok: true,
      js: 'const ok = true;\n',
      usesJsx: false,
      transpiled: true,
    });
    expect(transform.mock.calls.map((c) => c[1].loader)).toEqual(['tsx', 'ts']);

    // When both tsx and ts fail, preserve the primary tsx error
    transform.mockReset();
    transform.mockImplementation(async (_code: string, opts: { loader: string }) => {
      throw new Error(`${opts.loader} primary failure`);
    });
    const bothFailed = await transpileBrowserPreviewCode('const el = <div />;', {
      language: 'typescript',
      tabNameOrPath: 'untitled.ts',
    });
    expect(bothFailed.ok).toBe(false);
    if (!bothFailed.ok && !('cancelled' in bothFailed)) {
      expect(bothFailed.error.message).toContain('tsx primary failure');
    }

    // Explicit .tsx tabs do not fall back to ts
    transform.mockClear();
    const explicitTsx = await transpileBrowserPreviewCode('const el = <div />;', {
      language: 'typescript',
      tabNameOrPath: 'App.tsx',
    });
    expect(explicitTsx.ok).toBe(false);
    expect(transform.mock.calls.map((c) => c[1].loader)).toEqual(['tsx']);
  });
});
