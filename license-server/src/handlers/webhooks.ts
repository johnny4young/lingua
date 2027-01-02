/**
 * Polar webhook handler.
 *
 * Verifies Polar's webhook signature (both Polar's original UTF-8 key and
 * Standard Webhooks `whsec_` base64 key) + ±5min timestamp window,
 * dispatches events to D1-backed handlers, mints/refreshes Ed25519 offline
 * license tokens, and emails buyers via Resend.
 *
 * Idempotency & lifecycle invariants:
 *   - `order.paid` owns minting for both Pro Lifetime and subscriptions
 *     (storing both `merchant_order_id` and `merchant_subscription_id`).
 *   - `order.refunded` revokes only on a full refund of the minting order;
 *     partial refunds and refunded renewals are acked without a change.
 *   - `subscription.created` acks `awaiting-order-paid` so unpaid checkouts
 *     never mint tokens.
 *   - `refunded` is terminal: delayed updates, renewals, cancellations, or
 *     revocations never overwrite a refunded license.
 *   - Shared-org defense: only product UUIDs pinned in `POLAR_PRODUCT_*`
 *     (and matching `POLAR_ORGANIZATION_ID` when configured) mint licenses.
 *     Sibling products ack 200 `{ ok: true, ignored: 'unknown-product' }`;
 *     `order.paid` answers 501 while no pin is set so Polar keeps retrying.
 */

import { Hono, type Context } from 'hono';
import { errorResponse, methodNotAllowedResponse } from '../lib/errors';
import { jsonNoStore } from '../lib/json';
import { log } from '../lib/observability';
import {
  deviceLimitForProduct,
  hasProductPins,
  organizationMatches,
  resolveProductSku,
  verifyPolarWebhook,
  type LinguaProductId,
  type PolarEvent,
  type PolarKnownEvent,
} from '../lib/polar';
import { mintAndSignToken } from '../lib/tokens';
import {
  findLicenseByMerchantOrder,
  findLicenseByMerchantSubscription,
  insertLicense,
  refreshLicenseToken,
  setLicenseStatus,
  updateLicenseDeviceLimit,
} from '../lib/db';
import { sendLicenseEmail } from '../lib/resend';
import { resolveLicenseSigningKey } from '../lib/licenseKeys';
import type { Env } from '../index';

export const webhooksRouter = new Hono<{ Bindings: Env }>();

const SUPPORT_GRACE_SECONDS = 14 * 24 * 60 * 60;
/**
 * Pro Lifetime keeps its Pro entitlement forever. This window only covers
 * releases included with the initial one-time purchase; renewal remains an
 * optional future commerce flow.
 */
const PRO_LIFETIME_INCLUDED_UPDATES_SECONDS = 365 * 24 * 60 * 60;

webhooksRouter.post('/polar', async (c) => {
  const rawBody = await c.req.text();
  const verified = await verifyPolarWebhook(
    c.req.raw.headers,
    rawBody,
    c.env.POLAR_WEBHOOK_SECRET
  );
  if (!verified.ok) {
    if (verified.reason === 'invalid-secret') {
      return errorResponse(c, 'not-implemented', {
        message: verified.message,
      });
    }
    if (verified.reason === 'missing-headers') {
      return jsonNoStore(
        c,
        { ok: false, reason: 'missing-headers', message: verified.message },
        400
      );
    }
    if (verified.reason === 'invalid-signature' && verified.skippedInvalidBase64) {
      log('webhooks.polar.base64_key_skipped', {
        route: 'webhooks.polar',
        webhookId: c.req.header('webhook-id')?.trim() ?? null,
      });
    }
    return jsonNoStore(
      c,
      { ok: false, reason: verified.reason, message: verified.message },
      401
    );
  }

  let event: PolarEvent;
  try {
    event = JSON.parse(rawBody) as PolarEvent;
  } catch {
    return errorResponse(c, 'invalid-input', { message: 'Webhook body is not valid JSON.' });
  }

  if (!event || typeof event !== 'object' || typeof event.type !== 'string') {
    return errorResponse(c, 'invalid-input', {
      message: 'Webhook event missing `type`.',
    });
  }

  switch (event.type) {
    case 'order.paid':
      return handleOrderPaid(c, event as Extract<PolarKnownEvent, { type: 'order.paid' }>);
    case 'order.refunded':
      return handleOrderRefunded(c, event as Extract<PolarKnownEvent, { type: 'order.refunded' }>);
    case 'subscription.created':
      return handleSubscriptionCreated(
        c,
        event as Extract<PolarKnownEvent, { type: 'subscription.created' }>
      );
    case 'subscription.updated':
      return handleSubscriptionUpdated(
        c,
        event as Extract<PolarKnownEvent, { type: 'subscription.updated' }>
      );
    case 'subscription.canceled':
      return handleSubscriptionCanceled(
        c,
        event as Extract<PolarKnownEvent, { type: 'subscription.canceled' }>
      );
    case 'subscription.revoked':
      return handleSubscriptionRevoked(
        c,
        event as Extract<PolarKnownEvent, { type: 'subscription.revoked' }>
      );
    default:
      return jsonNoStore(c, { ok: true, ignored: 'unknown-event', type: event.type });
  }
});

