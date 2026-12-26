/**
 * Polar webhook signature verification, event types, and product mapping.
 *
 * Polar uses the Standard Webhooks headers (`webhook-id`, `webhook-timestamp`,
 * `webhook-signature: v1,<base64>`) with an HMAC-SHA256 digest computed over
 * `${webhook-id}.${webhook-timestamp}.${rawBody}`. For `whsec_`-prefixed
 * secrets, Polar accepts two valid HMAC keys:
 *   1. Polar's original key: raw UTF-8 bytes of the full `whsec_...` string
 *      (secrets generated before September 8, 2026, 00:00 UTC).
 *   2. Standard Webhooks key: base64-decoded bytes of the remainder after
 *      `whsec_` (secrets generated on or after September 8, 2026, 00:00 UTC).
 * Unprefixed secrets (e.g. local tests or `polar_whs_*`) use raw UTF-8 bytes.
 *
 * Shared-organization defense: the Polar organization also sells sibling products.
 * Every mint path resolves `data.product.id` against maintainer-owned env pins
 * (`POLAR_PRODUCT_MONTHLY`, `POLAR_PRODUCT_LIFETIME`, `POLAR_PRODUCT_TEAM`) and
 * optionally validates `POLAR_ORGANIZATION_ID`. Unset pins fail safe as
 * `unknown-product`, and sibling products never mint Lingua licenses.
 */

const ENCODER = new TextEncoder();
const FIVE_MINUTES_MS = 5 * 60 * 1000;
const STANDARD_BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+={0,2}$/;

type PolarVerifyFailure =
  | { ok: false; reason: 'missing-headers'; message: string }
  | { ok: false; reason: 'bad-timestamp'; message: string }
  | { ok: false; reason: 'replay-window'; message: string }
  | { ok: false; reason: 'invalid-signature'; message: string; skippedInvalidBase64?: boolean }
  | { ok: false; reason: 'invalid-secret'; message: string };

export type PolarVerifyResult = { ok: true; webhookId: string } | PolarVerifyFailure;

function decodeBase64Strict(value: string): Uint8Array | null {
  if (!STANDARD_BASE64_PATTERN.test(value) && !BASE64URL_PATTERN.test(value)) return null;
  if (value.includes('=')) {
    if (value.length % 4 !== 0) return null;
  } else if (value.length % 4 === 1) {
    return null;
  }

  const padLength = (4 - (value.length % 4)) % 4;
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLength);
  let binary: string;
  try {
    binary = atob(normalized);
  } catch {
    return null;
  }
  if (binary.length === 0) return null;

  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function deriveCandidateKeys(
  trimmedSecret: string
): { keys: Uint8Array[]; skippedInvalidBase64: boolean } | { error: string } {
  if (trimmedSecret.length === 0) {
    return { error: 'POLAR_WEBHOOK_SECRET is not set.' };
  }

  if (!trimmedSecret.startsWith('whsec_')) {
    return { keys: [ENCODER.encode(trimmedSecret)], skippedInvalidBase64: false };
  }

  const remainder = trimmedSecret.slice('whsec_'.length);
  if (remainder.length === 0) {
    return { error: 'POLAR_WEBHOOK_SECRET is empty after whsec_ prefix.' };
  }

  const keys: Uint8Array[] = [ENCODER.encode(trimmedSecret)];
  const decoded = decodeBase64Strict(remainder);
  if (decoded !== null) {
    keys.push(decoded);
    return { keys, skippedInvalidBase64: false };
  }

  return { keys, skippedInvalidBase64: true };
}

async function hmacSha256Base64(keyBytes: Uint8Array, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    ENCODER.encode(message) as BufferSource
  );
  let binary = '';
  const bytes = new Uint8Array(signature);
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function constantTimeEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i += 1) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}

