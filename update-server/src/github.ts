const GITHUB_API = 'https://api.github.com';
const OWNER = 'johnny4young';
const REPO = 'lingua';

export interface ReleaseAsset {
  id: number;
  name: string;
  size: number;
  browser_download_url: string;
  content_type: string;
}

export interface Release {
  tag_name: string;
  name: string;
  body: string;
  draft: boolean;
  prerelease: boolean;
  published_at: string | null;
  created_at?: string;
  assets: ReleaseAsset[];
}

export type ReleaseChannel = 'stable' | 'draft';

function pickLatestRelease(
  releases: Release[],
  channel: ReleaseChannel = 'stable'
): Release | null {
  if (channel === 'draft') {
    return releases.find(r => r.draft && !r.prerelease) ?? null;
  }
  return releases.find(r => !r.draft && !r.prerelease) ?? null;
}

export type LatestReleaseLookup =
  | { ok: true; release: Release | null }
  | { ok: false };

const RELEASES_CACHE_TTL_SECONDS = 60;
const RELEASES_CACHE_URL = `${GITHUB_API}/repos/${OWNER}/${REPO}/releases`;

function getDefaultCache(): Cache | null {
  return typeof caches !== 'undefined' && caches?.default ? caches.default : null;
}

/**
 * Fetch the latest release for the requested update channel, caching only
 * successful 2xx GitHub listings for 60 seconds in `caches.default` (works on
 * all Cloudflare plans without Enterprise-only `cf.cacheTtlByStatus` and never
 * pins 4xx/5xx upstream failures at the edge).
 */
export async function lookupLatestRelease(
  token: string,
  channel: ReleaseChannel = 'stable'
): Promise<LatestReleaseLookup> {
  // Draft/staging probes bypass edge caching so newly published or updated
  // drafts surface immediately without being masked by the 60s stable listing.
  const cache = channel === 'stable' ? getDefaultCache() : null;
  const cacheKey = new Request(`${RELEASES_CACHE_URL}?lingua_releases_cache=1`, { method: 'GET' });

  if (cache) {
    const cached = await cache.match(cacheKey);
    if (cached && cached.ok) {
      const releases: Release[] = await cached.json();
      return { ok: true, release: pickLatestRelease(releases, channel) };
    }
  }

  let res: Response;
  try {
    res = await fetch(RELEASES_CACHE_URL, {
      headers: {
        Authorization: `token ${token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'lingua-update-server/1.0',
      },
    });
  } catch {
    return { ok: false };
  }

  if (!res.ok) return { ok: false };

  const body = await res.text();
  let releases: Release[];
  try {
    releases = JSON.parse(body) as Release[];
  } catch {
    return { ok: false };
  }

  if (cache) {
    await cache.put(
      cacheKey,
      new Response(body, {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': `public, max-age=${RELEASES_CACHE_TTL_SECONDS}`,
        },
      })
    );
  }

  return { ok: true, release: pickLatestRelease(releases, channel) };
}

export async function getLatestRelease(
  token: string,
  channel: ReleaseChannel = 'stable'
): Promise<Release | null> {
  const result = await lookupLatestRelease(token, channel);
  return result.ok ? result.release : null;
}

/**
 * Resolve a private-repo asset to a time-limited signed download URL.
 *
 * GitHub returns a 302 redirect to an S3 signed URL when we request
 * an asset with `Accept: application/octet-stream`. We capture the
 * Location header without following the redirect.
 */
export async function getAssetDownloadURL(token: string, assetId: number): Promise<string | null> {
  const res = await fetch(`${GITHUB_API}/repos/${OWNER}/${REPO}/releases/assets/${assetId}`, {
    headers: {
      Authorization: `token ${token}`,
      Accept: 'application/octet-stream',
      'User-Agent': 'lingua-update-server/1.0',
    },
    redirect: 'manual',
  });

  if (res.status === 302) {
    return res.headers.get('Location');
  }
  return null;
}

/**
 * Download raw text content of a private-repo asset (used for RELEASES file).
 */
export async function getAssetContent(token: string, assetId: number): Promise<string | null> {
  const url = await getAssetDownloadURL(token, assetId);
  if (!url) return null;

  const res = await fetch(url);
  if (!res.ok) return null;
  return res.text();
}