webhooksRouter.all('/polar', (c) => methodNotAllowedResponse(c, ['POST']));

// --------------------------------------------------------- Event handlers

type WebhookContext = Context<{ Bindings: Env }>;

interface EmitArgs {
  licenseRowId: string;
  productId: LinguaProductId;
  issuedTo: string;
  issuedAt: number;
  expiresAt: number | null;
  supportWindowEndsAt: number;
  merchantOrderId: string | null;
  merchantSubscriptionId: string | null;
  deviceLimit: number;
}

async function emitLicenseAndEmail(c: WebhookContext, args: EmitArgs): Promise<Response> {
  const signingKey = resolveLicenseSigningKey(c.env);
  if (!signingKey) {
    return errorResponse(c, 'not-implemented', {
      message: 'LINGUA_LICENSE_PRIVATE_KEY_JWK is not configured.',
    });
  }

  const minted = await mintAndSignToken(
    {
      licenseId: args.licenseRowId,
      productId: args.productId,
      issuedTo: args.issuedTo,
      issuedAt: args.issuedAt,
      expiresAt: args.expiresAt,
      supportWindowEndsAt: args.supportWindowEndsAt,
    },
    signingKey.privateKeyJwk
  );
  if (!minted.ok) {
    return errorResponse(c, 'not-implemented', {
      message: `Token minting failed: ${minted.reason}`,
    });
  }

  await insertLicense(c.env.DB, {
    id: args.licenseRowId,
    token: minted.token,
    productId: args.productId,
    tier: tierForProduct(args.productId),
    deviceLimit: args.deviceLimit,
    issuedTo: args.issuedTo,
    issuedAt: args.issuedAt,
    expiresAt: args.expiresAt,
    supportWindowEndsAt: args.supportWindowEndsAt,
    status: 'active',
    merchantOrderId: args.merchantOrderId,
    merchantSubscriptionId: args.merchantSubscriptionId,
  });

  // Email is best-effort so a Resend outage never rolls back D1 persistence.
  const emailResult = await sendLicenseEmail({
    to: args.issuedTo,
    fromEmail: c.env.RESEND_FROM_EMAIL,
    fromName: c.env.RESEND_FROM_NAME,
    apiKey: c.env.RESEND_API_KEY,
    licenseToken: minted.token,
    tier: tierForProduct(args.productId),
    productId: args.productId,
    supportWindowEndsAt: args.supportWindowEndsAt,
    expiresAt: args.expiresAt,
    deviceLimit: args.deviceLimit,
  });

  return jsonNoStore(c, {
    ok: true,
    licenseId: args.licenseRowId,
    emailDelivered: emailResult.ok,
    emailReason: emailResult.ok ? undefined : emailResult.reason,
  });
}

interface PolarOrgContainer {
  organization_id?: string;
  product?: { organization_id?: string };
  customer?: { organization_id?: string };
  order?: {
    organization_id?: string;
    product?: { organization_id?: string };
    customer?: { organization_id?: string };
  };
}

