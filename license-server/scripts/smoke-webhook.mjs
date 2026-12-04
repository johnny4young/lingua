#!/usr/bin/env node
/**
 * Local smoke test — sign a synthetic Polar webhook with the same Standard
 * Webhooks HMAC-SHA256 scheme `src/lib/polar.ts` verifies, POST it to
 * `/webhooks/polar`, and print the response.
 *
 * Usage:
 *   POLAR_WEBHOOK_SECRET=whsec_... \
 *   POLAR_PRODUCT_ID=<uuid> \
 *   node scripts/smoke-webhook.mjs --url https://licenses.linguacode.dev --email test@example.com
 */

import crypto from 'node:crypto';

const args = process.argv.slice(2);
function flag(name, fallback) {
  const idx = args.indexOf(`--${name}`);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
}

const secret = process.env.POLAR_WEBHOOK_SECRET;
const productId = flag('product', process.env.POLAR_PRODUCT_ID || '');
const orgId = flag('org', process.env.POLAR_ORGANIZATION_ID || '');
const url = flag('url', 'http://127.0.0.1:8787');
const email = flag('email', 'smoke@example.com');
const eventType = flag('event', 'order.paid');
const subscriptionId = flag('subscription', '');
const periodEnd = flag(
  'period-end',
  new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
);

if (!secret) {
  console.error('error: POLAR_WEBHOOK_SECRET env var is required.');
  process.exit(1);
}

const webhookId = `msg_${crypto.randomUUID()}`;
const timestamp = String(Math.floor(Date.now() / 1000));
const payload = {
  type: eventType,
  data: {
    id: `ord_smoke_${Date.now()}`,
    customer: { email, ...(orgId ? { organization_id: orgId } : {}) },
    product: {
      id: productId || 'unconfigured-product-id',
      ...(orgId ? { organization_id: orgId } : {}),
    },
    ...(subscriptionId
      ? {
          subscription_id: subscriptionId,
          subscription: { id: subscriptionId, current_period_end: periodEnd },
        }
      : {}),
  },
};
const rawBody = JSON.stringify(payload);

let keyBytes;
if (secret.startsWith('whsec_')) {
  const b64 = secret.slice('whsec_'.length).replace(/-/g, '+').replace(/_/g, '/');
  keyBytes = Buffer.from(b64, 'base64');
} else {
  keyBytes = Buffer.from(secret, 'utf8');
}

const sig = crypto
  .createHmac('sha256', keyBytes)
  .update(`${webhookId}.${timestamp}.${rawBody}`)
  .digest('base64');

const target = `${url.replace(/\/$/, '')}/webhooks/polar`;
const res = await fetch(target, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'webhook-id': webhookId,
    'webhook-timestamp': timestamp,
    'webhook-signature': `v1,${sig}`,
  },
  body: rawBody,
});

console.log(`HTTP ${res.status}`);
console.log(await res.text());
process.exit(res.ok ? 0 : 1);
