/**
 * Pin tests for `public/sw.js`. We don't spin up a full ServiceWorker
 * context (it requires `self.registration`, `caches`, etc.) — instead
 * we read the source as text and assert the structural invariants
 * the renderer relies on for cross-origin API safety.
 *
 * The full end-to-end behaviour (API-origin requests are NOT in
 * `caches.keys()`) is covered by the browser smoke described in
 * AGENTS.md. These tests just keep a refactor from silently removing
 * the bypass and reintroducing the cache-poisoning bug.
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const SW_PATH = path.resolve(__dirname, '../../public/sw.js');

let cachedSource: string | null = null;
async function readSwSource(): Promise<string> {
  if (cachedSource !== null) return cachedSource;
  cachedSource = await readFile(SW_PATH, 'utf-8');
  return cachedSource;
}

describe('public/sw.js — API origin cache bypass', () => {
  it('lists licenses.linguacode.dev in the passthrough allow-list so /licenses/* never enters the cache', async () => {
    const source = await readSwSource();
    expect(source).toMatch(/const\s+PASSTHROUGH_ORIGINS\s*=/);
    expect(source).toContain("'https://licenses.linguacode.dev'");
  });

  it('lists updates.linguacode.dev in the passthrough allow-list so /web/version is never cached by the app shell', async () => {
    const source = await readSwSource();
    expect(source).toMatch(/const\s+PASSTHROUGH_ORIGINS\s*=/);
    expect(source).toContain("'https://updates.linguacode.dev'");
  });

  it('bumps CACHE_VERSION past v1 so existing clients drop any pre-fix license-status entries on first activate', async () => {
    const source = await readSwSource();
    const match = source.match(/const\s+CACHE_VERSION\s*=\s*'(v\d+)'/);
    expect(match).not.toBeNull();
    if (match) {
      const version = parseInt(match[1]!.slice(1), 10);
      expect(version).toBeGreaterThanOrEqual(2);
    }
  });

  it('short-circuits the fetch handler for license origins WITHOUT calling event.respondWith — letting the browser default fetch run untouched', async () => {
    const source = await readSwSource();
    // The fragile-but-pinned contract: there must be a branch that
    // checks `PASSTHROUGH_ORIGINS.includes(url.origin)` BEFORE any
    // respondWith / cache lookup the rest of the handler does. The
    // bypass uses an early `return;` (no respondWith) so cache.put
    // can't run on the response.
    expect(source).toMatch(/PASSTHROUGH_ORIGINS\.includes\(url\.origin\)/);
    // Sanity: the early return exists and is structured as expected.
    // Match across the bare `return;` line that follows the includes()
    // check so the test fails if a refactor flips it to respondWith.
    const bypassRegex = /if\s*\(\s*PASSTHROUGH_ORIGINS\.includes\(url\.origin\)\s*\)\s*\{[\s\S]*?return;[\s\S]*?\}/;
    expect(source).toMatch(bypassRegex);
  });

  it('does not special-case or cache cross-origin Pyodide CDN URLs', async () => {
    const source = await readSwSource();
    expect(source).not.toContain('PYODIDE_CACHE_PREFIX');
    expect(source).not.toContain('cdn.jsdelivr.net/pyodide');
    expect(source).not.toContain('NETWORK_FIRST_ORIGINS');
  });
});

/**
 * Behavioral tests for the dev-server self-destruct. `dev:web` /
 * `dev:web:pro` share the :5174 SW scope, where the cache-first strategy
 * would pin the first session's modules (including the inlined license
 * public key) and shadow every later session. The SW must therefore be
 * inert + self-destruct on the localhost dev origins, while leaving
 * production and `preview:web` (port 4173, hashed assets) untouched.
 *
 * We execute the real `public/sw.js` in a vm with a faked ServiceWorker
 * global so a logic regression in the self-destruct path fails here.
 */
interface SwHarness {
  handlers: Record<string, (event: unknown) => void>;
  cacheNames: () => string[];
  cachedUrls: () => string[];
  setOffline: () => void;
  unregistered: () => boolean;
  navigated: () => string[];
}

interface InstantiateSwOptions {
  openGate?: () => Promise<void>;
  putGate?: () => Promise<void>;
  fetchImpl?: () => Promise<unknown>;
}