// Polar Order and Subscription payloads place organization_id on nested product/customer
// objects rather than top-level data; check all canonical locations uniformly.
function extractOrganizationId(data: PolarOrgContainer | undefined): string | undefined {
  return (
    data?.organization_id ??
    data?.product?.organization_id ??
    data?.customer?.organization_id ??
    data?.order?.organization_id ??
    data?.order?.product?.organization_id ??
    data?.order?.customer?.organization_id
  );
}

async function handleOrderPaid(
  c: WebhookContext,
  event: Extract<PolarKnownEvent, { type: 'order.paid' }>
): Promise<Response> {
  const orderId = event.data?.id;
  const email = event.data?.customer?.email;
  const orgId = extractOrganizationId(event.data);

  if (!orderId || !email) {
    return errorResponse(c, 'invalid-input', {
      message: 'order.paid is missing required fields.',
    });
  }
  if (!organizationMatches(orgId, c.env)) {
    return jsonNoStore(c, { ok: true, ignored: 'unknown-organization', organizationId: orgId ?? null });
  }

  // A 200 here would drop the sale for good; a non-2xx keeps it in Polar's retry queue.
  if (!hasProductPins(c.env)) {
    return errorResponse(c, 'not-implemented', {
      message: 'POLAR_PRODUCT_* pins are not configured.',
    });
  }

  const polarProductId = event.data?.product?.id ?? event.data?.product_id;
  const productId = resolveProductSku(polarProductId, c.env);
  if (!productId) {
    return jsonNoStore(c, {
      ok: true,
      ignored: 'unknown-product',
      productId: polarProductId ?? null,
    });
  }

  if (event.data?.refunded === true || event.data?.status === 'refunded') {
    return jsonNoStore(c, { ok: true, ignored: 'order-already-refunded', orderId });
  }

  if (productId === 'lingua_monthly' || productId === 'lingua_team') {
    return handleSubscriptionOrderPaid(c, event, productId);
  }

  const existing = await findLicenseByMerchantOrder(c.env.DB, orderId);
  if (existing) {
    return jsonNoStore(c, { ok: true, ignored: 'duplicate', licenseId: existing.id });
  }

  const issuedAt = Math.floor(Date.now() / 1000);
  const supportWindowEndsAt = issuedAt + PRO_LIFETIME_INCLUDED_UPDATES_SECONDS;
  const deviceLimit = deviceLimitForProduct(productId, c.env);

  return emitLicenseAndEmail(c, {
    licenseRowId: crypto.randomUUID(),
    productId,
    issuedTo: email,
    issuedAt,
    expiresAt: null,
    supportWindowEndsAt,
    merchantOrderId: orderId,
    merchantSubscriptionId: null,
    deviceLimit,
  });
}