export async function verifyPolarWebhook(
  headers: Headers,
  rawBody: string,
  secret: string | undefined,
  now: number = Date.now()
): Promise<PolarVerifyResult> {
  const trimmed = (secret ?? '').trim();
  const derived = deriveCandidateKeys(trimmed);
  if ('error' in derived) {
    return { ok: false, reason: 'invalid-secret', message: derived.error };
  }

  const webhookId = headers.get('webhook-id')?.trim();
  const webhookTimestamp = headers.get('webhook-timestamp')?.trim();
  const webhookSignature = headers.get('webhook-signature')?.trim();

  if (!webhookId || !webhookTimestamp || !webhookSignature) {
    return {
      ok: false,
      reason: 'missing-headers',
      message: 'webhook-id, webhook-timestamp, and webhook-signature are all required.',
    };
  }

  if (!/^\d+$/.test(webhookTimestamp)) {
    return { ok: false, reason: 'bad-timestamp', message: 'webhook-timestamp must be numeric unix seconds.' };
  }
  const ts = Number(webhookTimestamp);
  if (!Number.isSafeInteger(ts)) {
    return { ok: false, reason: 'bad-timestamp', message: 'webhook-timestamp is out of range.' };
  }
  const tsMs = ts * 1000;
  if (Math.abs(now - tsMs) > FIVE_MINUTES_MS) {
    return {
      ok: false,
      reason: 'replay-window',
      message: 'webhook-timestamp is outside the ±5min window.',
    };
  }

  const signingString = `${webhookId}.${webhookTimestamp}.${rawBody}`;
  let expectedSignatures: string[];
  try {
    expectedSignatures = await Promise.all(
      derived.keys.map((keyBytes) => hmacSha256Base64(keyBytes, signingString))
    );
  } catch (error) {
    return {
      ok: false,
      reason: 'invalid-secret',
      message: error instanceof Error ? error.message : 'POLAR_WEBHOOK_SECRET is invalid.',
    };
  }

  let matched = 0;
  for (const piece of webhookSignature.split(/\s+/)) {
    const comma = piece.indexOf(',');
    if (comma === -1) continue;
    const version = piece.slice(0, comma);
    const sig = piece.slice(comma + 1);
    if (version !== 'v1' || sig.length === 0) continue;
    for (const expected of expectedSignatures) {
      matched |= constantTimeEquals(sig, expected) ? 1 : 0;
    }
  }
  if (matched === 1) {
    return { ok: true, webhookId };
  }

  return {
    ok: false,
    reason: 'invalid-signature',
    message: 'No v1 signature in the header matched the expected HMAC.',
    ...(derived.skippedInvalidBase64 ? { skippedInvalidBase64: true } : {}),
  };
}

// ---------------------------------------------------------- Event types

export type LinguaProductId = 'lingua_monthly' | 'lingua_lifetime' | 'lingua_team';

interface PolarProductRef {
  id?: string;
  name?: string;
  organization_id?: string;
}

interface PolarCustomerRef {
  email?: string;
  organization_id?: string;
}

interface PolarOrderPaidEvent {
  type: 'order.paid';
  data: {
    id: string;
    status?: string;
    refunded?: boolean;
    billing_reason?: string;
    subscription_id?: string | null;
    product_id?: string;
    organization_id?: string;
    customer?: PolarCustomerRef;
    product?: PolarProductRef;
    subscription?: { id?: string; current_period_end?: string | null; seats?: number | null };
    seats?: number | null;
    amount?: number;
  };
}

interface PolarOrderRefundedEvent {
  type: 'order.refunded';
  data: {
    id?: string;
    status?: string;
    subscription_id?: string | null;
    organization_id?: string;
    product?: PolarProductRef;
    customer?: PolarCustomerRef;
    subscription?: { id?: string };
    order?: {
      id?: string;
      status?: string;
      subscription_id?: string | null;
      organization_id?: string;
      product?: PolarProductRef;
      customer?: PolarCustomerRef;
    };
  };
}

interface PolarSubscriptionCreatedEvent {
  type: 'subscription.created';
  data: {
    id: string;
    product_id?: string;
    organization_id?: string;
    customer?: PolarCustomerRef;
    product?: PolarProductRef;
    current_period_end?: string | null;
  };
}