function instantiateSw(
  source: string,
  location: { hostname: string; port: string },
  seedCaches: string[] = [],
  options: InstantiateSwOptions = {}
): SwHarness {
  const cacheStore = new Map<string, Map<string, unknown>>();
  for (const name of seedCaches) cacheStore.set(name, new Map());
  let unregistered = false;
  let offline = false;
  const navigated: string[] = [];
  const origin = `http://${location.hostname}${location.port ? `:${location.port}` : ''}`;

  const fakeCaches = {
    async open(name: string) {
      if (options.openGate) await options.openGate();
      if (!cacheStore.has(name)) cacheStore.set(name, new Map());
      const bucket = cacheStore.get(name)!;
      return {
        async addAll(urls: string[]) {
          for (const url of urls) bucket.set(url, { ok: true });
        },
        async put(request: unknown, response: unknown) {
          if (options.putGate) await options.putGate();
          const key = typeof request === 'string' ? request : (request as { url: string }).url;
          bucket.set(key, response);
        },
        async match(request: unknown) {
          const key = typeof request === 'string' ? request : (request as { url: string }).url;
          return bucket.get(key);
        },
      };
    },
    async keys() {
      return [...cacheStore.keys()];
    },
    async delete(name: string) {
      return cacheStore.delete(name);
    },
    async match(request: string | { url: string }) {
      const key = typeof request === 'string' ? request : request.url;
      for (const bucket of cacheStore.values()) if (bucket.has(key)) return bucket.get(key);
      return undefined;
    },
  };

  const handlers: Record<string, (event: unknown) => void> = {};
  const self = {
    location: { origin, hostname: location.hostname, port: location.port, href: `${origin}/sw.js` },
    registration: {
      scope: `${origin}/`,
      async unregister() {
        unregistered = true;
        return true;
      },
    },
    clients: {
      async matchAll() {
        return [
          {
            url: `${origin}/`,
            async navigate(url: string) {
              navigated.push(url);
              return null;
            },
          },
        ];
      },
      async claim() {},
    },
    skipWaiting() {},
    addEventListener(type: string, handler: (event: unknown) => void) {
      handlers[type] = handler;
    },
  };

  const sandbox: Record<string, unknown> = {
    self,
    caches: fakeCaches,
    URL,
    Response: class {
      constructor(
        public body?: unknown,
        init?: Record<string, unknown>
      ) {
        Object.assign(this, init);
      }
    },
    fetch: async () => {
      if (offline) throw new Error('offline');
      if (options.fetchImpl) return options.fetchImpl();
      return { ok: true, clone() { return this; } };
    },
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);

  return {
    handlers,
    cachedUrls: () => [...cacheStore.values()].flatMap(bucket => [...bucket.keys()]),
    setOffline: () => { offline = true; },
    cacheNames: () => [...cacheStore.keys()],
    unregistered: () => unregistered,
    navigated: () => navigated,
  };
}

async function runActivate(sw: SwHarness): Promise<void> {
  const waited: Promise<unknown>[] = [];
  sw.handlers.activate?.({ waitUntil: (promise: Promise<unknown>) => waited.push(promise) });
  await Promise.all(waited);
}

function fetchRespondsWith(sw: SwHarness, request: { method: string; url: string; mode?: string }): boolean {
  let respondWithCalled = false;
  sw.handlers.fetch?.({
    request,
    respondWith: () => { respondWithCalled = true; },
    waitUntil: () => {},
  });
  return respondWithCalled;
}

function currentCacheName(source: string): string {
  const version = source.match(/const\s+CACHE_VERSION\s*=\s*'(v\d+)'/)?.[1];
  if (!version) throw new Error('public/sw.js has no CACHE_VERSION');
  return `lingua-${version}`;
}