async function handleSubscriptionOrderPaid(
  c: WebhookContext,
  event: Extract<PolarKnownEvent, { type: 'order.paid' }>,
  productId: LinguaProductId
): Promise<Response> {
  const orderId = event.data?.id;
  const subscriptionId = event.data?.subscription_id ?? event.data?.subscription?.id;
  const email = event.data?.customer?.email;
  const periodEndIso = event.data?.subscription?.current_period_end;
  const seats = event.data?.seats ?? event.data?.subscription?.seats;

  if (!orderId || !subscriptionId || !email || !periodEndIso) {
    return errorResponse(c, 'invalid-input', {
      message:
        'subscription order.paid is missing order id, subscription id, customer email, or current_period_end.',
    });
  }

  const expiresAt = Math.floor(Date.parse(periodEndIso) / 1000);
  if (!Number.isFinite(expiresAt)) {
    return errorResponse(c, 'invalid-input', {
      message: 'subscription order.paid current_period_end is not a valid ISO timestamp.',
    });
  }

  const existing = await findLicenseByMerchantSubscription(c.env.DB, subscriptionId);
  if (existing) {
    if (existing.status === 'refunded' || existing.status === 'expired') {
      return jsonNoStore(c, { ok: true, ignored: existing.status, licenseId: existing.id });
    }
    if (
      existing.product_id === 'lingua_team' &&
      typeof seats === 'number' &&
      Number.isSafeInteger(seats) &&
      seats >= 1
    ) {
      const nextLimit = deviceLimitForProduct('lingua_team', c.env, seats);
      if (nextLimit !== existing.device_limit) {
        await updateLicenseDeviceLimit(c.env.DB, existing.id, nextLimit);
      }
    }
    const advanced = existing.expires_at === null || expiresAt > existing.expires_at;
    if (!advanced) {
      return jsonNoStore(c, { ok: true, ignored: 'duplicate', licenseId: existing.id });
    }
    const refreshed = await refreshSubscriptionLicense(c, existing.id, {
      productId: existing.product_id as LinguaProductId,
      issuedTo: existing.issued_to,
      issuedAt: existing.issued_at,
      renewsAt: expiresAt,
    });
    if (!refreshed.ok) return refreshed.response;
    return jsonNoStore(c, {
      ok: true,
      licenseId: existing.id,
      refreshedTokenIssued: true,
      source: 'order.paid',
    });
  }

  const issuedAt = Math.floor(Date.now() / 1000);
  const supportWindowEndsAt = expiresAt + SUPPORT_GRACE_SECONDS;
  const deviceLimit = deviceLimitForProduct(productId, c.env, seats);

  return emitLicenseAndEmail(c, {
    licenseRowId: crypto.randomUUID(),
    productId,
    issuedTo: email,
    issuedAt,
    expiresAt,
    supportWindowEndsAt,
    merchantOrderId: orderId,
    merchantSubscriptionId: subscriptionId,
    deviceLimit,
  });
}

async function handleOrderRefunded(
  c: WebhookContext,
  event: Extract<PolarKnownEvent, { type: 'order.refunded' }>
): Promise<Response> {
  const orgId = extractOrganizationId(event.data);
  if (!organizationMatches(orgId, c.env)) {
    return jsonNoStore(c, { ok: true, ignored: 'unknown-organization', organizationId: orgId ?? null });
  }

  const orderId = event.data?.order?.id ?? event.data?.id;
  const subscriptionId =
    event.data?.order?.subscription_id ??
    event.data?.subscription_id ??
    event.data?.subscription?.id;
  if (!orderId && !subscriptionId) {
    return errorResponse(c, 'invalid-input', { message: 'order.refunded missing order id.' });
  }

  if ((event.data?.order?.status ?? event.data?.status) === 'partially_refunded') {
    return jsonNoStore(c, { ok: true, ignored: 'partial-refund', orderId: orderId ?? null });
  }

  // Only the order that minted the license revokes it. A refunded renewal leaves the
  // subscription row to expire at its period end or to `subscription.revoked`.
  const license = orderId ? await findLicenseByMerchantOrder(c.env.DB, orderId) : null;
  if (!license) {
    const renewed = subscriptionId
      ? await findLicenseByMerchantSubscription(c.env.DB, subscriptionId)
      : null;
    if (renewed) {
      return jsonNoStore(c, { ok: true, ignored: 'renewal-refund', licenseId: renewed.id });
    }
    return jsonNoStore(c, { ok: true, ignored: 'unknown-order', orderId: orderId ?? null });
  }

  await setLicenseStatus(c.env.DB, license.id, 'refunded');
  return jsonNoStore(c, { ok: true, licenseId: license.id, status: 'refunded' });
}

