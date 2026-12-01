// Leaf module: imported by boot-adjacent redaction paths, so it must stay import-free.
const SENSITIVE_QUERY_PARAM_EXACT =
  /^(?:access_?token|api_?key|apikey|auth(?:_?token)?|bearer|client_?secret|credential|csrf_?token|id_?token|key|pass(?:word|wd)?|pwd|refresh_?token|secret|session(?:_?id)?|sig(?:nature)?|token)$/i;

// Presigned URLs (X-Amz-Signature, X-Goog-Credential, private_token) carry secrets under vendor-prefixed names.
const SENSITIVE_QUERY_PARAM_SUBSTRING = /signature|credential|token|secret|passw(?:or)?d|api[-_]?key/i;

/** Query parameter names whose values must never leave the machine, shared by every export path. */
export function isSensitiveQueryParamKey(name: string): boolean {
  const key = name.trim();
  return SENSITIVE_QUERY_PARAM_EXACT.test(key) || SENSITIVE_QUERY_PARAM_SUBSTRING.test(key);
}
