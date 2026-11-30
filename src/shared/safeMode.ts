/**
 * Single source of truth for the safe-mode query parameter and URL builder
 * shared between Electron main navigation checks and renderer recovery UI.
 */

export const SAFE_MODE_QUERY_PARAM = 'safe-mode';
export const SAFE_MODE_QUERY_VALUE = '1';
const SAFE_MODE_HREF = `?${SAFE_MODE_QUERY_PARAM}=${SAFE_MODE_QUERY_VALUE}`;

/** Returns `rawUrl` with `safe-mode=1` set, or `SAFE_MODE_HREF` if parsing fails. */
export function withSafeModeQuery(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    url.searchParams.set(SAFE_MODE_QUERY_PARAM, SAFE_MODE_QUERY_VALUE);
    return url.toString();
  } catch {
    return SAFE_MODE_HREF;
  }
}

/** True when a URL query string enables safe mode (`?safe-mode=1`). */
export function hasSafeModeSearchParam(search: string): boolean {
  try {
    const params = new URLSearchParams(search);
    return params.get(SAFE_MODE_QUERY_PARAM) === SAFE_MODE_QUERY_VALUE;
  } catch {
    return false;
  }
}