describe('public/sw.js — dev-server self-destruct', () => {
  it('on localhost:5174, activate clears every cache, unregisters, and reloads open tabs', async () => {
    const source = await readSwSource();
    const sw = instantiateSw(source, { hostname: 'localhost', port: '5174' }, [currentCacheName(source), 'lingua-v4']);
    await runActivate(sw);
    expect(sw.cacheNames()).toEqual([]);
    expect(sw.unregistered()).toBe(true);
    expect(sw.navigated()).toEqual(['http://localhost:5174/']);
  });

  it('on a dev origin, fetch never calls respondWith — no cache can shadow a fresh module', async () => {
    const source = await readSwSource();
    const sw = instantiateSw(source, { hostname: '127.0.0.1', port: '5173' });
    const responded = fetchRespondsWith(sw, {
      method: 'GET',
      url: 'http://127.0.0.1:5173/src/renderer/stores/licenseStore.ts',
    });
    expect(responded).toBe(false);
  });

  it('on the production origin, activate keeps the SW registered and prunes only stale caches', async () => {
    const source = await readSwSource();
    const current = currentCacheName(source);
    const sw = instantiateSw(source, { hostname: 'app.linguacode.dev', port: '' }, ['lingua-v4', current]);
    await runActivate(sw);
    expect(sw.unregistered()).toBe(false);
    expect(sw.cacheNames()).toEqual([current]);
  });

  it('on the production origin, fetch serves same-origin assets via respondWith', async () => {
    const source = await readSwSource();
    const sw = instantiateSw(source, { hostname: 'app.linguacode.dev', port: '' });
    const responded = fetchRespondsWith(sw, {
      method: 'GET',
      url: 'http://app.linguacode.dev/assets/index-abc123.js',
      mode: 'cors',
    });
    expect(responded).toBe(true);
  });

  it('never answers a GET to another origin, so API responses cannot be replayed from the cache', async () => {
    const sw = instantiateSw(await readSwSource(), { hostname: 'app.linguacode.dev', port: '' });
    for (const url of ['https://api.example.com/users', 'https://httpbin.org/uuid']) {
      expect(fetchRespondsWith(sw, { method: 'GET', url, mode: 'cors' })).toBe(false);
    }
    expect(sw.cachedUrls()).toEqual([]);
  });

  it('asks the package index first and falls back to its last answer offline', async () => {
    const sw = instantiateSw(await readSwSource(), { hostname: 'app.linguacode.dev', port: '' });
    const url = 'https://pypi.org/pypi/attrs/json';
    const ask = async () => {
      let response: Promise<{ ok?: boolean; status?: number }> | undefined;
      const waited: Promise<unknown>[] = [];
      sw.handlers.fetch?.({
        request: { method: 'GET', url, mode: 'cors' },
        respondWith: (value: typeof response) => { response = value; },
        waitUntil: (promise: Promise<unknown>) => waited.push(promise),
      });
      const resolved = await response;
      await Promise.all(waited);
      return resolved;
    };
    await ask();
    expect(sw.cachedUrls()).toEqual([url]);
    sw.setOffline();
    expect(await ask()).toMatchObject({ ok: true });
  });

  it('still keeps the versioned runtime files of the first-party bucket and of PyPI offline', async () => {
    const sw = instantiateSw(await readSwSource(), { hostname: 'app.linguacode.dev', port: '' });
    for (const url of [
      'https://downloads.linguacode.dev/web-runtime/duckdb/1.32.0/duckdb-eh.wasm',
      'https://files.pythonhosted.org/packages/ab/cd/attrs-25.1.0-py3-none-any.whl',
    ]) {
      expect(fetchRespondsWith(sw, { method: 'GET', url, mode: 'cors' })).toBe(true);
    }
  });

  it('on localhost:4173 (preview, hashed build assets), the SW is NOT treated as a dev server', async () => {
    const source = await readSwSource();
    const current = currentCacheName(source);
    const sw = instantiateSw(source, { hostname: 'localhost', port: '4173' }, [current]);
    await runActivate(sw);
    expect(sw.unregistered()).toBe(false);
    expect(sw.cacheNames()).toEqual([current]);
  });
});


describe('sandbox document offline cache', () => {
  async function load(sw: SwHarness, url: string) {
    let response: Promise<{ ok?: boolean; status?: number }> | undefined;
    const waited: Promise<unknown>[] = [];
    sw.handlers.fetch?.({
      request: { method: 'GET', url, mode: 'navigate' },
      respondWith: (value: typeof response) => { response = value; },
      waitUntil: (promise: Promise<unknown>) => waited.push(promise),
    });
    const resolved = await response;
    await Promise.all(waited);
    return resolved;
  }
  it('keeps one fingerprinted document across per-run handshake tokens', async () => {
    const sw = instantiateSw(await readSwSource(), { hostname: 'app.linguacode.dev', port: '' });
    const asset = 'http://app.linguacode.dev/assets/lingua-sandbox-abc123.htm';
    await load(sw, `${asset}?load=first`);
    await load(sw, `${asset}?load=second`);
    expect(sw.cachedUrls()).toEqual([asset]);
    sw.setOffline();
    expect(await load(sw, `${asset}?load=offline-run`)).toMatchObject({ ok: true });
  });
  it('does not normalize unrelated navigation queries or foreign origins', async () => {
    const sw = instantiateSw(await readSwSource(), { hostname: 'app.linguacode.dev', port: '' });
    const other = 'http://app.linguacode.dev/page?load=first';
    const foreign = 'https://foreign.test/assets/lingua-sandbox-abc123.htm?load=first';
    await load(sw, other);
    await load(sw, foreign);
    expect(sw.cachedUrls()).toEqual([other]);
  });
});

