#!/usr/bin/env node
/**
 * Local smoke test — sign a synthetic Polar webhook using either the Standard
 * Webhooks key (`--scheme standard`, default) or Polar's original UTF-8 key
 * (`--scheme polar-utf8`), POST it to `/webhooks/polar`, and print the response.
 *
 * Usage:
 *   POLAR_WEBHOOK_SECRET=whsec_... \
 *   POLAR_PRODUCT_ID=<uuid> \
 *   node scripts/smoke-webhook.mjs --url https://licenses.linguacode.dev --email test@example.com [--scheme standard|polar-utf8]
 */

import crypto from 'node:crypto';

const STANDARD_BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+={0,2}$/;

const args = process.argv.slice(2);
function flag(name, fallback) {
  const idx = args.indexOf(`--${name}`);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
}

const schemeIdx = args.indexOf('--scheme');
const scheme = schemeIdx !== -1 ? (args[schemeIdx + 1] ?? '') : 'standard';
if (scheme !== 'standard' && scheme !== 'polar-utf8') {
  console.error(
    `error: invalid --scheme '${scheme || '(missing)'}'; expected 'standard' or 'polar-utf8'.`
  );
  process.exit(1);
}

const secret = (process.env.POLAR_WEBHOOK_SECRET ?? '').trim();
const productId = flag('product', process.env.POLAR_PRODUCT_ID || '');
const orgId = flag('org', process.env.POLAR_ORGANIZATION_ID || '');
const url = flag('url', 'http://127.0.0.1:8787');
const email = flag('email', 'smoke@example.com');
const eventType = flag('event', 'order.paid');
const subscriptionId = flag('subscription', '');
const periodEnd = flag('period-end', new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString());

if (!secret) {
  console.error('error: POLAR_WEBHOOK_SECRET env var is required.');
  process.exit(1);
}

function decodeBase64Strict(value) {
  if (!STANDARD_BASE64_PATTERN.test(value) && !BASE64URL_PATTERN.test(value)) return null;
  if (value.includes('=')) {
    if (value.length % 4 !== 0) return null;
  } else if (value.length % 4 === 1) {
    return null;
  }
  const padLength = (4 - (value.length % 4)) % 4;
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLength);
  const bytes = Buffer.from(normalized, 'base64');
  return bytes.length > 0 ? bytes : null;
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
  const remainder = secret.slice('whsec_'.length);
  if (remainder.length === 0) {
    console.error('error: POLAR_WEBHOOK_SECRET is empty after whsec_ prefix.');
    process.exit(1);
  }
  if (scheme === 'polar-utf8') {
    keyBytes = Buffer.from(secret, 'utf8');
  } else {
    keyBytes = decodeBase64Strict(remainder);
    if (!keyBytes) {
      console.error(
        'error: POLAR_WEBHOOK_SECRET remainder after whsec_ is not valid base64 for --scheme standard (use --scheme polar-utf8 for legacy non-base64 secrets).'
      );
      process.exit(1);
    }
  }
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
