// Loaded with paste detection, so it depends only on another leaf module.
import { isSensitiveQueryParamKey } from './sensitiveQueryParam';

export const SENSITIVE_NAME_PATTERN =
  /(authorization|cookie|token|secret|api[-_]?key|password|passwd|credential|csrf|xsrf|session)/i;

/**
 * Name heuristic behind the environment manager's secret-by-default suggestion and redaction.
 * Conservative: `host`, `name`, `url`, `base`, `path` and `id` do not match.
 */
export function looksSecret(key: string): boolean {
  if (typeof key !== 'string' || key.length === 0) return false;
  // Normalise camelCase → snake so `apiKey` / `clientSecret` expose the
  // trailing word boundary that `API_KEY` / `CLIENT_SECRET` already have.
  const normalised = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
  // `(^|[^A-Z0-9])` anchors the trailing word so `HOST_KEY` / `API_TOKEN` /
  // `API_KEY` / bare `KEY` / `TOKEN` match while `MONKEY` / `BROKER`
  // (KEY/KER inside a word) do not. A PASSWORD substring matches anywhere —
  // a password rarely belongs on a non-secret token.
  return (
    /(^|[^A-Z0-9])(TOKEN|KEY|APIKEY|SECRET|PASSWORD|JWT|BEARER|AUTH|COOKIE|SESSION|SESSION_ID|SID|CSRF|XSRF)$/.test(
      normalised
    ) || normalised.includes('PASSWORD')
  );
}

/** A value shaped like a JSON Web Token is a credential whatever its name. */
export function looksSecretValue(value: string): boolean {
  return /^eyJ[\w-]+\.[\w-]+\.[\w-]*$/.test(value);
}

/** Decoded form field whose value must never leave the machine. */
export function isSecretFormField(name: string, value: string): boolean {
  const key = name.trim();
  return (
    isSensitiveQueryParamKey(key) ||
    looksSecret(key) ||
    SENSITIVE_NAME_PATTERN.test(key) ||
    looksSecretValue(value)
  );
}