describe('offline navigation', () => {
  async function navigate(sw: SwHarness, url: string, destination: string) {
    let response: Promise<{ ok?: boolean; status?: number }> | undefined;
    const waited: Promise<unknown>[] = [];
    sw.handlers.fetch?.({
      request: { method: 'GET', url, mode: 'navigate', destination },
      respondWith: (value: typeof response) => { response = value; },
      waitUntil: (promise: Promise<unknown>) => waited.push(promise),
    });
    const resolved = await response;
    await Promise.all(waited);
    return resolved;
  }
  async function installed() {
    const sw = instantiateSw(await readSwSource(), { hostname: 'app.linguacode.dev', port: '' });
    const waited: Promise<unknown>[] = [];
    sw.handlers.install?.({ waitUntil: (promise: Promise<unknown>) => waited.push(promise) });
    await Promise.all(waited);
    sw.setOffline();
    return sw;
  }
  it('answers a page never opened online with the app shell', async () => {
    const sw = await installed();
    expect(await navigate(sw, 'http://app.linguacode.dev/?safe-mode=1', 'document')).toMatchObject({ ok: true });
  });
  it('does not hand the app shell to a frame', async () => {
    const sw = await installed();
    expect(await navigate(sw, 'http://app.linguacode.dev/missing.html', 'iframe')).toMatchObject({ status: 503 });
  });
});

describe('cache write lifecycle', () => {
  it.each([
    ['cache-first asset', 'http://app.linguacode.dev/assets/tsMode-test.js', 'cors'],
    ['network-first navigation', 'http://app.linguacode.dev/', 'navigate'],
  ])('copies the body before the page reads it and waits for the write (%s)', async (_, url, mode) => {
    let releaseOpen!: () => void;
    const openBlocked = new Promise<void>(resolve => {
      releaseOpen = resolve;
    });
    let consumed = false;

    const sw = instantiateSw(
      await readSwSource(),
      { hostname: 'app.linguacode.dev', port: '' },
      [],
      {
        openGate: () => openBlocked,
        // A macrotask, so a write nobody waits for cannot finish in time.
        putGate: () => new Promise(resolve => setTimeout(resolve)),
        fetchImpl: async () => ({
          ok: true,
          consume() {
            consumed = true;
          },
          clone() {
            if (consumed) throw new TypeError('Body has already been consumed');
            return { ok: true, cloned: true };
          },
        }),
      }
    );

    let responsePromise: Promise<{ ok?: boolean; consume?: () => void }> | undefined;
    const waited: Promise<unknown>[] = [];
    sw.handlers.fetch?.({
      request: { method: 'GET', url, mode },
      respondWith: (value: typeof responsePromise) => { responsePromise = value; },
      waitUntil: (promise: Promise<unknown>) => waited.push(promise),
    });

    // The response arrives while the cache is still closed, and the page reads it at once.
    const response = await responsePromise;
    expect(response).toMatchObject({ ok: true });
    response?.consume?.();
    expect(waited).toHaveLength(1);
    expect(sw.cachedUrls()).toEqual([]);

    releaseOpen();
    await Promise.all(waited);
    expect(sw.cachedUrls()).toEqual([url]);
  });

  it('swallows cache.put failures inside waitUntil without unhandled rejections', async () => {
    const sw = instantiateSw(
      await readSwSource(),
      { hostname: 'app.linguacode.dev', port: '' },
      [],
      {
        putGate: () => Promise.reject(new Error('QuotaExceededError')),
      }
    );

    const url = 'http://app.linguacode.dev/assets/tsMode-quota.js';
    let responsePromise: Promise<{ ok?: boolean }> | undefined;
    const waited: Promise<unknown>[] = [];
    sw.handlers.fetch?.({
      request: { method: 'GET', url, mode: 'cors' },
      respondWith: (value: typeof responsePromise) => { responsePromise = value; },
      waitUntil: (promise: Promise<unknown>) => waited.push(promise),
    });

    expect(await responsePromise).toMatchObject({ ok: true });
    expect(waited).toHaveLength(1);
    await expect(Promise.all(waited)).resolves.toEqual([undefined]);
  });
});
