import { afterEach, describe, expect, it, vi } from 'vitest';
import { getLatestRelease, lookupLatestRelease } from '../src/github';
import worker from '../src/index';

function createMemoryCache() {
  const store = new Map<string, Response>();
  return {
    store,
    cache: {
      match: vi.fn(async (req: RequestInfo | URL) => {
        const key = typeof req === 'string' ? req : (req as Request).url;
        const found = store.get(key);
        return found ? found.clone() : undefined;
      }),
      put: vi.fn(async (req: RequestInfo | URL, res: Response) => {
        const key = typeof req === 'string' ? req : (req as Request).url;
        store.set(key, res.clone());
      }),
    } as unknown as Cache,
  };
}

describe('getLatestRelease caches.default policy', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('caches 2xx GitHub release listings for 60s in caches.default without Enterprise cf options', async () => {
    const { cache } = createMemoryCache();
    vi.stubGlobal('caches', { default: cache });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            tag_name: 'v2.7.0',
            name: 'v2.7.0',
            body: 'notes',
            draft: false,
            prerelease: false,
            published_at: '2026-12-18T00:00:00Z',
            assets: [],
          },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    const first = await getLatestRelease('gh_test_token', 'stable');
    const second = await getLatestRelease('gh_test_token', 'stable');
    expect(first?.tag_name).toBe('v2.7.0');
    expect(second?.tag_name).toBe('v2.7.0');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0]?.[1] as { cf?: unknown };
    expect(init?.cf).toBeUndefined();
    expect(cache.put).toHaveBeenCalledTimes(1);
    const cachedRes = (cache.put as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as Response;
    expect(cachedRes.headers.get('Cache-Control')).toBe('public, max-age=60');
  });

  it('never caches 4xx/5xx GitHub responses and retries upstream on the next request', async () => {
    const { cache } = createMemoryCache();
    vi.stubGlobal('caches', { default: cache });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('rate limited', { status: 403 }))
      .mockResolvedValueOnce(new Response('upstream error', { status: 502 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            {
              tag_name: 'v2.7.1',
              name: 'v2.7.1',
              body: 'notes',
              draft: false,
              prerelease: false,
              published_at: '2026-12-20T00:00:00Z',
              assets: [],
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      );
    vi.stubGlobal('fetch', fetchMock);

    expect(await lookupLatestRelease('gh_test_token')).toEqual({ ok: false });
    expect(await lookupLatestRelease('gh_test_token')).toEqual({ ok: false });
    expect(cache.put).not.toHaveBeenCalled();

    const recovered = await lookupLatestRelease('gh_test_token');
    expect(recovered.ok).toBe(true);
    if (recovered.ok) expect(recovered.release?.tag_name).toBe('v2.7.1');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('returns an uncached no-store 204 from /web/version on upstream GitHub failure', async () => {
    const { cache, store } = createMemoryCache();
    vi.stubGlobal('caches', { default: cache });
    const fetchMock = vi.fn().mockResolvedValue(new Response('upstream down', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);

    const res = await worker.fetch(
      new Request('https://updates.linguacode.dev/web/version'),
      { GITHUB_TOKEN: 'gh_test_token' }
    );
    expect(res.status).toBe(204);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(store.size).toBe(0);
  });
});