async function handleSubscriptionCreated(
  c: WebhookContext,
  event: Extract<PolarKnownEvent, { type: 'subscription.created' }>
): Promise<Response> {
  const subscriptionId = event.data?.id;
  const orgId = extractOrganizationId(event.data);
  if (!subscriptionId) {
    return errorResponse(c, 'invalid-input', {
      message: 'subscription.created is missing subscription id.',
    });
  }
  if (!organizationMatches(orgId, c.env)) {
    return jsonNoStore(c, { ok: true, ignored: 'unknown-organization', organizationId: orgId ?? null });
  }

  const polarProductId = event.data?.product?.id ?? event.data?.product_id;
  const productId = resolveProductSku(polarProductId, c.env);
  if (!productId) {
    return jsonNoStore(c, {
      ok: true,
      ignored: 'unknown-product',
      productId: polarProductId ?? null,
    });
  }
  if (productId === 'lingua_lifetime') {
    return jsonNoStore(c, { ok: true, ignored: 'lifetime-handled-by-order-paid' });
  }

  const existing = await findLicenseByMerchantSubscription(c.env.DB, subscriptionId);
  if (existing) {
    return jsonNoStore(c, { ok: true, ignored: 'duplicate', licenseId: existing.id });
  }

  return jsonNoStore(c, { ok: true, ignored: 'awaiting-order-paid', subscriptionId });
}

async function handleSubscriptionUpdated(
  c: WebhookContext,
  event: Extract<PolarKnownEvent, { type: 'subscription.updated' }>
): Promise<Response> {
  const subscriptionId = event.data?.id;
  if (!subscriptionId) {
    return errorResponse(c, 'invalid-input', {
      message: 'subscription.updated is missing subscription id.',
    });
  }
  const orgId = extractOrganizationId(event.data);
  if (!organizationMatches(orgId, c.env)) {
    return jsonNoStore(c, {
      ok: true,
      ignored: 'unknown-organization',
      organizationId: orgId ?? null,
    });
  }

  const license = await findLicenseByMerchantSubscription(c.env.DB, subscriptionId);
  if (!license) {
    return jsonNoStore(c, { ok: true, ignored: 'unknown-subscription', subscriptionId });
  }
  if (license.status === 'refunded' || license.status === 'expired') {
    return jsonNoStore(c, { ok: true, ignored: license.status, licenseId: license.id });
  }

  const subStatus = event.data?.status;
  const cancelAtPeriodEnd = event.data?.cancel_at_period_end === true;
  if (subStatus === 'canceled' && !cancelAtPeriodEnd) {
    await setLicenseStatus(c.env.DB, license.id, 'expired');
    return jsonNoStore(c, { ok: true, licenseId: license.id, status: 'expired' });
  }
  if (cancelAtPeriodEnd) {
    await setLicenseStatus(c.env.DB, license.id, 'cancel_at_period_end');
  } else if (
    license.status === 'cancel_at_period_end' &&
    (subStatus === 'active' || subStatus === 'trialing')
  ) {
    await setLicenseStatus(c.env.DB, license.id, 'active');
  }

  if (
    (subStatus === 'active' || subStatus === 'trialing') &&
    license.product_id === 'lingua_team' &&
    typeof event.data?.seats === 'number' &&
    Number.isSafeInteger(event.data.seats) &&
    event.data.seats >= 1
  ) {
    const nextLimit = deviceLimitForProduct('lingua_team', c.env, event.data.seats);
    if (nextLimit !== license.device_limit) {
      await updateLicenseDeviceLimit(c.env.DB, license.id, nextLimit);
    }
  }

  // Only mint extended offline tokens when Polar reports the subscription is active.
  if (subStatus !== 'active') {
    return jsonNoStore(c, { ok: true, licenseId: license.id, cancelAtPeriodEnd });
  }

  const periodEndIso = event.data?.current_period_end;
  const renewsAt = periodEndIso ? Math.floor(Date.parse(periodEndIso) / 1000) : Number.NaN;
  const advanced =
    Number.isFinite(renewsAt) && (license.expires_at === null || renewsAt > license.expires_at);
  if (!advanced) {
    return jsonNoStore(c, { ok: true, licenseId: license.id, cancelAtPeriodEnd });
  }

  const refreshed = await refreshSubscriptionLicense(c, license.id, {
    productId: license.product_id as LinguaProductId,
    issuedTo: license.issued_to,
    issuedAt: license.issued_at,
    renewsAt,
  });
  if (!refreshed.ok) return refreshed.response;
  return jsonNoStore(c, {
    ok: true,
    licenseId: license.id,
    refreshedTokenIssued: true,
    cancelAtPeriodEnd,
    source: 'subscription.updated',
  });
}

