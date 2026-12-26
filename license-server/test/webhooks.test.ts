import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../src/index';
import { setLicenseStatus } from '../src/lib/db';
import { verifyLicenseToken } from '../src/lib/sign';
import {
  buildSignedPolarWebhook,
  createMockEnv,
  generateEd25519Keypair,
} from './helpers';

const WEBHOOK_SECRET = `whsec_${btoa('polar-webhook-suite-secret')}`;

afterEach(() => {
  vi.restoreAllMocks();
});

async function postPolar(
  env: ReturnType<typeof createMockEnv>,
  event: { type: string; data: unknown },
  options?: {
    secret?: string;
    signatureOverride?: string;
    timestamp?: number;
    keyScheme?: 'standard' | 'polar-utf8';
  }
) {
  const signed = await buildSignedPolarWebhook(options?.secret ?? WEBHOOK_SECRET, event, {
    signatureOverride: options?.signatureOverride,
    timestamp: options?.timestamp,
    keyScheme: options?.keyScheme,
  });
  return app.request(
    'http://localhost/webhooks/polar',
    {
      method: 'POST',
      headers: signed.headers,
      body: signed.body,
    },
    env
  );
}

describe('POST /webhooks/polar', () => {
  it('rejects non-POST methods with 405', async () => {
    const res = await app.request('http://localhost/webhooks/polar', { method: 'GET' });
    expect(res.status).toBe(405);
    expect(res.headers.get('Allow')).toBe('POST');
  });

  it('rejects missing headers, invalid signatures, and stale timestamps', async () => {
    const keys = await generateEd25519Keypair();
    const env = createMockEnv({
      polarWebhookSecret: WEBHOOK_SECRET,
      privateKeyJwk: keys.privateKeyJwk,
      publicKeyJwk: keys.publicKeyJwk,
    });

    const missing = await app.request(
      'http://localhost/webhooks/polar',
      { method: 'POST', body: '{}' },
      env
    );
    expect(missing.status).toBe(400);

    const badSig = await postPolar(
      env,
      { type: 'order.paid', data: { id: 'ord_bad' } },
      { signatureOverride: 'v1,tampered==' }
    );
    expect(badSig.status).toBe(401);

    const stale = await postPolar(
      env,
      { type: 'order.paid', data: { id: 'ord_stale' } },
      { timestamp: Math.floor(Date.now() / 1000) - 600 }
    );
    expect(stale.status).toBe(401);
  });

  it('mints a Pro Lifetime token on order.paid, dedupes replays, and ignores sibling products or foreign orgs', async () => {
    const keys = await generateEd25519Keypair();
    const env = createMockEnv({
      polarWebhookSecret: WEBHOOK_SECRET,
      polarOrganizationId: 'org_johnny',
      privateKeyJwk: keys.privateKeyJwk,
      publicKeyJwk: keys.publicKeyJwk,
    });

    const foreignOrg = await postPolar(env, {
      type: 'order.paid',
      data: {
        id: 'ord_foreign',
        organization_id: 'org_other',
        customer: { email: 'buyer@example.com' },
        product: { id: 'prod-lifetime-222' },
      },
    });
    expect(foreignOrg.status).toBe(200);
    expect(await foreignOrg.json()).toMatchObject({ ok: true, ignored: 'unknown-organization' });

    const sibling = await postPolar(env, {
      type: 'order.paid',
      data: {
        id: 'ord_vitrine',
        organization_id: 'org_johnny',
        customer: { email: 'buyer@example.com' },
        product: { id: 'prod-vitrine-999' },
      },
    });
    expect(sibling.status).toBe(200);
    expect(await sibling.json()).toMatchObject({ ok: true, ignored: 'unknown-product' });
    expect(env.__db.licenses.size).toBe(0);

    const paidEvent = {
      type: 'order.paid',
      data: {
        id: 'ord_life_1',
        organization_id: 'org_johnny',
        customer: { email: 'buyer@example.com' },
        product: { id: 'prod-lifetime-222' },
      },
    };
    const res = await postPolar(env, paidEvent);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; licenseId: string };
    expect(body.ok).toBe(true);
    expect(env.__db.licenses.size).toBe(1);

    const row = env.__db.licenses.get(body.licenseId)!;
    expect(row.tier).toBe('pro_lifetime');
    expect(row.expires_at).toBeNull();
    expect(row.merchant_order_id).toBe('ord_life_1');

    const verified = await verifyLicenseToken(row.token, keys.publicKeyJwk);
    expect(verified.ok).toBe(true);

    const dup = await postPolar(env, paidEvent);
    expect(dup.status).toBe(200);
    expect(await dup.json()).toMatchObject({ ok: true, ignored: 'duplicate', licenseId: row.id });
    expect(env.__db.licenses.size).toBe(1);
  });

  it('refuses to ack order.paid while no POLAR_PRODUCT_* pin is set, so Polar retries it', async () => {
    const keys = await generateEd25519Keypair();
    const env = createMockEnv({
      polarWebhookSecret: WEBHOOK_SECRET,
      polarProductMonthly: '',
      polarProductLifetime: '',
      polarProductTeam: '',
      privateKeyJwk: keys.privateKeyJwk,
      publicKeyJwk: keys.publicKeyJwk,
    });
    const res = await postPolar(env, {
      type: 'order.paid',
      data: {
        id: 'ord_unconfigured',
        customer: { email: 'buyer@example.com' },
        product: { id: 'prod-lifetime-222' },
      },
    });
    expect(res.status).toBe(501);
    expect(await res.json()).toMatchObject({ ok: false, reason: 'not-implemented' });
    expect(env.__db.licenses.size).toBe(0);
  });

  it('handles subscription lifecycle: created ack, order.paid mint + renew, refund, and refunded-is-terminal guard', async () => {
    const keys = await generateEd25519Keypair();
    const env = createMockEnv({
      polarWebhookSecret: WEBHOOK_SECRET,
      polarOrganizationId: 'org_johnny',
      polarTeamDeviceLimit: '5',
      privateKeyJwk: keys.privateKeyJwk,
      publicKeyJwk: keys.publicKeyJwk,
    });

    const created = await postPolar(env, {
      type: 'subscription.created',
      data: {
        id: 'sub_1',
        organization_id: 'org_johnny',
        customer: { email: 'team@example.com' },
        product: { id: 'prod-team-333' },
      },
    });
    expect(await created.json()).toMatchObject({ ok: true, ignored: 'awaiting-order-paid' });
    expect(env.__db.licenses.size).toBe(0);

    const period1 = '2027-01-03T00:00:00Z';
    const minted = await postPolar(env, {
      type: 'order.paid',
      data: {
        id: 'ord_sub_1',
        organization_id: 'org_johnny',
        subscription_id: 'sub_1',
        customer: { email: 'team@example.com' },
        product: { id: 'prod-team-333' },
        subscription: { id: 'sub_1', current_period_end: period1 },
      },
    });
    const mintedBody = (await minted.json()) as { ok: boolean; licenseId: string };
    expect(mintedBody.ok).toBe(true);
    const row = env.__db.licenses.get(mintedBody.licenseId)!;
    expect(row.tier).toBe('team');
    expect(row.device_limit).toBe(5);
    expect(row.merchant_order_id).toBe('ord_sub_1');
    expect(row.merchant_subscription_id).toBe('sub_1');

    // Byte-identical replay does not refresh or create a second row.
    const dupOrder = await postPolar(env, {
      type: 'order.paid',
      data: {
        id: 'ord_sub_1',
        organization_id: 'org_johnny',
        subscription_id: 'sub_1',
        customer: { email: 'team@example.com' },
        product: { id: 'prod-team-333' },
        subscription: { id: 'sub_1', current_period_end: period1 },
      },
    });
    expect(await dupOrder.json()).toMatchObject({ ok: true, ignored: 'duplicate' });

    // Renewal advances expiry and refreshes the token.
    const period2 = '2027-02-03T00:00:00Z';
    const renewal = await postPolar(env, {
      type: 'order.paid',
      data: {
        id: 'ord_sub_2',
        organization_id: 'org_johnny',
        subscription_id: 'sub_1',
        customer: { email: 'team@example.com' },
        product: { id: 'prod-team-333' },
        subscription: { id: 'sub_1', current_period_end: period2 },
      },
    });
    expect(await renewal.json()).toMatchObject({
      ok: true,
      licenseId: row.id,
      refreshedTokenIssued: true,
      source: 'order.paid',
    });
    expect(env.__db.licenses.get(row.id)!.expires_at).toBe(Math.floor(Date.parse(period2) / 1000));

    // A partial refund or a refunded renewal keeps the license; only the minting order's full refund revokes it.
    const partial = await postPolar(env, {
      type: 'order.refunded',
      data: {
        id: 'ord_sub_1',
        status: 'partially_refunded',
        organization_id: 'org_johnny',
        subscription_id: 'sub_1',
      },
    });
    expect(await partial.json()).toMatchObject({ ok: true, ignored: 'partial-refund' });
    expect(env.__db.licenses.get(row.id)!.status).toBe('active');

    const renewalRefund = await postPolar(env, {
      type: 'order.refunded',
      data: {
        id: 'ord_sub_2',
        status: 'refunded',
        organization_id: 'org_johnny',
        subscription_id: 'sub_1',
      },
    });
    expect(await renewalRefund.json()).toMatchObject({
      ok: true,
      ignored: 'renewal-refund',
      licenseId: row.id,
    });
    expect(env.__db.licenses.get(row.id)!.status).toBe('active');

    // Refund revokes the subscription license.
    const refunded = await postPolar(env, {
      type: 'order.refunded',
      data: {
        id: 'ord_sub_1',
        organization_id: 'org_johnny',
        subscription_id: 'sub_1',
      },
    });
    expect(await refunded.json()).toMatchObject({ ok: true, licenseId: row.id, status: 'refunded' });
    expect(env.__db.licenses.get(row.id)!.status).toBe('refunded');

    // Subsequent cancellation, update, or revocation must NEVER downgrade refunded.
    const canceled = await postPolar(env, {
      type: 'subscription.canceled',
      data: { id: 'sub_1', organization_id: 'org_johnny' },
    });
    expect(await canceled.json()).toMatchObject({ ok: true, ignored: 'refunded', licenseId: row.id });
    expect(env.__db.licenses.get(row.id)!.status).toBe('refunded');

    const revoked = await postPolar(env, {
      type: 'subscription.revoked',
      data: { id: 'sub_1', organization_id: 'org_johnny' },
    });
    expect(await revoked.json()).toMatchObject({ ok: true, ignored: 'refunded', licenseId: row.id });
    expect(env.__db.licenses.get(row.id)!.status).toBe('refunded');

    const updated = await postPolar(env, {
      type: 'subscription.updated',
      data: {
        id: 'sub_1',
        organization_id: 'org_johnny',
        cancel_at_period_end: true,
        current_period_end: '2027-03-03T00:00:00Z',
      },
    });
    expect(await updated.json()).toMatchObject({ ok: true, ignored: 'refunded', licenseId: row.id });
    expect(env.__db.licenses.get(row.id)!.status).toBe('refunded');
  });

  it('ignores out-of-order already-refunded order.paid and unknown events', async () => {
    const keys = await generateEd25519Keypair();
    const env = createMockEnv({
      polarWebhookSecret: WEBHOOK_SECRET,
      privateKeyJwk: keys.privateKeyJwk,
      publicKeyJwk: keys.publicKeyJwk,
    });

    const alreadyRefunded = await postPolar(env, {
      type: 'order.paid',
      data: {
        id: 'ord_already_ref',
        refunded: true,
        customer: { email: 'buyer@example.com' },
        product: { id: 'prod-lifetime-222' },
      },
    });
    expect(await alreadyRefunded.json()).toMatchObject({
      ok: true,
      ignored: 'order-already-refunded',
    });
    expect(env.__db.licenses.size).toBe(0);

    const unknown = await postPolar(env, { type: 'checkout.created', data: { id: 'chk_1' } });
    expect(await unknown.json()).toMatchObject({ ok: true, ignored: 'unknown-event' });
  });

  it('resolves nested Polar product/customer organization_id and protects unpaid or revoked states', async () => {
    const keys = await generateEd25519Keypair();
    const env = createMockEnv({
      polarWebhookSecret: WEBHOOK_SECRET,
      polarOrganizationId: 'org_johnny',
      privateKeyJwk: keys.privateKeyJwk,
      publicKeyJwk: keys.publicKeyJwk,
    });

    const period1 = '2027-01-03T00:00:00Z';
    const minted = await postPolar(env, {
      type: 'order.paid',
      data: {
        id: 'ord_nested_1',
        subscription_id: 'sub_nested',
        customer: { email: 'sub@example.com', organization_id: 'org_johnny' },
        product: { id: 'prod-monthly-111', organization_id: 'org_johnny' },
        subscription: { id: 'sub_nested', current_period_end: period1 },
      },
    });
    const mintedBody = (await minted.json()) as { ok: boolean; licenseId: string };
    expect(mintedBody.ok).toBe(true);
    const row = env.__db.licenses.get(mintedBody.licenseId)!;
    const initialExpiresAt = row.expires_at;

    // Unpaid/past_due update with a later current_period_end must NOT mint a refreshed token.
    const pastDue = await postPolar(env, {
      type: 'subscription.updated',
      data: {
        id: 'sub_nested',
        status: 'past_due',
        cancel_at_period_end: false,
        current_period_end: '2027-02-03T00:00:00Z',
        product: { organization_id: 'org_johnny' },
      },
    });
    expect(await pastDue.json()).toMatchObject({ ok: true, licenseId: row.id });
    expect(env.__db.licenses.get(row.id)!.expires_at).toBe(initialExpiresAt);

    // Schedule cancellation at period end via nested customer.organization_id.
    const cancelScheduled = await postPolar(env, {
      type: 'subscription.canceled',
      data: {
        id: 'sub_nested',
        status: 'active',
        cancel_at_period_end: true,
        customer: { organization_id: 'org_johnny' },
      },
    });
    expect(await cancelScheduled.json()).toMatchObject({
      ok: true,
      licenseId: row.id,
      status: 'cancel_at_period_end',
    });

    // Final canceled update with cancel_at_period_end=false must NOT flip back to active.
    const ended = await postPolar(env, {
      type: 'subscription.updated',
      data: {
        id: 'sub_nested',
        status: 'canceled',
        cancel_at_period_end: false,
        product: { organization_id: 'org_johnny' },
      },
    });
    expect(await ended.json()).toMatchObject({ ok: true, licenseId: row.id, status: 'expired' });
    expect(env.__db.licenses.get(row.id)!.status).toBe('expired');

    // Out-of-order subscription.canceled or late order.paid must NOT resurrect an expired license.
    const lateCancel = await postPolar(env, {
      type: 'subscription.canceled',
      data: {
        id: 'sub_nested',
        cancel_at_period_end: true,
        product: { organization_id: 'org_johnny' },
      },
    });
    expect(await lateCancel.json()).toMatchObject({ ok: true, ignored: 'expired', licenseId: row.id });
    expect(env.__db.licenses.get(row.id)!.status).toBe('expired');

    const lateOrder = await postPolar(env, {
      type: 'order.paid',
      data: {
        id: 'ord_nested_late',
        subscription_id: 'sub_nested',
        customer: { email: 'sub@example.com', organization_id: 'org_johnny' },
        product: { id: 'prod-monthly-111', organization_id: 'org_johnny' },
        subscription: { id: 'sub_nested', current_period_end: '2027-04-03T00:00:00Z' },
      },
    });
    expect(await lateOrder.json()).toMatchObject({ ok: true, ignored: 'expired', licenseId: row.id });
    expect(env.__db.licenses.get(row.id)!.status).toBe('expired');

    // A renewal-order refund (matched through data.subscription.id + nested product.organization_id) leaves the row alone.
    const renewalRefund = await postPolar(env, {
      type: 'order.refunded',
      data: {
        id: 'ord_nested_renewal_not_initial',
        subscription: { id: 'sub_nested' },
        product: { organization_id: 'org_johnny' },
      },
    });
    expect(await renewalRefund.json()).toMatchObject({
      ok: true,
      ignored: 'renewal-refund',
      licenseId: row.id,
    });
    expect(env.__db.licenses.get(row.id)!.status).toBe('expired');
  });

  it('keeps a refund when a lifecycle write lands after it', async () => {
    const env = createMockEnv();
    env.__db.licenses.set('lic-race', {
      id: 'lic-race',
      token: 'tok',
      product_id: 'lingua_monthly',
      tier: 'pro',
      device_limit: 3,
      issued_to: 'buyer@example.com',
      issued_at: 1,
      expires_at: 2,
      support_window_ends_at: 3,
      status: 'refunded',
      merchant_order_id: 'ord-race',
      merchant_subscription_id: 'sub-race',
      created_at: 1,
      updated_at: 1,
    });
    // A subscription event that read the row before the refund writes afterwards.
    await setLicenseStatus(env.DB, 'lic-race', 'cancel_at_period_end');
    await setLicenseStatus(env.DB, 'lic-race', 'expired');
    expect(env.__db.licenses.get('lic-race')!.status).toBe('refunded');
  });

  it('scales Team device_limit by Polar seats on initial purchase and mid-cycle updates', async () => {
    const keys = await generateEd25519Keypair();
    const env = createMockEnv({
      polarWebhookSecret: WEBHOOK_SECRET,
      polarOrganizationId: 'org_johnny',
      polarTeamDeviceLimit: '3',
      privateKeyJwk: keys.privateKeyJwk,
      publicKeyJwk: keys.publicKeyJwk,
    });

    const minted = await postPolar(env, {
      type: 'order.paid',
      data: {
        id: 'ord_team_seats_1',
        subscription_id: 'sub_team_seats',
        seats: 4,
        customer: { email: 'lead@example.com', organization_id: 'org_johnny' },
        product: { id: 'prod-team-333', organization_id: 'org_johnny' },
        subscription: { id: 'sub_team_seats', current_period_end: '2027-01-15T00:00:00Z' },
      },
    });
    const mintedBody = (await minted.json()) as { ok: boolean; licenseId: string };
    expect(mintedBody.ok).toBe(true);
    expect(env.__db.licenses.get(mintedBody.licenseId)!.device_limit).toBe(12);

    // Mid-cycle seat expansion updates device_limit even when current_period_end is unchanged.
    const expanded = await postPolar(env, {
      type: 'subscription.updated',
      data: {
        id: 'sub_team_seats',
        status: 'active',
        seats: 6,
        current_period_end: '2027-01-15T00:00:00Z',
        product: { organization_id: 'org_johnny' },
      },
    });
    expect(await expanded.json()).toMatchObject({ ok: true, licenseId: mintedBody.licenseId });
    expect(env.__db.licenses.get(mintedBody.licenseId)!.device_limit).toBe(18);

    // Unpaid/past_due seat change must NOT raise device_limit.
    await postPolar(env, {
      type: 'subscription.updated',
      data: {
        id: 'sub_team_seats',
        status: 'past_due',
        seats: 20,
        product: { organization_id: 'org_johnny' },
      },
    });
    expect(env.__db.licenses.get(mintedBody.licenseId)!.device_limit).toBe(18);
  });

  it('delivers the paid license email with deep link, plan summary, and scaled devices on order.paid', async () => {
    const fetchMock = vi.fn(
      async (_input: Parameters<typeof fetch>[0], _init?: Parameters<typeof fetch>[1]) =>
        new Response(JSON.stringify({ id: 'em_webhook_1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      const keys = await generateEd25519Keypair();
      const env = createMockEnv({
        polarWebhookSecret: WEBHOOK_SECRET,
        polarOrganizationId: 'org_johnny',
        polarTeamDeviceLimit: '3',
        privateKeyJwk: keys.privateKeyJwk,
        publicKeyJwk: keys.publicKeyJwk,
        resendApiKey: 're_test_key',
      });

      const res = await postPolar(env, {
        type: 'order.paid',
        data: {
          id: 'ord_team_email_1',
          subscription_id: 'sub_team_email',
          seats: 2,
          customer: { email: 'team-buyer@example.com', organization_id: 'org_johnny' },
          product: { id: 'prod-team-333', organization_id: 'org_johnny' },
          subscription: { id: 'sub_team_email', current_period_end: '2027-02-20T00:00:00Z' },
        },
      });
      const body = (await res.json()) as {
        ok: boolean;
        licenseId: string;
        emailDelivered: boolean;
      };
      expect(body.ok).toBe(true);
      expect(body.emailDelivered).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const sent = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as {
        subject: string;
        html: string;
        text: string;
      };
      const row = env.__db.licenses.get(body.licenseId)!;
      expect(sent.subject).toBe('Your Lingua Team license');
      expect(sent.html).toContain('Welcome to Lingua Team');
      expect(sent.html).toContain(
        `href="lingua://license?token=${encodeURIComponent(row.token)}"`
      );
      expect(sent.html).toContain(
        'Included while active (current period through February 20, 2027)'
      );
      expect(sent.html).toContain('Up to 6 desktops + 6 browsers');
      expect(sent.text).toContain(row.token);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('mints a license when order.paid is signed with Polar original UTF-8 key for a whsec_ secret', async () => {
    const keys = await generateEd25519Keypair();
    const env = createMockEnv({
      polarWebhookSecret: WEBHOOK_SECRET,
      polarOrganizationId: 'org_johnny',
      privateKeyJwk: keys.privateKeyJwk,
      publicKeyJwk: keys.publicKeyJwk,
    });

    const res = await postPolar(
      env,
      {
        type: 'order.paid',
        data: {
          id: 'ord_polar_utf8_1',
          organization_id: 'org_johnny',
          customer: { email: 'legacy-key@example.com' },
          product: { id: 'prod-lifetime-222' },
        },
      },
      { keyScheme: 'polar-utf8' }
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; licenseId: string };
    expect(body.ok).toBe(true);
    const row = env.__db.licenses.get(body.licenseId);
    expect(row).toBeDefined();
    expect(row!.issued_to).toBe('legacy-key@example.com');
  });

  it('returns 501 not-implemented when POLAR_WEBHOOK_SECRET is empty after whsec_ or undefined', async () => {
    const keys = await generateEd25519Keypair();

    const emptyRemainderEnv = createMockEnv({
      polarWebhookSecret: 'whsec_',
      privateKeyJwk: keys.privateKeyJwk,
      publicKeyJwk: keys.publicKeyJwk,
    });
    const emptyRes = await postPolar(
      emptyRemainderEnv,
      { type: 'order.paid', data: { id: 'ord_empty_whsec' } },
      { secret: WEBHOOK_SECRET }
    );
    expect(emptyRes.status).toBe(501);
    expect(await emptyRes.json()).toEqual({
      ok: false,
      reason: 'not-implemented',
      message: 'POLAR_WEBHOOK_SECRET is empty after whsec_ prefix.',
    });

    const emptyMissingHeadersRes = await app.request(
      'http://localhost/webhooks/polar',
      { method: 'POST', body: '{}' },
      emptyRemainderEnv
    );
    expect(emptyMissingHeadersRes.status).toBe(501);

    const unsetEnv = createMockEnv({
      polarWebhookSecret: WEBHOOK_SECRET,
      privateKeyJwk: keys.privateKeyJwk,
      publicKeyJwk: keys.publicKeyJwk,
    });
    Reflect.deleteProperty(unsetEnv, 'POLAR_WEBHOOK_SECRET');
    const unsetRes = await postPolar(
      unsetEnv,
      { type: 'order.paid', data: { id: 'ord_unset_secret' } },
      { secret: WEBHOOK_SECRET }
    );
    expect(unsetRes.status).toBe(501);
    expect(await unsetRes.json()).toEqual({
      ok: false,
      reason: 'not-implemented',
      message: 'POLAR_WEBHOOK_SECRET is not set.',
    });
  });

  it('returns uniform 401 without leaking secret format and logs when a non-base64 whsec_ candidate is skipped', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const keys = await generateEd25519Keypair();
    const env = createMockEnv({
      polarWebhookSecret: 'whsec_legacy!secret',
      privateKeyJwk: keys.privateKeyJwk,
      publicKeyJwk: keys.publicKeyJwk,
    });

    const res = await postPolar(
      env,
      { type: 'order.paid', data: { id: 'ord_non_b64' } },
      {
        secret: 'whsec_legacy!secret',
        keyScheme: 'polar-utf8',
        signatureOverride: 'v1,tampered==',
      }
    );

    expect(res.status).toBe(401);
    const body = (await res.json()) as { ok: boolean; reason: string; message: string };
    expect(body).toEqual({
      ok: false,
      reason: 'invalid-signature',
      message: 'No v1 signature in the header matched the expected HMAC.',
    });
    expect(body.message.toLowerCase()).not.toContain('base64');

    const rawLines = logSpy.mock.calls.map((args) => String(args[0]));
    const loggedEvents = rawLines
      .map((line) => {
        try {
          return JSON.parse(line) as {
            event?: string;
            route?: string;
            webhookId?: string | null;
          };
        } catch {
          return null;
        }
      })
      .filter(
        (entry): entry is { event?: string; route?: string; webhookId?: string | null } =>
          entry !== null
      );
    expect(loggedEvents).toContainEqual(
      expect.objectContaining({
        event: 'webhooks.polar.base64_key_skipped',
        route: 'webhooks.polar',
        webhookId: expect.any(String),
      })
    );
    expect(
      rawLines.some(
        (line) =>
          line.includes('"event":"webhooks.polar.base64_key_skipped"') &&
          /"route":"webhooks\.polar"/.test(line)
      )
    ).toBe(true);
  });
});
