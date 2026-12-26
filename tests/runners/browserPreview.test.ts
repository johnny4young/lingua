import { getSandboxDocument } from '../../src/renderer/runtime/sandboxDocument';
/**
 * BrowserPreviewRunner + iframe bridge tests.
 *
 * Coverage:
 *
 *   - Runner metadata (id / name / language / extensions).
 *   - `init()` flips `isReady()` to true; `stop()` is a safe no-op
 *     when no run is in flight.
 *   - The bridge script template owns the right pieces (the
 *     discriminator + the serializer + console / error /
 *     unhandledrejection / done forwarders).
 *   - `buildPreviewDocument` injects user code verbatim (with
 *     literal close-script-tag sequences escaped), splices in
 *     sibling sources, and carries the strict CSP meta tag.
 *   - `isBridgeMessage` accepts well-formed payloads and rejects
 *     spoofed shapes.
 *   - `execute()` rejects messages whose `origin` is not in the
 *     accept-set (`null` or our app origin) and messages whose
 *     `runId` does not match the active run.
 *   - `execute()` resolves on a `done` message, captures console
 *     entries inline, and seeds the rendered srcdoc with the sibling
 *     css / html tabs of the tab named by `context.tabId`.
 *   - Timeout: parent clears the iframe `srcdoc` and resolves with
 *     `runnerTimeoutResult`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const esbuildTransformMock = vi.fn(
  async (code: string, _options?: Record<string, unknown>) => ({
    code,
    warnings: [] as Array<{ text: string }>,
  })
);
const loadEsbuildMock = vi.fn(async () => ({
  transform: esbuildTransformMock,
}));

vi.mock('@/runners/esbuildLoader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/runners/esbuildLoader')>();
  return {
    ...actual,
    loadEsbuild: () => loadEsbuildMock(),
  };
});

import {
  BRIDGE_DISCRIMINATOR,
  IFRAME_CONTENT_SECURITY_POLICY,
  buildBridgeScript,
  buildDoneScript,
  buildJsxRuntimeScript,
  buildPreviewDocument,
  isBridgeMessage,
} from '@/components/BrowserPreview/iframeBridge';
import { BrowserPreviewRunner } from '@/runners/browserPreview';
import {
  registerBrowserPreviewActivator,
  setActiveBrowserPreviewIframe,
  _resetBrowserPreviewBridgeForTesting,
} from '@/runtime/browserPreviewBridge';
import { MAX_CONSOLE_ENTRIES } from '@/runners/limits';
import { collectBrowserPreviewSiblingSources } from '@/runtime/browserPreviewSiblings';
import { useEditorStore } from '@/stores/editorStore';
import { useSettingsStore } from '@/stores/settingsStore';
import type { ConsoleOutput, FileTab } from '@/types';

describe('BrowserPreviewRunner — metadata', () => {
  it('reports id / name / language / extensions', () => {
    const runner = new BrowserPreviewRunner();
    expect(runner.id).toBe('browser-preview');
    expect(runner.name).toBe('Browser preview');
    expect(runner.language).toBe('javascript');
    expect(runner.extensions).toEqual(['.js', '.mjs', '.jsx', '.ts', '.tsx']);
  });

  it('init() flips isReady', async () => {
    const runner = new BrowserPreviewRunner();
    expect(runner.isReady()).toBe(false);
    await runner.init();
    expect(runner.isReady()).toBe(true);
  });

  it('stop() is a no-op when no run is in flight', () => {
    const runner = new BrowserPreviewRunner();
    expect(() => runner.stop()).not.toThrow();
  });
});

describe('iframe bridge — buildBridgeScript', () => {
  it('embeds the runId as a JSON string literal so an injected quote cannot break out', () => {
    const trickyRunId = 'abc"; alert(1); var x="';
    const script = buildBridgeScript(trickyRunId);
    // The JSON-stringified runId carries the original text inside
    // escaped quotes — `alert(1)` appears as part of the literal,
    // never as standalone JS.
    expect(script).toContain(JSON.stringify(trickyRunId));
    // Anti-spoof: the assignment site uses the JSON-escaped literal
    // so the opening `"` of the user-supplied id is contained.
    // The literal text `alert(1)` is part of the safe JSON
    // contents; the structural guard is that the runId assignment
    // line cannot end early.
    expect(script).toMatch(/var RUN_ID = "[^\n]*";/u);
    // Same line carries the escaped opening quote — the raw
    // unescaped form `abc"; alert` does NOT appear anywhere.
    expect(script).not.toContain('abc"; alert');
  });

  it('installs console / error / unhandledrejection forwarders', () => {
    const script = buildBridgeScript('abc');
    expect(script).toContain('console[method]');
    expect(script).toContain("window.addEventListener('error'");
    expect(script).toContain("window.addEventListener('unhandledrejection'");
    expect(script).toContain(`__lingua: '${BRIDGE_DISCRIMINATOR}'`);
    // Captured console output should stay inside Lingua's console
    // model; forwarding to the iframe's original console would
    // pollute the app-level console-error gate for user code.
    expect(script).not.toContain('original.apply');
    expect(script).toContain('event.preventDefault()');
  });

  it('posts a ready signal at the end of the IIFE', () => {
    const script = buildBridgeScript('abc');
    expect(script).toContain("post({ type: 'ready' })");
  });
});

describe('iframe bridge — buildDoneScript', () => {
  it('posts a provisional done signal after synchronous script evaluation', () => {
    const script = buildDoneScript('abc');
    expect(script).toContain('Promise.resolve().then');
    expect(script).toContain("type: 'done'");
  });
});

function extractUserScriptSource(doc: string): string {
  const bodySection = doc.slice(doc.indexOf('<body>'));
  const bootstrapMatch = bodySection.match(/<script>\n([\s\S]*?)\n<\/script>/u);
  if (!bootstrapMatch) return '';
  let injectedSource = '';
  const fakeDoc = {
    createElement: () => ({ textContent: '' }),
    body: {
      appendChild: (node: { textContent: string }) => {
        injectedSource = node.textContent;
      },
    },
  };
  new Function('document', bootstrapMatch[1]!)(fakeDoc);
  return injectedSource;
}

describe('iframe bridge — buildPreviewDocument', () => {
  it('carries the strict CSP meta tag', () => {
    const doc = buildPreviewDocument({
      runId: 'run-1',
      userCode: 'console.log(1);',
    });
    expect(doc).toContain('http-equiv="Content-Security-Policy"');
    expect(doc).toContain(IFRAME_CONTENT_SECURITY_POLICY);
  });

  it('escapes a literal script close sequence inside user code so the tag does not break out', () => {
    // Build the close-script sequence from parts so this test file
    // itself does not embed a raw close tag (which would confuse
    // editor tooling that scans `.ts` for HTML-like patterns).
    const closeScript = ['<', '/', 'script', '>'].join('');
    const userCode = `const html = '${closeScript}';`;
    const doc = buildPreviewDocument({ runId: 'run-1', userCode });
    // `<` is escaped in the JSON bootstrap payload so HTML5 never sees `</script>`.
    expect(doc).toContain('\\u003c/script>');
    expect(extractUserScriptSource(doc)).toBe(userCode);
    // The user-script wrapper opening + closing tags still
    // balance (so the script payload is wrapped), and the
    // literal close from user code did not leak.
    const openTagCount = (doc.match(/<script>/gu) ?? []).length;
    const closeTagCount = (doc.match(/<\/script>/gu) ?? []).length;
    expect(openTagCount).toBe(closeTagCount);
  });

  it('splices sibling CSS into <style> and sibling HTML into <body>', () => {
    const doc = buildPreviewDocument({
      runId: 'run-1',
      userCode: 'console.log(1);',
      siblingCss: '.hello { color: red; }',
      siblingHtml: '<div id="seed">hello</div>',
    });
    expect(doc).toContain('<style>');
    expect(doc).toContain('.hello { color: red; }');
    expect(doc).toContain('<div id="seed">hello</div>');
  });

  it('omits the <style> block when no sibling CSS is supplied', () => {
    const doc = buildPreviewDocument({ runId: 'run-1', userCode: '' });
    expect(doc).not.toContain('<style>');
  });

  it('escapes a literal style close sequence inside sibling CSS so the tag does not break out', () => {
    // Mirror the script-close test: build the close-style sequence
    // from parts so the test source does not embed a raw close tag.
    const closeStyle = ['<', '/', 'style', '>'].join('');
    const doc = buildPreviewDocument({
      runId: 'run-1',
      userCode: '',
      siblingCss: `.hello { color: red; } ${closeStyle} body { background: red; }`,
    });
    // The escaped variant proves the substitution ran.
    expect(doc).toContain('<\\/style>');
    // The style wrapper opening + closing tags still balance, so a
    // stray close inside the sibling did not split the block.
    const openTagCount = (doc.match(/<style>/gu) ?? []).length;
    const closeTagCount = (doc.match(/<\/style>/gu) ?? []).length;
    expect(openTagCount).toBe(closeTagCount);
  });
});

describe('iframe bridge — isBridgeMessage type guard', () => {
  it('accepts a well-formed console message', () => {
    expect(
      isBridgeMessage({
        __lingua: BRIDGE_DISCRIMINATOR,
        runId: 'abc',
        type: 'console',
        method: 'log',
        args: ['hello', 'world'],
      })
    ).toBe(true);
  });

  it('accepts ready / done / error / unhandledrejection shapes', () => {
    const base = { __lingua: BRIDGE_DISCRIMINATOR, runId: 'abc' };
    expect(isBridgeMessage({ ...base, type: 'ready' })).toBe(true);
    expect(isBridgeMessage({ ...base, type: 'done' })).toBe(true);
    expect(
      isBridgeMessage({ ...base, type: 'error', message: 'boom', lineno: 3 })
    ).toBe(true);
    expect(
      isBridgeMessage({ ...base, type: 'unhandledrejection', message: 'x' })
    ).toBe(true);
  });

  it('rejects a console message without its payload shape (the old envelope-only hole)', () => {
    // Pre-hardening this passed the guard with no method/args at all —
    // user code in the srcdoc realm could post arbitrary non-string args
    // straight into console rendering.
    const base = { __lingua: BRIDGE_DISCRIMINATOR, runId: 'abc' };
    expect(isBridgeMessage({ ...base, type: 'console' })).toBe(false);
    expect(
      isBridgeMessage({ ...base, type: 'console', method: 'table', args: [] })
    ).toBe(false);
    expect(
      isBridgeMessage({
        ...base,
        type: 'console',
        method: 'log',
        args: [{ nested: 'object' }],
      })
    ).toBe(false);
  });

  it('rejects error messages with mistyped optional fields and unknown types', () => {
    const base = { __lingua: BRIDGE_DISCRIMINATOR, runId: 'abc' };
    expect(
      isBridgeMessage({ ...base, type: 'error', message: 'boom', lineno: '3' })
    ).toBe(false);
    expect(isBridgeMessage({ ...base, type: 'error' })).toBe(false);
    expect(isBridgeMessage({ ...base, type: 'spoofed' })).toBe(false);
  });

  it('rejects messages without the discriminator', () => {
    expect(isBridgeMessage({ runId: 'abc', type: 'ready' })).toBe(false);
  });

  it('rejects messages with a wrong discriminator', () => {
    expect(
      isBridgeMessage({ __lingua: 'other', runId: 'abc', type: 'ready' })
    ).toBe(false);
  });

  it('rejects messages without a runId', () => {
    expect(
      isBridgeMessage({ __lingua: BRIDGE_DISCRIMINATOR, type: 'ready' })
    ).toBe(false);
  });

  it('rejects null / non-object', () => {
    expect(isBridgeMessage(null)).toBe(false);
    expect(isBridgeMessage('hello')).toBe(false);
    expect(isBridgeMessage(undefined)).toBe(false);
  });
});

function tab(overrides: Partial<FileTab>): FileTab {
  return {
    id: overrides.id ?? `tab-${overrides.name ?? 'index'}`,
    name: overrides.name ?? 'index.js',
    language: overrides.language ?? 'javascript',
    content: overrides.content ?? '',
    isDirty: false,
    ...overrides,
  };
}

describe('browser preview sibling source collection', () => {
  it('uses assets from the active tab directory and ignores unrelated open files', () => {
    const active = tab({
      id: 'active',
      name: 'app.js',
      relativePath: 'playground/app.js',
      rootId: 'root-a',
    });
    const sources = collectBrowserPreviewSiblingSources(
      [
        active,
        tab({
          id: 'foreign-css',
          name: 'style.css',
          content: '.foreign { color: red; }',
          relativePath: 'other/style.css',
          rootId: 'root-a',
        }),
        tab({
          id: 'local-css',
          name: 'style.css',
          content: '.local { color: blue; }',
          relativePath: 'playground/style.css',
          rootId: 'root-a',
        }),
        tab({
          id: 'local-html',
          name: 'index.html',
          language: 'javascript',
          content: '<main id="preview"></main>',
          relativePath: 'playground/index.html',
          rootId: 'root-a',
        }),
      ],
      active
    );

    expect(sources).toEqual({
      css: '.local { color: blue; }',
      html: '<main id="preview"></main>',
    });
  });

  it('prefers same-basename assets before generic same-directory assets', () => {
    const active = tab({
      id: 'active',
      name: 'card.ts',
      language: 'typescript',
      relativePath: 'demo/card.ts',
      rootId: 'root-a',
    });
    const sources = collectBrowserPreviewSiblingSources(
      [
        active,
        tab({
          id: 'generic-css',
          name: 'style.css',
          content: '.generic { color: red; }',
          relativePath: 'demo/style.css',
          rootId: 'root-a',
        }),
        tab({
          id: 'same-base-css',
          name: 'card.css',
          content: '.card { color: green; }',
          relativePath: 'demo/card.css',
          rootId: 'root-a',
        }),
      ],
      active
    );

    expect(sources.css).toBe('.card { color: green; }');
  });
});

// Helpers for the runner-execute integration tests.

function createFakeIframe(): HTMLIFrameElement {
  // jsdom-friendly: real iframe element so the runner's srcdoc
  // assignment works without polyfills. We intercept the
  // assignment so the test can drive postMessages directly.
  const iframe = document.createElement('iframe');
  document.body.appendChild(iframe);
  return iframe;
}

function postBridgeMessage(
  payload: object,
  options: { origin?: string } = {}
): void {
  // Fire a synthetic MessageEvent so the runner's `window.message`
  // listener picks it up. jsdom dispatches the event on
  // `window`; the runner's `addEventListener` is registered there.
  const event = new MessageEvent('message', {
    data: payload,
    origin: options.origin ?? 'null',
    source: document.querySelector('iframe')?.contentWindow,
  });
  window.dispatchEvent(event);
}

function resetBody(): void {
  // Replace children rather than touching innerHTML so this
  // helper does not look like an unsafe write to static
  // analyzers.
  document.body.replaceChildren();
}

describe('BrowserPreviewRunner — execute()', () => {
  const initialEditor = useEditorStore.getState();
  const initialSettings = useSettingsStore.getState();

  beforeEach(() => {
    _resetBrowserPreviewBridgeForTesting();
    resetBody();
    esbuildTransformMock.mockReset();
    esbuildTransformMock.mockImplementation(async (code: string) => ({
      code,
      warnings: [],
    }));
    loadEsbuildMock.mockReset();
    loadEsbuildMock.mockImplementation(async () => ({
      transform: esbuildTransformMock,
    }));
  });

  afterEach(() => {
    _resetBrowserPreviewBridgeForTesting();
    resetBody();
    useEditorStore.setState(initialEditor, true);
    useSettingsStore.setState(initialSettings, true);
    vi.useRealTimers();
  });

  it('surfaces a clear error when the panel never mounts after activation', async () => {
    vi.useFakeTimers();
    const activator = vi.fn();
    registerBrowserPreviewActivator(activator);
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const promise = runner.execute('console.log(1);');
    await vi.advanceTimersByTimeAsync(1_499);
    let settled = false;
    void promise.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await promise;
    expect(activator).toHaveBeenCalledWith('browser-preview');
    expect(result.error?.message).toMatch(/panel|not mounted/i);
    expect(result.stderr.length).toBeGreaterThan(0);
  });

  it('runs once the activated preview tab mounts its iframe', async () => {
    const iframe = createFakeIframe();
    registerBrowserPreviewActivator(() => {
      queueMicrotask(() => setActiveBrowserPreviewIframe(iframe));
    });
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const promise = runner.execute('console.log("mounted");');
    await vi.waitFor(() => expect(getSandboxDocument(iframe)).toContain('mounted'));
    const runId = getSandboxDocument(iframe).match(/var RUN_ID = "([^"]+)";/u)![1]!;
    postBridgeMessage({ __lingua: BRIDGE_DISCRIMINATOR, runId, type: 'done' });
    const result = await promise;
    expect(result.kind).toBe('success');
  });

  it('stop() while waiting for the panel settles as stopped', async () => {
    registerBrowserPreviewActivator(vi.fn());
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const promise = runner.execute('console.log(1);');
    await Promise.resolve();
    runner.stop();
    const result = await promise;
    expect(result.kind).toBe('stopped');
    expect(result.cancelled).toBe(true);
    // A later mount must not resurrect the stopped run.
    const iframe = createFakeIframe();
    setActiveBrowserPreviewIframe(iframe);
    expect(getSandboxDocument(iframe)).toBe('');
  });

  it('a live refresh with the panel hidden neither switches tabs nor reports an error', async () => {
    const activator = vi.fn();
    registerBrowserPreviewActivator(activator);
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const result = await runner.execute('console.log(1);', {
      tabId: 'hidden-tab',
      preserveBrowserPreviewOnFailure: true,
    });
    expect(activator).not.toHaveBeenCalled();
    expect(result.kind).toBe('stopped');
    expect(result.error).toBeUndefined();
    expect(result.stderr).toEqual([]);
  });

  it('a live refresh into a mounted panel does not switch bottom tabs', async () => {
    const activator = vi.fn();
    registerBrowserPreviewActivator(activator);
    const iframe = createFakeIframe();
    setActiveBrowserPreviewIframe(iframe);
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const promise = runner.execute('// refresh', { preserveBrowserPreviewOnFailure: true });
    await Promise.resolve();
    const runId = getSandboxDocument(iframe).match(/var RUN_ID = "([^"]+)";/u)![1]!;
    postBridgeMessage({ __lingua: BRIDGE_DISCRIMINATOR, runId, type: 'done' });
    expect((await promise).kind).toBe('success');
    expect(activator).not.toHaveBeenCalled();
  });

  it('stops the run when the panel unmounts mid-run instead of waiting for the deadline', async () => {
    vi.useFakeTimers();
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const iframe = createFakeIframe();
    setActiveBrowserPreviewIframe(iframe);
    const promise = runner.execute('while (true) {}', { timeout: 30_000 });
    await Promise.resolve();
    setActiveBrowserPreviewIframe(null);
    await vi.advanceTimersByTimeAsync(0);
    const result = await promise;
    expect(result.kind).toBe('stopped');
  });

  it('streams only capped console entries plus one truncation notice', async () => {
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const iframe = createFakeIframe();
    setActiveBrowserPreviewIframe(iframe);
    const streamed: ConsoleOutput[] = [];
    const promise = runner.execute('// flood', { onConsole: output => streamed.push(output) });
    await Promise.resolve();
    const runId = getSandboxDocument(iframe).match(/var RUN_ID = "([^"]+)";/u)![1]!;
    for (let i = 0; i < MAX_CONSOLE_ENTRIES + 200; i += 1) {
      postBridgeMessage({ __lingua: BRIDGE_DISCRIMINATOR, runId, type: 'console', method: 'log', args: [`l${i}`] });
    }
    postBridgeMessage({ __lingua: BRIDGE_DISCRIMINATOR, runId, type: 'console', method: 'error', args: ['x'.repeat(256 * 1024 + 1)] });
    postBridgeMessage({ __lingua: BRIDGE_DISCRIMINATOR, runId, type: 'console', method: 'error', args: ['after-cap'] });
    postBridgeMessage({ __lingua: BRIDGE_DISCRIMINATOR, runId, type: 'done' });
    const result = await promise;
    const stdoutStreamed = streamed.filter(output => output.type !== 'error');
    expect(stdoutStreamed).toHaveLength(MAX_CONSOLE_ENTRIES + 1);
    expect(stdoutStreamed.at(-1)).toBe(result.stdout[MAX_CONSOLE_ENTRIES - 1]);
    expect(streamed.filter(output => output.type === 'error')).toEqual(result.stderr);
  });

  it('resolves on a done message and captures console output', async () => {
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const iframe = createFakeIframe();
    setActiveBrowserPreviewIframe(iframe);

    const promise = runner.execute('console.log("hello");');

    // Wait one tick so the runner has assigned srcdoc + attached
    // the message listener.
    await Promise.resolve();
    const srcdoc = getSandboxDocument(iframe);
    expect(extractUserScriptSource(srcdoc)).toContain('console.log("hello");');

    // Extract the runId the runner is listening for. The bridge
    // script in srcdoc carries it as a JSON literal; we grep.
    const runIdMatch = srcdoc.match(/var RUN_ID = "([^"]+)";/u);
    expect(runIdMatch).not.toBeNull();
    const runId = runIdMatch![1]!;

    // Bridge announces ready, then a console log, then done.
    postBridgeMessage({
      __lingua: BRIDGE_DISCRIMINATOR,
      runId,
      type: 'ready',
    });
    postBridgeMessage({
      __lingua: BRIDGE_DISCRIMINATOR,
      runId,
      type: 'console',
      method: 'log',
      args: ['hello'],
    });
    postBridgeMessage({
      __lingua: BRIDGE_DISCRIMINATOR,
      runId,
      type: 'done',
    });

    const result = await promise;
    expect(result.stdout).toHaveLength(1);
    expect(result.stdout[0]?.args).toEqual(['hello']);
    expect(result.error).toBeUndefined();
  });

  it('excludes the post-done rejection grace window from execution time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const runner = new BrowserPreviewRunner();
      await runner.init();
      const iframe = createFakeIframe();
      setActiveBrowserPreviewIframe(iframe);
      const promise = runner.execute('// quick');
      await Promise.resolve();
      const runId = getSandboxDocument(iframe).match(/var RUN_ID = "([^"]+)";/u)![1]!;
      postBridgeMessage({ __lingua: BRIDGE_DISCRIMINATOR, runId, type: 'ready' });
      postBridgeMessage({ __lingua: BRIDGE_DISCRIMINATOR, runId, type: 'done' });
      await vi.advanceTimersByTimeAsync(1_000);
      const result = await promise;
      expect(result.error).toBeUndefined();
      expect(result.executionTime).toBeLessThan(10);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops messages with a foreign runId', async () => {
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const iframe = createFakeIframe();
    setActiveBrowserPreviewIframe(iframe);

    const promise = runner.execute('// noop');
    await Promise.resolve();
    const srcdoc = getSandboxDocument(iframe);
    const runId = srcdoc.match(/var RUN_ID = "([^"]+)";/u)![1]!;

    // Spoofed message — bypassed.
    postBridgeMessage({
      __lingua: BRIDGE_DISCRIMINATOR,
      runId: 'attacker-guess',
      type: 'console',
      method: 'error',
      args: ['leaked'],
    });
    // Real done message.
    postBridgeMessage({
      __lingua: BRIDGE_DISCRIMINATOR,
      runId,
      type: 'done',
    });

    const result = await promise;
    expect(result.stderr).toEqual([]);
  });

  it('drops messages with a non-allowed origin', async () => {
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const iframe = createFakeIframe();
    setActiveBrowserPreviewIframe(iframe);

    const promise = runner.execute('// noop');
    await Promise.resolve();
    const srcdoc = getSandboxDocument(iframe);
    const runId = srcdoc.match(/var RUN_ID = "([^"]+)";/u)![1]!;

    // Hostile origin — bypassed even with correct runId.
    postBridgeMessage(
      {
        __lingua: BRIDGE_DISCRIMINATOR,
        runId,
        type: 'console',
        method: 'error',
        args: ['hostile'],
      },
      { origin: 'https://attacker.example' }
    );
    postBridgeMessage({
      __lingua: BRIDGE_DISCRIMINATOR,
      runId,
      type: 'done',
    });

    const result = await promise;
    expect(result.stderr).toEqual([]);
  });

  it('captures errors and surfaces them as stderr + executionError', async () => {
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const iframe = createFakeIframe();
    setActiveBrowserPreviewIframe(iframe);

    const promise = runner.execute('throw new Error("boom");');
    await Promise.resolve();
    const runId = getSandboxDocument(iframe).match(/var RUN_ID = "([^"]+)";/u)![1]!;

    postBridgeMessage({
      __lingua: BRIDGE_DISCRIMINATOR,
      runId,
      type: 'error',
      message: 'boom',
      stack: 'Error: boom\n  at <anonymous>',
    });
    postBridgeMessage({
      __lingua: BRIDGE_DISCRIMINATOR,
      runId,
      type: 'done',
    });

    const result = await promise;
    expect(result.error?.message).toBe('boom');
    expect(result.stderr.length).toBeGreaterThan(0);
  });

  it('keeps done provisional so an immediate rejected Promise is not lost', async () => {
    vi.useFakeTimers();
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const iframe = createFakeIframe();
    setActiveBrowserPreviewIframe(iframe);

    const promise = runner.execute('Promise.reject(new Error("rejected"));');
    await Promise.resolve();
    const runId = getSandboxDocument(iframe).match(/var RUN_ID = "([^"]+)";/u)![1]!;
    postBridgeMessage({ __lingua: BRIDGE_DISCRIMINATOR, runId, type: 'done' });
    postBridgeMessage({
      __lingua: BRIDGE_DISCRIMINATOR,
      runId,
      type: 'unhandledrejection',
      message: 'Error: rejected',
    });

    await vi.advanceTimersByTimeAsync(100);
    const result = await promise;
    expect(result.kind).toBe('error');
    expect(result.error?.message).toContain('rejected');
    expect(result.stderr).toHaveLength(1);
  });

  it('does not let a superseded run settle after done and mutate the next run', async () => {
    vi.useFakeTimers();
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const iframe = createFakeIframe();
    setActiveBrowserPreviewIframe(iframe);

    const first = runner.execute('Promise.reject(new Error("old"));');
    await Promise.resolve();
    const firstRunId = getSandboxDocument(iframe).match(/var RUN_ID = "([^"]+)";/u)![1]!;
    postBridgeMessage({ __lingua: BRIDGE_DISCRIMINATOR, runId: firstRunId, type: 'done' });

    const second = runner.execute('document.body.textContent = "new";');
    await Promise.resolve();
    const secondRunId = getSandboxDocument(iframe).match(/var RUN_ID = "([^"]+)";/u)![1]!;
    postBridgeMessage({
      __lingua: BRIDGE_DISCRIMINATOR,
      runId: firstRunId,
      type: 'unhandledrejection',
      message: 'Error: old',
    });
    postBridgeMessage({ __lingua: BRIDGE_DISCRIMINATOR, runId: secondRunId, type: 'done' });

    await vi.advanceTimersByTimeAsync(100);
    expect((await first).kind).toBe('stopped');
    expect((await second).kind).toBe('success');
    expect(extractUserScriptSource(getSandboxDocument(iframe))).toContain('textContent = "new"');
  });

  it('keeps the last successful DOM when a silent refresh throws', async () => {
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const iframe = createFakeIframe();
    setActiveBrowserPreviewIframe(iframe);

    const firstRun = runner.execute(
      'document.body.textContent = "stable";',
      { tabId: 'stable-tab', preserveBrowserPreviewOnFailure: true }
    );
    await Promise.resolve();
    const stableDocument = getSandboxDocument(iframe);
    const firstRunId = stableDocument.match(/var RUN_ID = "([^"]+)";/u)![1]!;
    postBridgeMessage({
      __lingua: BRIDGE_DISCRIMINATOR,
      runId: firstRunId,
      type: 'done',
    });
    await firstRun;

    const failedRefresh = runner.execute('throw new Error("new failure");', {
      tabId: 'stable-tab',
      preserveBrowserPreviewOnFailure: true,
    });
    await Promise.resolve();
    const failedRunId = getSandboxDocument(iframe).match(/var RUN_ID = "([^"]+)";/u)![1]!;
    postBridgeMessage({
      __lingua: BRIDGE_DISCRIMINATOR,
      runId: failedRunId,
      type: 'error',
      message: 'new failure',
    });
    postBridgeMessage({
      __lingua: BRIDGE_DISCRIMINATOR,
      runId: failedRunId,
      type: 'done',
    });

    const result = await failedRefresh;
    expect(result.error?.message).toBe('new failure');
    expect(getSandboxDocument(iframe)).toBe(stableDocument);
  });

  it('never restores another tab\'s successful document after a failed refresh', async () => {
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const iframe = createFakeIframe();
    setActiveBrowserPreviewIframe(iframe);

    const first = runner.execute('document.body.textContent = "tab A private";', {
      tabId: 'tab-a',
      preserveBrowserPreviewOnFailure: true,
    });
    await Promise.resolve();
    const firstRunId = getSandboxDocument(iframe).match(/var RUN_ID = "([^"]+)";/u)![1]!;
    postBridgeMessage({ __lingua: BRIDGE_DISCRIMINATOR, runId: firstRunId, type: 'done' });
    await first;

    const second = runner.execute('throw new Error("tab B failed");', {
      tabId: 'tab-b',
      preserveBrowserPreviewOnFailure: true,
    });
    await Promise.resolve();
    const secondRunId = getSandboxDocument(iframe).match(/var RUN_ID = "([^"]+)";/u)![1]!;
    postBridgeMessage({
      __lingua: BRIDGE_DISCRIMINATOR,
      runId: secondRunId,
      type: 'error',
      message: 'tab B failed',
    });
    postBridgeMessage({ __lingua: BRIDGE_DISCRIMINATOR, runId: secondRunId, type: 'done' });
    expect((await second).kind).toBe('error');
    expect(getSandboxDocument(iframe)).toBe('');
  });

  it('does not treat two anonymous runs as one trusted document owner', async () => {
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const iframe = createFakeIframe();
    setActiveBrowserPreviewIframe(iframe);

    const first = runner.execute('document.body.textContent = "anonymous private";');
    await Promise.resolve();
    const firstRunId = getSandboxDocument(iframe).match(/var RUN_ID = "([^"]+)";/u)![1]!;
    postBridgeMessage({ __lingua: BRIDGE_DISCRIMINATOR, runId: firstRunId, type: 'done' });
    await first;

    const second = runner.execute('throw new Error("anonymous failure");', {
      preserveBrowserPreviewOnFailure: true,
    });
    await Promise.resolve();
    const secondRunId = getSandboxDocument(iframe).match(/var RUN_ID = "([^"]+)";/u)![1]!;
    postBridgeMessage({
      __lingua: BRIDGE_DISCRIMINATOR,
      runId: secondRunId,
      type: 'error',
      message: 'anonymous failure',
    });
    postBridgeMessage({ __lingua: BRIDGE_DISCRIMINATOR, runId: secondRunId, type: 'done' });
    await second;
    expect(getSandboxDocument(iframe)).toBe('');
  });

  it('restores the last successful DOM into a remounted preview iframe', async () => {
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const firstIframe = createFakeIframe();
    setActiveBrowserPreviewIframe(firstIframe);

    const firstRun = runner.execute('document.body.textContent = "stable";', {
      tabId: 'remounted-tab',
    });
    await Promise.resolve();
    const stableDocument = getSandboxDocument(firstIframe);
    const firstRunId = stableDocument.match(/var RUN_ID = "([^"]+)";/u)![1]!;
    postBridgeMessage({
      __lingua: BRIDGE_DISCRIMINATOR,
      runId: firstRunId,
      type: 'done',
    });
    await firstRun;

    firstIframe.remove();
    const remountedIframe = createFakeIframe();
    setActiveBrowserPreviewIframe(remountedIframe);
    const failedRefresh = runner.execute('throw new Error("remount failure");', {
      tabId: 'remounted-tab',
      preserveBrowserPreviewOnFailure: true,
    });
    await Promise.resolve();
    const failedRunId = getSandboxDocument(remountedIframe).match(
      /var RUN_ID = "([^"]+)";/u
    )![1]!;
    postBridgeMessage({
      __lingua: BRIDGE_DISCRIMINATOR,
      runId: failedRunId,
      type: 'error',
      message: 'remount failure',
    });
    postBridgeMessage({
      __lingua: BRIDGE_DISCRIMINATOR,
      runId: failedRunId,
      type: 'done',
    });

    const result = await failedRefresh;
    expect(result.error?.message).toBe('remount failure');
    expect(getSandboxDocument(remountedIframe)).toBe(stableDocument);
  });

  it('seeds the sibling css and html tabs of the tab named by context.tabId', async () => {
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const iframe = createFakeIframe();
    setActiveBrowserPreviewIframe(iframe);
    const active = tab({
      id: 'active',
      name: 'app.js',
      relativePath: 'demo/app.js',
      rootId: 'root-a',
    });
    useEditorStore.setState({
      tabs: [
        active,
        tab({
          id: 'css',
          name: 'style.css',
          content: '.seeded { color: teal; }',
          relativePath: 'demo/style.css',
          rootId: 'root-a',
        }),
        tab({
          id: 'html',
          name: 'index.html',
          content: '<p id="seeded">hi</p>',
          relativePath: 'demo/index.html',
          rootId: 'root-a',
        }),
      ],
      activeTabId: 'active',
    });

    const promise = runner.execute('// noop', { tabId: 'active' });
    await Promise.resolve();
    const srcdoc = getSandboxDocument(iframe);
    expect(srcdoc).toContain('.seeded { color: teal; }');
    expect(srcdoc).toContain('<p id="seeded">hi</p>');

    const runId = srcdoc.match(/var RUN_ID = "([^"]+)";/u)![1]!;
    postBridgeMessage({
      __lingua: BRIDGE_DISCRIMINATOR,
      runId,
      type: 'done',
    });
    await promise;
  });

  it('reads the seed at execute time, so the next run sees the edited sibling', async () => {
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const iframe = createFakeIframe();
    setActiveBrowserPreviewIframe(iframe);
    const active = tab({ id: 'active', name: 'app.js' });
    const css = tab({ id: 'css', name: 'style.css', content: '.first { color: red; }' });
    useEditorStore.setState({ tabs: [active, css], activeTabId: 'active' });

    const first = runner.execute('// noop', { tabId: 'active' });
    await Promise.resolve();
    expect(getSandboxDocument(iframe)).toContain('.first { color: red; }');
    runner.stop();
    await first;

    useEditorStore.setState({
      tabs: [active, { ...css, content: '.second { color: blue; }' }],
      activeTabId: 'active',
    });
    const second = runner.execute('// noop', { tabId: 'active' });
    await Promise.resolve();
    expect(getSandboxDocument(iframe)).toContain('.second { color: blue; }');
    expect(getSandboxDocument(iframe)).not.toContain('.first { color: red; }');
    runner.stop();
    await second;
  });

  it('runs without a seed when the context names no tab or the lookup throws', async () => {
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const iframe = createFakeIframe();
    setActiveBrowserPreviewIframe(iframe);
    useEditorStore.setState({
      tabs: [
        tab({ id: 'active', name: 'app.js' }),
        tab({ id: 'css', name: 'style.css', content: '.unseeded { color: red; }' }),
      ],
      activeTabId: 'active',
    });

    // No tabId: the manager execute path (benchmarks) never names a tab.
    const anonymous = runner.execute('// noop');
    await Promise.resolve();
    expect(getSandboxDocument(iframe)).not.toContain('.unseeded');
    runner.stop();
    await anonymous;

    // A throwing store read degrades to a plain run instead of failing it.
    const getState = vi.spyOn(useEditorStore, 'getState').mockImplementationOnce(() => {
      throw new Error('store unavailable');
    });
    const degraded = runner.execute('// noop', { tabId: 'active' });
    await Promise.resolve();
    const srcdoc = getSandboxDocument(iframe);
    expect(srcdoc).not.toContain('.unseeded');
    getState.mockRestore();

    const runId = srcdoc.match(/var RUN_ID = "([^"]+)";/u)![1]!;
    postBridgeMessage({
      __lingua: BRIDGE_DISCRIMINATOR,
      runId,
      type: 'done',
    });
    await expect(degraded).resolves.toMatchObject({ kind: 'success' });
  });

  it('times out by clearing srcdoc + resolving with the timeout result', async () => {
    vi.useFakeTimers();
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const iframe = createFakeIframe();
    setActiveBrowserPreviewIframe(iframe);

    const promise = runner.execute('while(true){}', { timeout: 500 });
    // Pump the microtask queue so srcdoc has been assigned and the
    // setTimeout is scheduled.
    await Promise.resolve();
    expect(getSandboxDocument(iframe).length).toBeGreaterThan(0);

    vi.advanceTimersByTime(600);
    const result = await promise;
    expect(getSandboxDocument(iframe)).toBe('');
    expect(result.error?.message).toMatch(/timed out/i);
  });

  it.each([
    ['typescript', 'quick', 5_000],
    ['javascript', 'long', 120_000],
  ])('times out a %s tab on its own preset', async (language, timeoutPreset, timeoutMs) => {
    vi.useFakeTimers();
    useSettingsStore.setState({
      runtimeTimeoutPresetByLanguage: { javascript: 'long', typescript: 'quick' },
    });
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const iframe = createFakeIframe();
    setActiveBrowserPreviewIframe(iframe);

    const promise = runner.execute('while(true){}', { language });
    for (let i = 0; i < 8 && !getSandboxDocument(iframe); i++) {
      await Promise.resolve();
    }
    expect(getSandboxDocument(iframe).length).toBeGreaterThan(0);
    vi.advanceTimersByTime(120_000);
    await expect(promise).resolves.toMatchObject({ kind: 'timeout', timeoutPreset, timeoutMs });
  });

  it('restores the last successful DOM when a silent refresh times out', async () => {
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const iframe = createFakeIframe();
    setActiveBrowserPreviewIframe(iframe);

    const firstRun = runner.execute('document.body.textContent = "stable";', {
      tabId: 'timeout-tab',
    });
    await Promise.resolve();
    const stableDocument = getSandboxDocument(iframe);
    const firstRunId = stableDocument.match(/var RUN_ID = "([^"]+)";/u)![1]!;
    postBridgeMessage({
      __lingua: BRIDGE_DISCRIMINATOR,
      runId: firstRunId,
      type: 'done',
    });
    await firstRun;

    vi.useFakeTimers();
    const timedOutRefresh = runner.execute('while (true) {}', {
      tabId: 'timeout-tab',
      timeout: 500,
      preserveBrowserPreviewOnFailure: true,
    });
    await Promise.resolve();
    vi.advanceTimersByTime(600);

    const result = await timedOutRefresh;
    expect(result.error?.message).toMatch(/timed out/i);
    expect(getSandboxDocument(iframe)).toBe(stableDocument);
  });

  it('stop() during an in-flight run cancels the promise', async () => {
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const iframe = createFakeIframe();
    setActiveBrowserPreviewIframe(iframe);

    const promise = runner.execute('// long');
    await Promise.resolve();
    runner.stop();
    const result = await promise;
    expect(result.cancelled).toBe(true);
    expect(getSandboxDocument(iframe)).toBe('');
  });
});

describe('iframe bridge — buildJsxRuntimeScript & includeJsxRuntime', () => {
  afterEach(() => {
    resetBody();
    const win = window as unknown as Record<string, unknown>;
    delete win.__linguaJsx;
    delete win.__linguaFragment;
    delete win.render;
  });

  it('keeps plain JS preview documents identical when includeJsxRuntime is omitted or false', () => {
    const omitted = buildPreviewDocument({ runId: 'run-1', userCode: 'console.log(1);' });
    const explicitFalse = buildPreviewDocument({
      runId: 'run-1',
      userCode: 'console.log(1);',
      includeJsxRuntime: false,
    });
    expect(omitted).toBe(explicitFalse);
    expect(omitted).not.toContain('__linguaJsx');
  });

  it('injects the JSX runtime script after the bridge script and preserves CSP + </script> escaping', () => {
    const closeScript = ['<', '/', 'script', '>'].join('');
    const doc = buildPreviewDocument({
      runId: 'run-1',
      userCode: `render(__linguaJsx("div", null, "${closeScript}"));`,
      includeJsxRuntime: true,
    });
    expect(doc).toContain(IFRAME_CONTENT_SECURITY_POLICY);
    expect(doc).toContain('__linguaJsx');
    expect(doc).toContain('\\u003c/script>');
    expect(extractUserScriptSource(doc)).toBe(
      `render(__linguaJsx("div", null, "${closeScript}"));`
    );
    const bridgeIdx = doc.indexOf("post({ type: 'ready' })");
    const jsxIdx = doc.indexOf('window.__linguaJsx');
    const userIdx = doc.indexOf('render(__linguaJsx');
    expect(bridgeIdx).toBeGreaterThan(-1);
    expect(jsxIdx).toBeGreaterThan(bridgeIdx);
    expect(userIdx).toBeGreaterThan(jsxIdx);
    const openTags = (doc.match(/<script>/gu) ?? []).length;
    const closeTags = (doc.match(/<\/script>/gu) ?? []).length;
    expect(openTags).toBe(closeTags);
  });

  it('escapes whitespace/slash close-script, HTML comments, and close-style without altering JS string values', () => {
    const closeScriptSpace = ['<', '/', 'script', ' >'].join('');
    const closeScriptSlash = ['<', '/', 'script', '/>'].join('');
    const htmlCommentScript = ['<!', '-- <scr', 'ipt>'].join('');
    const closeStyleSpace = ['<', '/', 'style', ' >'].join('');
    const userCode = `const a = "${closeScriptSpace}"; const b = "${closeScriptSlash}"; const c = "${htmlCommentScript}";`;
    const doc = buildPreviewDocument({
      runId: 'run-escape',
      userCode,
      siblingCss: `body::after { content: "${closeStyleSpace}"; }`,
    });

    // No raw HTML5 script/style breakouts or script-data double-escape sequences
    const bodySection = doc.slice(doc.indexOf('<body>'));
    const userScriptMatch = bodySection.match(/<script>\n([\s\S]*?)\n<\/script>/u);
    expect(userScriptMatch).not.toBeNull();
    const bootstrapBody = userScriptMatch![1]!;
    expect(bootstrapBody).not.toMatch(/<\/script(?=[\s/>])/iu);
    expect(bootstrapBody).not.toContain('<!--');

    const styleMatch = doc.match(/<style>[\s\S]*?<\/style>/u);
    expect(styleMatch).not.toBeNull();
    const styleBody = styleMatch![0].slice('<style>'.length, -'</style>'.length);
    expect(styleBody).not.toMatch(/<\/style(?=[\s/>])/iu);

    // Delivered JS source and string literals must evaluate back to the exact original strings
    const deliveredSource = extractUserScriptSource(doc);
    expect(deliveredSource).toBe(userCode);
    const evaluated = new Function(
      `'use strict'; ${deliveredSource}; return [a, b, c];`
    )() as string[];
    expect(evaluated).toEqual([closeScriptSpace, closeScriptSlash, htmlCommentScript]);
  });

  it('delivers byte-exact JS for non-string <!-- and </script sequences without breaking valid syntax', () => {
    const closeScriptRegex = ['1<', '/', 'script', '/i'].join('');
    const htmlComment = ['<!', '--'].join('');
    const cases = [
      {
        code: `let a = 1, b = 1; return a${htmlComment}b;`,
        expected: 1,
      },
      {
        code: `return /${htmlComment}/u.test("${htmlComment}");`,
        expected: true,
      },
      {
        code: `return /${htmlComment}/v.test("${htmlComment}");`,
        expected: true,
      },
      {
        code: `return String.raw\`${htmlComment}\`;`,
        expected: htmlComment,
      },
      {
        code: `return ${closeScriptRegex} ? 1 : 0;`,
        expected: 0,
      },
    ];

    for (const { code, expected } of cases) {
      const doc = buildPreviewDocument({ runId: 'run-exact', userCode: code });
      const bodySection = doc.slice(doc.indexOf('<body>'));
      expect(bodySection).not.toContain(htmlComment);
      const openTags = (doc.match(/<script>/gu) ?? []).length;
      const closeTags = (doc.match(/<\/script>/gu) ?? []).length;
      expect(openTags).toBe(closeTags);

      // Extract the bootstrap script right after <body> and execute it against a minimal DOM stub
      const bootstrapMatch = bodySection.match(/<script>\n([\s\S]*?)\n<\/script>/u);
      expect(bootstrapMatch).not.toBeNull();
      const bootstrapBody = bootstrapMatch![1]!;
      let injectedSource = '';
      if (bootstrapBody.includes('createElement')) {
        const fakeDoc = {
          createElement: () => ({ textContent: '' }),
          body: {
            appendChild: (node: { textContent: string }) => {
              injectedSource = node.textContent;
            },
          },
        };
        new Function('document', bootstrapBody)(fakeDoc);
      } else {
        injectedSource = bootstrapBody;
      }
      expect(injectedSource).toBe(code);
      expect(new Function(injectedSource)()).toBe(expected);
    }
  });

  it('executes HTML, styles, events, refs, fragments, components, render(), and SVG safely', () => {
    const runtimeScript = buildJsxRuntimeScript();
    // Execute the IIFE so globals attach to `window` as in an inline <script>.
    new Function(runtimeScript)();

    const win = window as unknown as {
      __linguaJsx: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => Node;
      __linguaFragment: symbol;
      render: (node: unknown, target?: Element) => void;
    };

    const clicks: string[] = [];
    let fnRefEl: Element | null = null;
    const objRef: { current: Element | null } = { current: null };

    const Card = (props: { title: string; children?: unknown }) =>
      win.__linguaJsx(
        'section',
        {
          className: 'card',
          htmlFor: 'field-1',
          disabled: true,
          hidden: false,
          ref: (el: Element) => {
            fnRefEl = el;
          },
          style: {
            width: 120,
            opacity: 0.5,
            zIndex: 10,
            aspectRatio: 1.5,
            gridRow: 2,
            gridColumn: 1,
            animationIterationCount: 3,
            '--accent': '#2563eb',
            color: undefined,
          },
          onClick: () => clicks.push('click'),
          onDoubleClick: () => clicks.push('dblclick'),
          dangerouslySetInnerHTML: { __html: '<img src=x onerror=alert(1)>' },
          innerHTML: '<b>bad</b>',
          outerHTML: '<b>bad</b>',
        },
        win.__linguaJsx('h1', { ref: objRef }, props.title),
        props.children
      );

    const svgTree = win.__linguaJsx(
      'svg',
      { viewBox: '0 0 100 50', preserveAspectRatio: 'xMidYMid meet' },
      win.__linguaJsx(
        'defs',
        null,
        win.__linguaJsx('linearGradient', { id: 'g1' }),
        win.__linguaJsx(
          'filter',
          { id: 'f1' },
          win.__linguaJsx('feGaussianBlur', { stdDeviation: '2' })
        ),
        win.__linguaJsx('mask', { maskUnits: 'userSpaceOnUse' }),
        win.__linguaJsx('pattern', { patternContentUnits: 'objectBoundingBox' })
      ),
      win.__linguaJsx('rect', {
        x: 0,
        y: 0,
        width: 50,
        height: 20,
        strokeWidth: 2,
        strokeLinecap: 'round',
      })
    );

    const tree = win.__linguaJsx(
      win.__linguaFragment,
      null,
      win.__linguaJsx(
        Card as unknown,
        { title: 'Hello' },
        [null, false, undefined, 'world', 42]
      ),
      svgTree
    );

    win.render(tree);

    const section = document.body.querySelector('section');
    expect(section).not.toBeNull();
    expect(fnRefEl).toBe(section);
    expect(section!.getAttribute('ref')).toBeNull();
    expect(section!.getAttribute('class')).toBe('card');
    expect(section!.getAttribute('for')).toBe('field-1');
    expect(section!.getAttribute('disabled')).toBe('');
    expect(section!.hasAttribute('hidden')).toBe(false);
    expect(section!.style.width).toBe('120px');
    expect(section!.style.opacity).toBe('0.5');
    expect(section!.style.zIndex).toBe('10');
    expect(section!.style.aspectRatio).toMatch(/^1\.5(?:\s*\/\s*1)?$/u);
    expect(section!.style.gridRow).toBe('2');
    expect(section!.style.gridColumn).toBe('1');
    expect(section!.style.animationIterationCount).toBe('3');
    expect(section!.style.getPropertyValue('--accent')).toBe('#2563eb');
    expect(section!.querySelector('img')).toBeNull();
    expect(section!.querySelector('b')).toBeNull();
    expect(section!.textContent).toBe('Helloworld42');
    expect(objRef.current).toBe(section!.querySelector('h1'));

    section!.dispatchEvent(new MouseEvent('click'));
    section!.dispatchEvent(new MouseEvent('dblclick'));
    expect(clicks).toEqual(['click', 'dblclick']);

    const svg = document.body.querySelector('svg');
    expect(svg?.namespaceURI).toBe('http://www.w3.org/2000/svg');
    expect(svg?.getAttribute('viewBox')).toBe('0 0 100 50');
    expect(svg?.getAttribute('preserveAspectRatio')).toBe('xMidYMid meet');
    expect(svg?.querySelector('linearGradient')?.namespaceURI).toBe('http://www.w3.org/2000/svg');
    expect(svg?.querySelector('filter')?.namespaceURI).toBe('http://www.w3.org/2000/svg');
    expect(svg?.querySelector('feGaussianBlur')?.namespaceURI).toBe('http://www.w3.org/2000/svg');
    expect(svg?.querySelector('mask')?.getAttribute('maskUnits')).toBe('userSpaceOnUse');
    expect(svg?.querySelector('pattern')?.getAttribute('patternContentUnits')).toBe(
      'objectBoundingBox'
    );
    const rect = svg?.querySelector('rect');
    expect(rect?.namespaceURI).toBe('http://www.w3.org/2000/svg');
    expect(rect?.getAttribute('stroke-width')).toBe('2');
    expect(rect?.getAttribute('stroke-linecap')).toBe('round');

    // render(node, target) mounts into custom target; render(null/false) is a no-op
    const target = document.createElement('div');
    document.body.appendChild(target);
    win.render(win.__linguaJsx('span', null, 'mounted'), target);
    expect(target.textContent).toBe('mounted');
    win.render(null, target);
    expect(target.textContent).toBe('mounted');

    // User code declaring `const render = ...` or `function render() {}` must not clash
    expect(() => new Function('const render = () => 1; return render();')()).not.toThrow();
    expect(
      new Function('function render() { return "shadowed"; } return render();')()
    ).toBe('shadowed');
    expect(runtimeScript).not.toMatch(/^(?:const|let|function)\s+render\b/mu);
  });

  it('invokes ref after props and children, honors props.children, renders arrays, blocks unsafe props, guards prototypes, and rejects invalid types', () => {
    new Function(buildJsxRuntimeScript())();

    const win = window as unknown as {
      __linguaJsx: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => Node;
      __linguaFragment: symbol;
      render: (node: unknown, target?: Element) => void;
    };

    // 1a. ref runs after all remaining props and children are attached
    let seenWidth: string | null = null;
    let seenHeight: string | null = null;
    let seenChildCount = -1;
    const canvas = win.__linguaJsx(
      'canvas',
      {
        ref: (el: Element) => {
          seenWidth = el.getAttribute('width');
          seenHeight = el.getAttribute('height');
          seenChildCount = el.childNodes.length;
        },
        width: 200,
        height: 100,
      },
      win.__linguaJsx('span', null, 'fallback')
    );
    expect(canvas).toBeInstanceOf(Element);
    expect(seenWidth).toBe('200');
    expect(seenHeight).toBe('100');
    expect(seenChildCount).toBe(1);

    // 1b. props.children works on intrinsic elements and fragments when no extra args are passed
    const divWithPropChild = win.__linguaJsx('div', { className: 'prop-box', children: 'from-prop' }) as Element;
    expect(divWithPropChild.textContent).toBe('from-prop');
    const fragWithPropChildren = win.__linguaJsx(win.__linguaFragment, {
      children: ['first-', win.__linguaJsx('strong', null, 'second')],
    }) as DocumentFragment;
    const fragHost = document.createElement('div');
    fragHost.appendChild(fragWithPropChildren);
    expect(fragHost.textContent).toBe('first-second');
    expect(fragHost.querySelector('strong')?.textContent).toBe('second');

    // 1c. window.render() mounts arrays of nodes instead of stringifying them
    const listHost = document.createElement('ul');
    win.render(
      [win.__linguaJsx('li', null, 'A'), [win.__linguaJsx('li', null, 'B'), null, false]],
      listHost
    );
    expect(listHost.querySelectorAll('li')).toHaveLength(2);
    expect(listHost.textContent).toBe('AB');

    // 1d. Block srcdoc/srcDoc and non-function on* props from setAttribute fallback
    const unsafeEl = win.__linguaJsx('iframe', {
      srcdoc: '<script>alert(1)</script>',
      srcDoc: '<script>alert(2)</script>',
      onClick: 'alert(1)',
      onclick: 'alert(2)',
      ONERROR: 'alert(3)',
      title: 'safe',
    }) as Element;
    expect(unsafeEl.hasAttribute('srcdoc')).toBe(false);
    expect(unsafeEl.hasAttribute('onclick')).toBe(false);
    expect(unsafeEl.hasAttribute('onClick')).toBe(false);
    expect(unsafeEl.hasAttribute('onerror')).toBe(false);
    expect(unsafeEl.getAttribute('title')).toBe('safe');

    // 1e. Prototype-safe lookup maps and style method guard
    const styled = win.__linguaJsx('div', {
      style: { setProperty: 'oops', constructor: 'bad', '--x': 'red', width: 40 },
    }) as HTMLElement;
    expect(typeof styled.style.setProperty).toBe('function');
    expect(styled.style.getPropertyValue('--x')).toBe('red');
    expect(styled.style.width).toBe('40px');
    const nonSvgConstructor = win.__linguaJsx('constructor', null) as Element;
    expect(nonSvgConstructor.namespaceURI).not.toBe('http://www.w3.org/2000/svg');

    // 1f. Reject invalid element types with TypeError
    expect(() => win.__linguaJsx(undefined, null)).toThrow(TypeError);
    expect(() => win.__linguaJsx(null, null)).toThrow(TypeError);
    expect(() => win.__linguaJsx('', null)).toThrow(TypeError);
    expect(() => win.__linguaJsx(123, null)).toThrow(TypeError);
  });
});

describe('BrowserPreviewRunner — TypeScript & JSX transpilation', () => {
  const initialEditor = useEditorStore.getState();
  const initialSettings = useSettingsStore.getState();

  beforeEach(() => {
    _resetBrowserPreviewBridgeForTesting();
    resetBody();
    esbuildTransformMock.mockReset();
    esbuildTransformMock.mockImplementation(async (code: string) => ({
      code,
      warnings: [],
    }));
    loadEsbuildMock.mockReset();
    loadEsbuildMock.mockImplementation(async () => ({
      transform: esbuildTransformMock,
    }));
  });

  afterEach(() => {
    _resetBrowserPreviewBridgeForTesting();
    resetBody();
    useEditorStore.setState(initialEditor, true);
    useSettingsStore.setState(initialSettings, true);
    vi.useRealTimers();
  });

  async function flushUntilDocument(iframe: HTMLIFrameElement): Promise<string> {
    for (let i = 0; i < 12 && !getSandboxDocument(iframe); i++) {
      await Promise.resolve();
    }
    return getSandboxDocument(iframe);
  }

  it('transpiles TypeScript and JSX and injects the JSX runtime only when used', async () => {
    esbuildTransformMock.mockResolvedValueOnce({
      code: 'render(__linguaJsx("h1", null, "Hi"));',
      warnings: [],
    });
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const iframe = createFakeIframe();
    setActiveBrowserPreviewIframe(iframe);
    useEditorStore.setState({
      tabs: [tab({ id: 'tsx-tab', name: 'App.tsx', language: 'typescript' })],
      activeTabId: 'tsx-tab',
    });

    const promise = runner.execute('render(<h1>Hi</h1>);', {
      tabId: 'tsx-tab',
      language: 'typescript',
    });
    const doc = await flushUntilDocument(iframe);
    expect(doc).toContain('window.__linguaJsx');
    expect(extractUserScriptSource(doc)).toContain('render(__linguaJsx("h1", null, "Hi"));');
    const runId = doc.match(/var RUN_ID = "([^"]+)";/u)![1]!;
    postBridgeMessage({ __lingua: BRIDGE_DISCRIMINATOR, runId, type: 'done' });
    await expect(promise).resolves.toMatchObject({ kind: 'success' });
  });

  it('preserves same-tab preview without reloading on live refresh transpile error, but clears cross-tab, manual, and anonymous errors', async () => {
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const iframe = createFakeIframe();
    setActiveBrowserPreviewIframe(iframe);
    useEditorStore.setState({
      tabs: [
        tab({ id: 'tab-a', name: 'a.ts', language: 'typescript' }),
        tab({ id: 'tab-b', name: 'b.ts', language: 'typescript' }),
      ],
      activeTabId: 'tab-a',
    });

    // 1. Tab A succeeds
    esbuildTransformMock.mockResolvedValueOnce({
      code: 'document.body.textContent = "tab-a-ok";',
      warnings: [],
    });
    const runA = runner.execute('const x: string = "tab-a-ok";', {
      tabId: 'tab-a',
      language: 'typescript',
    });
    const docA = await flushUntilDocument(iframe);
    const runIdA = docA.match(/var RUN_ID = "([^"]+)";/u)![1]!;
    postBridgeMessage({ __lingua: BRIDGE_DISCRIMINATOR, runId: runIdA, type: 'done' });
    await expect(runA).resolves.toMatchObject({ kind: 'success' });
    const srcBeforeError = iframe.src;

    // 2. Same-tab live refresh transpile error: keeps preview WITHOUT reloading iframe.src
    const syntaxErr = Object.assign(new Error('Expected ";"'), {
      errors: [{ location: { line: 2, column: 4 } }],
    });
    esbuildTransformMock.mockRejectedValueOnce(syntaxErr);
    const streamed: ConsoleOutput[] = [];
    const sameTabErr = await runner.execute('const broken: = ;', {
      tabId: 'tab-a',
      language: 'typescript',
      preserveBrowserPreviewOnFailure: true,
      onConsole: (entry) => streamed.push(entry),
    });
    expect(sameTabErr.kind).toBe('error');
    expect(sameTabErr.error?.line).toBe(2);
    expect(sameTabErr.error?.column).toBe(5);
    expect(streamed.some((e) => e.isExecutionError && e.type === 'error')).toBe(true);
    expect(getSandboxDocument(iframe)).toBe(docA);
    expect(iframe.src).toBe(srcBeforeError);

    // 3. Cross-tab live refresh transpile error: clears iframe so Tab A never leaks into Tab B
    esbuildTransformMock.mockRejectedValueOnce(syntaxErr);
    const crossTabErr = await runner.execute('const broken: = ;', {
      tabId: 'tab-b',
      language: 'typescript',
      preserveBrowserPreviewOnFailure: true,
    });
    expect(crossTabErr.kind).toBe('error');
    expect(getSandboxDocument(iframe)).toBe('');

    // Re-establish Tab A success before testing manual + anonymous clears
    esbuildTransformMock.mockResolvedValueOnce({
      code: 'document.body.textContent = "tab-a-again";',
      warnings: [],
    });
    const runA2 = runner.execute('const x: string = "tab-a-again";', {
      tabId: 'tab-a',
      language: 'typescript',
    });
    const docA2 = await flushUntilDocument(iframe);
    const runIdA2 = docA2.match(/var RUN_ID = "([^"]+)";/u)![1]!;
    postBridgeMessage({ __lingua: BRIDGE_DISCRIMINATOR, runId: runIdA2, type: 'done' });
    await expect(runA2).resolves.toMatchObject({ kind: 'success' });

    // 4. Manual run transpile error clears iframe
    esbuildTransformMock.mockRejectedValueOnce(syntaxErr);
    const manualErr = await runner.execute('const broken: = ;', {
      tabId: 'tab-a',
      language: 'typescript',
      preserveBrowserPreviewOnFailure: false,
    });
    expect(manualErr.kind).toBe('error');
    expect(getSandboxDocument(iframe)).toBe('');

    // 5. Anonymous transpile error clears iframe
    esbuildTransformMock.mockRejectedValueOnce(syntaxErr);
    const anonErr = await runner.execute('const broken: = ;', {
      language: 'typescript',
      preserveBrowserPreviewOnFailure: true,
    });
    expect(anonErr.kind).toBe('error');
    expect(getSandboxDocument(iframe)).toBe('');
  });

  it('handles offline loadEsbuild failure cleanly for TS/.jsx and retries on the next run', async () => {
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const iframe = createFakeIframe();
    setActiveBrowserPreviewIframe(iframe);

    loadEsbuildMock.mockRejectedValueOnce(new Error('offline wasm fetch'));
    const failed = await runner.execute('const x: number = 1;', {
      language: 'typescript',
      tabId: 'ts-offline',
    });
    expect(failed.kind).toBe('error');
    expect(failed.error?.message).toMatch(/offline wasm fetch/);

    // Subsequent run succeeds once loadEsbuild resolves
    esbuildTransformMock.mockResolvedValueOnce({ code: 'const x = 1;', warnings: [] });
    const recovered = runner.execute('const x: number = 1;', {
      language: 'typescript',
      tabId: 'ts-offline',
    });
    const doc = await flushUntilDocument(iframe);
    expect(doc).toContain('const x = 1;');
    const runId = doc.match(/var RUN_ID = "([^"]+)";/u)![1]!;
    postBridgeMessage({ __lingua: BRIDGE_DISCRIMINATOR, runId, type: 'done' });
    await expect(recovered).resolves.toMatchObject({ kind: 'success' });
  });

  it('falls back to verbatim JS if loadEsbuild fails on a plain .js tab with JSX-like syntax', async () => {
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const iframe = createFakeIframe();
    setActiveBrowserPreviewIframe(iframe);

    loadEsbuildMock.mockRejectedValueOnce(new Error('offline wasm fetch'));
    const run = runner.execute('render(<div />);', { language: 'javascript' });
    const doc = await flushUntilDocument(iframe);
    expect(extractUserScriptSource(doc)).toContain('render(<div />);');
    expect(doc).not.toContain('window.__linguaJsx');
    const runId = doc.match(/var RUN_ID = "([^"]+)";/u)![1]!;
    postBridgeMessage({ __lingua: BRIDGE_DISCRIMINATOR, runId, type: 'done' });
    await expect(run).resolves.toMatchObject({ kind: 'success' });
  });

  it('cancels immediately on stop() or superseding execute() even if transpilation never settles', async () => {
    esbuildTransformMock.mockImplementationOnce(() => new Promise(() => {}));
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const iframe = createFakeIframe();
    setActiveBrowserPreviewIframe(iframe);

    const first = runner.execute('const a: number = 1;', { language: 'typescript' });
    await Promise.resolve();
    runner.stop();
    const firstResult = await first;
    expect(firstResult.kind).toBe('stopped');
    expect(getSandboxDocument(iframe)).toBe('');

    // Superseding execute() settles the first run immediately without waiting on stuck transpile
    esbuildTransformMock
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce({ code: 'const second = 2;', warnings: [] });

    const slow = runner.execute('const first: number = 1;', { language: 'typescript' });
    await Promise.resolve();
    const fast = runner.execute('const second: number = 2;', { language: 'typescript' });

    expect((await slow).kind).toBe('stopped');
    const doc = await flushUntilDocument(iframe);
    expect(doc).toContain('const second = 2;');
    expect(doc).not.toContain('const first = 1;');
    const runId = doc.match(/var RUN_ID = "([^"]+)";/u)![1]!;
    postBridgeMessage({ __lingua: BRIDGE_DISCRIMINATOR, runId, type: 'done' });
    await expect(fast).resolves.toMatchObject({ kind: 'success' });
  });

  it('handles iframe detach and remount during pending transpilation', async () => {
    let resolveDetach!: (value: { code: string; warnings: Array<{ text: string }> }) => void;
    esbuildTransformMock.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveDetach = resolve;
      })
    );
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const iframe1 = createFakeIframe();
    setActiveBrowserPreviewIframe(iframe1);

    const detachedRun = runner.execute('const a: number = 1;', { language: 'typescript' });
    await Promise.resolve();
    setActiveBrowserPreviewIframe(null);
    resolveDetach({ code: 'const a = 1;', warnings: [] });
    expect((await detachedRun).kind).toBe('stopped');
    expect(getSandboxDocument(iframe1)).toBe('');

    // Remount to a new iframe during pending transpile writes to the new iframe
    let resolveRemount!: (value: { code: string; warnings: Array<{ text: string }> }) => void;
    esbuildTransformMock.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveRemount = resolve;
      })
    );
    setActiveBrowserPreviewIframe(iframe1);
    const remountedRun = runner.execute('const b: number = 2;', { language: 'typescript' });
    await Promise.resolve();
    const iframe2 = createFakeIframe();
    setActiveBrowserPreviewIframe(iframe2);
    resolveRemount({ code: 'const b = 2;', warnings: [] });

    const doc2 = await flushUntilDocument(iframe2);
    expect(doc2).toContain('const b = 2;');
    expect(getSandboxDocument(iframe1)).toBe('');
    const runId = doc2.match(/var RUN_ID = "([^"]+)";/u)![1]!;
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { __lingua: BRIDGE_DISCRIMINATOR, runId, type: 'done' },
        origin: 'null',
        source: iframe2.contentWindow,
      })
    );
    await expect(remountedRun).resolves.toMatchObject({ kind: 'success' });
  });

  it('omits line and column on runtime errors from transpiled TS/JSX runs', async () => {
    esbuildTransformMock.mockResolvedValueOnce({
      code: 'throw new Error("boom");',
      warnings: [],
    });
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const iframe = createFakeIframe();
    setActiveBrowserPreviewIframe(iframe);

    const run = runner.execute('type T = string;\nthrow new Error("boom");', {
      language: 'typescript',
    });
    const doc = await flushUntilDocument(iframe);
    const runId = doc.match(/var RUN_ID = "([^"]+)";/u)![1]!;
    postBridgeMessage({
      __lingua: BRIDGE_DISCRIMINATOR,
      runId,
      type: 'error',
      message: 'boom',
      lineno: 14,
      colno: 7,
    });
    postBridgeMessage({ __lingua: BRIDGE_DISCRIMINATOR, runId, type: 'done' });
    const result = await run;
    expect(result.kind).toBe('error');
    expect(result.error?.message).toBe('boom');
    expect(result.error?.line).toBeUndefined();
    expect(result.error?.column).toBeUndefined();
  });
});
