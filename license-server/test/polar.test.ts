import { describe, expect, it } from 'vitest';
import {
  deviceLimitForProduct,
  organizationMatches,
  resolveProductSku,
  verifyPolarWebhook,
} from '../src/lib/polar';
import { buildSignedPolarWebhook } from './helpers';

const PLAIN_SECRET = 'polar-unit-test-secret';
const WHSEC_SECRET = `whsec_${btoa('polar-base64-unit-test-secret')}`;

describe('verifyPolarWebhook', () => {
  it('accepts a valid Standard Webhooks signature with plain and whsec_ secrets', async () => {
    const now = 1_765_000_000_000;
    const ts = Math.floor(now / 1000);
    for (const secret of [PLAIN_SECRET, WHSEC_SECRET]) {
      const signed = await buildSignedPolarWebhook(
        secret,
        { type: 'order.paid', data: { id: 'ord_1' } },
        { webhookId: 'msg_1', timestamp: ts }
      );
      const res = await verifyPolarWebhook(signed.headers, signed.body, secret, now);
      expect(res).toEqual({ ok: true, webhookId: 'msg_1' });
    }
  });

  it('accepts multi-signature headers when one v1 entry matches', async () => {
    const now = 1_765_000_000_000;
    const ts = Math.floor(now / 1000);
    const signed = await buildSignedPolarWebhook(
      WHSEC_SECRET,
      { type: 'order.paid', data: { id: 'ord_2' } },
      { webhookId: 'msg_2', timestamp: ts }
    );
    const valid = signed.headers.get('webhook-signature')!;
    signed.headers.set('webhook-signature', `v1,badSig== ${valid}`);
    const res = await verifyPolarWebhook(signed.headers, signed.body, WHSEC_SECRET, now);
    expect(res).toEqual({ ok: true, webhookId: 'msg_2' });
  });

  it('rejects empty secret, missing headers, bad timestamp, replay window, and bad signature', async () => {
    const now = 1_765_000_000_000;
    const ts = Math.floor(now / 1000);
    const signed = await buildSignedPolarWebhook(
      PLAIN_SECRET,
      { type: 'order.paid', data: { id: 'ord_3' } },
      { timestamp: ts }
    );

    expect((await verifyPolarWebhook(signed.headers, signed.body, '', now)).ok).toBe(false);
    expect(
      await verifyPolarWebhook(new Headers(), signed.body, PLAIN_SECRET, now)
    ).toMatchObject({ ok: false, reason: 'missing-headers' });

    const nonNumericHeaders = new Headers(signed.headers);
    nonNumericHeaders.set('webhook-timestamp', '1765000000abc');
    expect(
      await verifyPolarWebhook(nonNumericHeaders, signed.body, PLAIN_SECRET, now)
    ).toMatchObject({ ok: false, reason: 'bad-timestamp' });

    const stale = await buildSignedPolarWebhook(
      PLAIN_SECRET,
      { type: 'order.paid', data: { id: 'ord_3' } },
      { timestamp: ts - 600 }
    );
    expect(await verifyPolarWebhook(stale.headers, stale.body, PLAIN_SECRET, now)).toMatchObject({
      ok: false,
      reason: 'replay-window',
    });

    const badSig = await buildSignedPolarWebhook(
      PLAIN_SECRET,
      { type: 'order.paid', data: { id: 'ord_3' } },
      { timestamp: ts, signatureOverride: 'v1,wrong==' }
    );
    expect(await verifyPolarWebhook(badSig.headers, badSig.body, PLAIN_SECRET, now)).toMatchObject({
      ok: false,
      reason: 'invalid-signature',
    });
  });
});

describe('organizationMatches & resolveProductSku & deviceLimitForProduct', () => {
  it('allows any org when POLAR_ORGANIZATION_ID is unset and pins when set', () => {
    expect(organizationMatches(undefined, {})).toBe(true);
    expect(organizationMatches('org_a', { POLAR_ORGANIZATION_ID: 'org_a' })).toBe(true);
    expect(organizationMatches('org_b', { POLAR_ORGANIZATION_ID: 'org_a' })).toBe(false);
    expect(organizationMatches(undefined, { POLAR_ORGANIZATION_ID: 'org_a' })).toBe(false);
  });

  it('resolves only configured product UUIDs and rejects unset or sibling products', () => {
    const env = {
      POLAR_PRODUCT_MONTHLY: 'prod-m',
      POLAR_PRODUCT_LIFETIME: 'prod-l',
      POLAR_PRODUCT_TEAM: 'prod-t',
    };
    expect(resolveProductSku('prod-m', env)).toBe('lingua_monthly');
    expect(resolveProductSku('prod-l', env)).toBe('lingua_lifetime');
    expect(resolveProductSku('prod-t', env)).toBe('lingua_team');
    expect(resolveProductSku('prod-vitrine', env)).toBeNull();
    expect(resolveProductSku('prod-m', {})).toBeNull();
  });

  it('enforces maintainer-owned team device limits and hard-3 for non-team', () => {
    expect(deviceLimitForProduct('lingua_monthly', { POLAR_TEAM_DEVICE_LIMIT: '25' }, 10)).toBe(3);
    expect(deviceLimitForProduct('lingua_lifetime', { POLAR_TEAM_DEVICE_LIMIT: '25' }, 10)).toBe(3);
    expect(deviceLimitForProduct('lingua_team', { POLAR_TEAM_DEVICE_LIMIT: '10' })).toBe(10);
    expect(deviceLimitForProduct('lingua_team', { POLAR_TEAM_DEVICE_LIMIT: '3' }, 4)).toBe(12);
    expect(deviceLimitForProduct('lingua_team', { POLAR_TEAM_DEVICE_LIMIT: '5' }, 500)).toBe(1000);
    expect(deviceLimitForProduct('lingua_team', { POLAR_TEAM_DEVICE_LIMIT: '3' }, 0)).toBe(3);
    expect(deviceLimitForProduct('lingua_team', { POLAR_TEAM_DEVICE_LIMIT: '3' }, -2)).toBe(3);
    expect(deviceLimitForProduct('lingua_team', { POLAR_TEAM_DEVICE_LIMIT: '0' })).toBe(3);
    expect(deviceLimitForProduct('lingua_team', { POLAR_TEAM_DEVICE_LIMIT: '9999' })).toBe(3);
    expect(deviceLimitForProduct('lingua_team', {})).toBe(3);
  });
});