interface PolarSubscriptionUpdatedEvent {
  type: 'subscription.updated';
  data: {
    id: string;
    organization_id?: string;
    product?: PolarProductRef;
    customer?: PolarCustomerRef;
    current_period_end?: string | null;
    cancel_at_period_end?: boolean;
    status?: string;
    seats?: number | null;
  };
}

interface PolarSubscriptionCanceledEvent {
  type: 'subscription.canceled';
  data: {
    id: string;
    organization_id?: string;
    product?: PolarProductRef;
    customer?: PolarCustomerRef;
    cancel_at_period_end?: boolean;
    status?: string;
  };
}

interface PolarSubscriptionRevokedEvent {
  type: 'subscription.revoked';
  data: {
    id: string;
    organization_id?: string;
    product?: PolarProductRef;
    customer?: PolarCustomerRef;
  };
}

export type PolarKnownEvent =
  | PolarOrderPaidEvent
  | PolarOrderRefundedEvent
  | PolarSubscriptionCreatedEvent
  | PolarSubscriptionUpdatedEvent
  | PolarSubscriptionCanceledEvent
  | PolarSubscriptionRevokedEvent;

export type PolarEvent = PolarKnownEvent | { type: string; data?: unknown };

export interface PolarProductEnv {
  POLAR_ORGANIZATION_ID?: string;
  POLAR_PRODUCT_MONTHLY?: string;
  POLAR_PRODUCT_LIFETIME?: string;
  POLAR_PRODUCT_TEAM?: string;
  POLAR_TEAM_DEVICE_LIMIT?: string;
}

/**
 * When POLAR_ORGANIZATION_ID is pinned, reject events from any other org
 * (or events that omit organization_id). Unset env stays permissive for
 * local/minimal test setups.
 */
export function organizationMatches(
  organizationId: string | undefined,
  env: PolarProductEnv
): boolean {
  const expected = env.POLAR_ORGANIZATION_ID?.trim();
  if (!expected) return true;
  if (!organizationId || organizationId.trim() === '') return false;
  return organizationId.trim() === expected;
}

/**
 * Map a Polar product UUID to the canonical Lingua SKU via maintainer-owned
 * env pins. Unset pins never match; sibling products in the shared Polar
 * organization always return null.
 */
export function resolveProductSku(
  productId: string | undefined,
  env: PolarProductEnv
): LinguaProductId | null {
  const candidate = productId?.trim();
  if (!candidate) return null;

  const monthly = env.POLAR_PRODUCT_MONTHLY?.trim();
  const lifetime = env.POLAR_PRODUCT_LIFETIME?.trim();
  const team = env.POLAR_PRODUCT_TEAM?.trim();

  if (monthly && candidate === monthly) return 'lingua_monthly';
  if (lifetime && candidate === lifetime) return 'lingua_lifetime';
  if (team && candidate === team) return 'lingua_team';
  return null;
}

/** True once at least one Lingua product pin is set; an unpinned Worker must not ack sales. */
export function hasProductPins(env: PolarProductEnv): boolean {
  return [env.POLAR_PRODUCT_MONTHLY, env.POLAR_PRODUCT_LIFETIME, env.POLAR_PRODUCT_TEAM].some(
    (pin) => (pin?.trim() ?? '') !== ''
  );
}

/**
 * Device limit per product. Monthly and Pro Lifetime are hard-3; Team uses
 * maintainer-owned POLAR_TEAM_DEVICE_LIMIT as devices per seat (clamped 1..1000,
 * fallback 3) scaled by Polar's paid seat count when present (capped at 1000).
 */
export function deviceLimitForProduct(
  productId: LinguaProductId,
  env: PolarProductEnv,
  seats?: number | null
): number {
  if (productId !== 'lingua_team') return 3;
  const raw = env.POLAR_TEAM_DEVICE_LIMIT?.trim();
  const parsed = raw && /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : Number.NaN;
  const perSeat = Number.isFinite(parsed) && parsed >= 1 && parsed <= 1000 ? parsed : 3;
  const seatCount =
    typeof seats === 'number' && Number.isSafeInteger(seats) && seats >= 1 ? seats : 1;
  return Math.min(1000, perSeat * seatCount);
}
