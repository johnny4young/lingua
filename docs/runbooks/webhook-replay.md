# Runbook — Polar webhook replay

**Severity:** S1 (degraded). Customer paid but did not receive a license.
**Owner:** maintainer (single-operator rotation, see `docs/SERVER_OBSERVABILITY.md` § Rotation).
**Related:** `license-server/README.md` (webhook contract), `license-server/src/handlers/webhooks.ts`.

## Detection

The operator notices any of:

- The Polar dashboard reports a delivery failure (Settings → Webhooks → the endpoint → recent deliveries; Polar retries failed deliveries automatically with exponential backoff).
- Customer support email: "I paid but never got a license token".
- Log alert fires on `request.completed { route: 'webhooks.polar', errorClass: 'client' }` rate spike.
- Synthetic monitor fires on `request.completed { route: 'webhooks.polar', status: 5xx }` for >0% over 1h.

## Mitigation

Webhook processing is **idempotent** — replaying a successful delivery is safe; the handler dedupes by `merchant_order_id` / `merchant_subscription_id` in D1. Polar sends the Standard Webhooks headers (`webhook-id`, `webhook-timestamp`, and `webhook-signature` with `v1,<base64>` HMAC-SHA256 over `${webhook-id}.${webhook-timestamp}.${rawBody}`). For `whsec_` secrets, the worker accepts both Polar's original HMAC key (raw UTF-8 bytes of the full secret string, used for secrets generated before September 8, 2026 UTC) and the Standard Webhooks key (base64-decoded remainder after `whsec_`, used for secrets generated on or after September 8, 2026 UTC), alongside a ±5-minute timestamp window and D1 idempotency.

Preferred: resend from the dashboard.

1. Polar → Settings → Webhooks → the Lingua endpoint → open the failed delivery → **Resend**. The dashboard re-signs the original payload with a fresh `webhook-timestamp` and re-delivers it; no manual signature handling.

Manual replay (only if the dashboard resend is unavailable):

1. Copy the delivery's payload JSON from the dashboard.
2. Sanity-check the payload's `data.customer.email` (or `data.user.email`) matches the customer ticket.
3. Re-sign with a fresh Unix timestamp (within ±5 minutes) using `POLAR_WEBHOOK_SECRET` and send all three Standard Webhooks headers (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64>`) over the exact body bytes — reusing an old signature fails the ±5-minute replay window:
   ```bash
   # Sign `${WEBHOOK_ID}.${WEBHOOK_TS}.$(cat payload.json)` with POLAR_WEBHOOK_SECRET
   # (see license-server/scripts/smoke-webhook.mjs; pass --scheme polar-utf8 for pre-September-2026 whsec_ secrets)
   curl -X POST https://licenses.linguacode.dev/webhooks/polar \
     -H "webhook-id: <fresh-id>" \
     -H "webhook-timestamp: <current-unix-seconds>" \
     -H "webhook-signature: v1,<base64-hmac-sha256>" \
     -H "Content-Type: application/json" \
     --data-binary @payload.json
   ```
4. Tail logs in a second terminal to confirm:
   ```bash
   wrangler tail --format=pretty | grep -E '"route":"webhooks.polar"'
   ```
   - Success: `"event":"request.completed"` with `"route":"webhooks.polar"` and `"status":200`.
   - Idempotent retry: same request envelope with `"status":200`; D1 remains single-row because the handler dedupes by merchant id.
   - Failed: `"errorClass":"client"` with `"status":400` or `"status":401` → the signature or body bytes drifted; use the dashboard Resend instead.
   - Non-base64 `whsec_` secret fallback: `"event":"webhooks.polar.base64_key_skipped"` with `"route":"webhooks.polar"` precedes a `401` when `POLAR_WEBHOOK_SECRET` has a `whsec_` prefix whose remainder is not valid base64/base64url, indicating only Polar's original UTF-8 key candidate was checked.

## Rollback

Webhook replays are idempotent. If the replay landed but the customer still reports a missing license, the failure is downstream (Resend email delivery) — see `license-recovery.md` for the manual reissue path.

To revoke a license that was minted in error:

```sql
-- D1 console (wrangler d1 execute lingua-licenses --command)
UPDATE licenses
   SET status = 'refunded', updated_at = strftime('%s', 'now')
 WHERE merchant_order_id = '<order_id>';
```

The renderer will reflect the status change on the next `licenses/status` poll (within 24h on the desktop client; immediately on web).

## Customer-support note

Template reply (English; mirror in Spanish for ES customers):

```
Hi <name>,

We've replayed your purchase webhook and your license <last 4 of token> is
now active. The activation email is on its way to <email>; please check
spam if it doesn't land within 5 minutes.

If the activation still fails, reply with the email subject "License
recovery" and we'll resend the token directly.

— Lingua support
```

## Validation

Confirm the replay landed:

1. D1 row exists: `SELECT id, status, issued_to FROM licenses WHERE merchant_order_id = '<order_id>';` should return one row with `status = 'active'`.
2. Email delivery: check the Resend dashboard for the outbound message to `<customer_email>`.
3. Customer confirms receipt + activation in the desktop app.