async function handleSubscriptionCanceled(
  c: WebhookContext,
  event: Extract<PolarKnownEvent, { type: 'subscription.canceled' }>
): Promise<Response> {
  const subscriptionId = event.data?.id;
  if (!subscriptionId) {
    return errorResponse(c, 'invalid-input', {
      message: 'subscription.canceled missing data.id.',
    });
  }
  const orgId = extractOrganizationId(event.data);
  if (!organizationMatches(orgId, c.env)) {
    return jsonNoStore(c, {
      ok: true,
      ignored: 'unknown-organization',
      organizationId: orgId ?? null,
    });
  }

  const license = await findLicenseByMerchantSubscription(c.env.DB, subscriptionId);
  if (!license) {
    return jsonNoStore(c, { ok: true, ignored: 'unknown-subscription', subscriptionId });
  }
  if (license.status === 'refunded' || license.status === 'expired') {
    return jsonNoStore(c, { ok: true, ignored: license.status, licenseId: license.id });
  }

  const nextStatus =
    event.data?.status === 'canceled' && event.data?.cancel_at_period_end !== true
      ? 'expired'
      : 'cancel_at_period_end';
  await setLicenseStatus(c.env.DB, license.id, nextStatus);
  return jsonNoStore(c, { ok: true, licenseId: license.id, status: nextStatus });
}

async function handleSubscriptionRevoked(
  c: WebhookContext,
  event: Extract<PolarKnownEvent, { type: 'subscription.revoked' }>
): Promise<Response> {
  const subscriptionId = event.data?.id;
  if (!subscriptionId) {
    return errorResponse(c, 'invalid-input', {
      message: 'subscription.revoked missing data.id.',
    });
  }
  const orgId = extractOrganizationId(event.data);
  if (!organizationMatches(orgId, c.env)) {
    return jsonNoStore(c, {
      ok: true,
      ignored: 'unknown-organization',
      organizationId: orgId ?? null,
    });
  }

  const license = await findLicenseByMerchantSubscription(c.env.DB, subscriptionId);
  if (!license) {
    return jsonNoStore(c, { ok: true, ignored: 'unknown-subscription', subscriptionId });
  }
  if (license.status === 'refunded') {
    return jsonNoStore(c, { ok: true, ignored: 'refunded', licenseId: license.id });
  }

  await setLicenseStatus(c.env.DB, license.id, 'expired');
  return jsonNoStore(c, { ok: true, licenseId: license.id, status: 'expired' });
}

async function refreshSubscriptionLicense(
  c: WebhookContext,
  licenseId: string,
  args: { productId: LinguaProductId; issuedTo: string; issuedAt: number; renewsAt: number }
): Promise<{ ok: true } | { ok: false; response: Response }> {
  const signingKey = resolveLicenseSigningKey(c.env);
  if (!signingKey) {
    return {
      ok: false,
      response: errorResponse(c, 'not-implemented', {
        message: 'LINGUA_LICENSE_PRIVATE_KEY_JWK is not configured.',
      }),
    };
  }
  const supportWindowEndsAt = args.renewsAt + SUPPORT_GRACE_SECONDS;
  const minted = await mintAndSignToken(
    {
      licenseId,
      productId: args.productId,
      issuedTo: args.issuedTo,
      issuedAt: args.issuedAt,
      expiresAt: args.renewsAt,
      supportWindowEndsAt,
    },
    signingKey.privateKeyJwk
  );
  if (!minted.ok) {
    return {
      ok: false,
      response: errorResponse(c, 'not-implemented', {
        message: `Token re-mint failed: ${minted.reason}`,
      }),
    };
  }
  await refreshLicenseToken(c.env.DB, licenseId, minted.token, args.renewsAt, supportWindowEndsAt);
  return { ok: true };
}

function tierForProduct(productId: LinguaProductId): 'pro' | 'pro_lifetime' | 'team' {
  if (productId === 'lingua_lifetime') return 'pro_lifetime';
  if (productId === 'lingua_team') return 'team';
  return 'pro';
}
