# Lingua license server

Cloudflare Worker for license issuance, activation, device management, trials,
education access, recovery, and Polar purchase webhooks. Production is expected
at `https://licenses.linguacode.dev`.

## HTTP contract

Every API response uses a tagged union and disables caching:

```json
{ "ok": true }
{ "ok": false, "reason": "machine-readable-code", "message": "Safe detail" }
```

Current routes:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Liveness probe. |
| `GET` | `/health/ready` | D1, KV, Polar, and Resend readiness. |
| `POST` | `/webhooks/polar` | Verify and process Polar purchase events. |
| `POST` | `/licenses/activate` | Verify a signed token and register the current device. |
| `GET` | `/licenses/status` | Return entitlement and device status for a bearer token. |
| `POST` | `/licenses/devices/remove` | Remove a linked device. |
| `POST` | `/trials/start` | Rate-limited trial issuance. |
| `POST` | `/education/start` | Start education-email verification. |
| `GET` | `/education/confirm` | Confirm the emailed education link. |
| `POST` | `/education/renew` | Rate-limited renewal request; emails a confirm link. |
| `POST` | `/licenses/recover/start` | Start license recovery. |
| `GET` | `/licenses/recover/confirm` | Confirm the emailed recovery link. |

Known routes return `405` plus `Allow` for unsupported methods. Unknown routes
return the JSON `not-found` shape rather than Hono's text fallback.

## Security model

- License tokens are signed with Ed25519 and verified against the configured
  public JWK; private signing material is a Worker secret and never enters app
  or website bundles.
- The public-keyring parser is imported from `../src/shared/licensePublicKeyring.ts`
  so the Worker and app reject the same malformed rotation lists. This pure
  leaf does not import the app verifier; token policy and signing remain local
  to the Worker. Validate the cross-directory import with a Wrangler dry-run.
- Polar webhooks verify Standard Webhooks signatures (`webhook-id`, `webhook-timestamp`, `webhook-signature` HMAC-SHA256 with a ±5-minute replay window) and enforce D1-backed idempotency on `merchant_order_id` / `merchant_subscription_id`.
- Trial, education, and recovery starts use KV rate limits. Email proof remains
  authoritative because KV is eventually consistent across PoPs.
- A denied trial or education start returns `429` with `retryAfter` and must
  create no license/pending row or email. The Worker tests exercise this
  boundary with one IP and distinct email/device inputs. Shared-IP networks
  can hit the same daily bucket; investigate a support report before changing
  limits, and do not infer abuse solely from a single `429`. KV's cross-PoP
  eventual consistency means these counters are abuse friction, not an
  atomic entitlement or identity boundary.
- Browser CORS is an explicit comma-separated allowlist. Production permits the
  marketing site at `https://linguacode.dev` and the web app at
  `https://app.linguacode.dev`; preview origins must be added deliberately.
  Polar webhooks do not use browser CORS.
- Request logs are structured and redacted; unhandled errors return a generic
  `internal-error` without stack traces.

## Required bindings and secrets

Bindings in `wrangler.toml`:

- `DB` — D1 database `lingua-licenses`
- `RATE_LIMIT` — Workers KV rate-limit namespace

Secrets:

```bash
pnpm exec wrangler secret put POLAR_WEBHOOK_SECRET
pnpm exec wrangler secret put POLAR_API_KEY
pnpm exec wrangler secret put LINGUA_LICENSE_PRIVATE_KEY_JWK
pnpm exec wrangler secret put LINGUA_LICENSE_PUBLIC_KEY_JWK
pnpm exec wrangler secret put RESEND_API_KEY
```

Never commit private JWKs, webhook secrets, API keys, real tokens, or `.dev.vars`.
The committed license-key registry contains public thumbprints only.

## Local development

From `license-server/`:

```bash
pnpm install
pnpm run migrations:apply:local
pnpm run dev
```

Use dummy local secrets in an ignored `.dev.vars`. Email HTML/CSS files are
loaded as text in both Wrangler and Vitest.

## Validation and deployment

```bash
pnpm run typecheck
pnpm test
pnpm run migrations:apply:remote
pnpm run deploy
```

Apply remote migrations before deploying handlers that depend on them. After
deploy, verify `/health/ready`, exercise a non-production entitlement flow, and
confirm structured logs contain no token, email, device identifier, or secret.

Verify the production web-app CORS contract without sending a license token:

```bash
curl -i -X OPTIONS https://licenses.linguacode.dev/licenses/status \
  -H 'Origin: https://app.linguacode.dev' \
  -H 'Access-Control-Request-Method: GET' \
  -H 'Access-Control-Request-Headers: Authorization'
```

Expect `204` and `Access-Control-Allow-Origin:
https://app.linguacode.dev`. Repeat with an untrusted origin and confirm the
response omits `Access-Control-Allow-Origin`.
