// @vitest-environment node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { IFRAME_CONTENT_SECURITY_POLICY } from '../../src/renderer/components/BrowserPreview/iframeBridge';

const html = readFileSync(
  path.resolve(__dirname, '../../src/renderer/runtime/lingua-sandbox.htm'),
  'utf8'
);
const script = html.match(/<script>([\s\S]*?)<\/script>/)![1]!;
function bootstrap({ top = false, origin = 'null', token = 'current' } = {}) {
  const listeners = new Map<string, (event: unknown) => void>();
  const parent = { postMessage: vi.fn() };
  const document = { open: vi.fn(), write: vi.fn(), close: vi.fn() };
  const port1 = { onmessage: null as ((event: { data: unknown }) => void) | null, close: vi.fn() };
  const port2 = {};
  const window = {
    origin,
    addEventListener: (name: string, handler: (event: unknown) => void) =>
      listeners.set(name, handler),
    removeEventListener: (name: string) => listeners.delete(name),
  };
  vm.runInNewContext(script, {
    window,
    parent: top ? window : parent,
    document,
    URL,
    MessageChannel: function MessageChannel() {
      return { port1, port2 };
    },
    location: { href: `https://app.test/assets/lingua-sandbox-hash.htm?load=${token}` },
  });
  return { parent, document, listeners, port1, port2 };
}

describe('independent sandbox bootstrap', () => {
  it('keeps the same no-network, no-nested-frame policy as preview documents', () => {
    expect(html).toContain(`content="${IFRAME_CONTENT_SECURITY_POLICY}"`);
    const headers = readFileSync(path.resolve(__dirname, '../../public/_headers'), 'utf8');
    expect(headers).toContain(
      "/assets/lingua-sandbox-*\n  ! X-Frame-Options\n  Content-Security-Policy: frame-ancestors 'self'"
    );
    expect(headers).toContain('X-Frame-Options: DENY');
  });
  it('keeps Cloudflare from rewriting the app document', () => {
    const headers = readFileSync(path.resolve(__dirname, '../../public/_headers'), 'utf8');
    expect(headers).toMatch(/^\/\n  Cache-Control: [^\n]*\bno-transform\b/mu);
  });
  it.each([{ top: true }, { origin: 'https://app.test' }, { token: '' }])(
    'refuses an unisolated or unidentified document: %j',
    options => {
      const { parent, document, listeners } = bootstrap(options);
      expect(parent.postMessage).not.toHaveBeenCalled();
      expect(document.write).not.toHaveBeenCalled();
      expect(listeners.size).toBe(0);
    }
  );
  it('hands its parent the only port it loads from, and loads the exact token once', () => {
    const { parent, document, listeners, port1, port2 } = bootstrap();
    expect(parent.postMessage).toHaveBeenCalledExactlyOnceWith(
      { type: 'lingua-sandbox-ready', token: 'current' },
      '*',
      [port2]
    );
    const data = { type: 'lingua-sandbox-document', token: 'current', html: '<p>user content</p>' };
    for (const message of [
      null,
      { ...data, type: 'other' },
      { ...data, token: 'stale' },
      { ...data, html: {} },
    ])
      port1.onmessage!({ data: message });
    expect(document.write).not.toHaveBeenCalled();
    port1.onmessage!({ data });
    expect(document.open).toHaveBeenCalledOnce();
    expect(document.write).toHaveBeenCalledExactlyOnceWith(data.html);
    expect(document.close).toHaveBeenCalledOnce();
    expect(port1.close).toHaveBeenCalledOnce();
    expect(listeners.size).toBe(0);
  });

  it('rejects a window message carrying the valid token, from a same-origin window or its parent', () => {
    const { parent, document, listeners } = bootstrap();
    const data = { type: 'lingua-sandbox-document', token: 'current', html: '<h1>injected</h1>' };
    listeners.get('message')?.({ source: {}, origin: 'https://app.test', data });
    listeners.get('message')?.({ source: parent, origin: 'https://app.test', data });
    expect(document.write).not.toHaveBeenCalled();
  });
});
