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

  it('verifies independent static golden vectors for both Polar UTF-8 and Standard Webhooks schemes', async () => {
    const now = 1_765_000_000_000;
    const secret = `whsec_${btoa('polar-golden-vector-key-material-32')}`;
    const wrongSecret = `whsec_${btoa('polar-golden-vector-wrong-secret-32')}`;
    const webhookId = 'msg_golden_vector_1';
    const timestamp = '1765000000';
    const rawBody = JSON.stringify({ type: 'order.paid', data: { id: 'ord_golden_1' } });
    // Precomputed independently with node:crypto HMAC-SHA256.
    const polarUtf8Sig = 'v1,xxnSlxOg6ui0HzPqE5kpvHPnlNloXbZdlNfYsAg3Vrk=';
    const standardSig = 'v1,ivK8jV4iszmtrh9yEA1SOLqeGTJTPYQcHz6BP3O2WG8=';

    for (const sig of [polarUtf8Sig, standardSig]) {
      const headers = new Headers({
        'webhook-id': webhookId,
        'webhook-timestamp': timestamp,
        'webhook-signature': sig,
      });
      expect(await verifyPolarWebhook(headers, rawBody, secret, now)).toEqual({
        ok: true,
        webhookId,
      });

      const rejected = await verifyPolarWebhook(headers, rawBody, wrongSecret, now);
      expect(rejected).toEqual({
        ok: false,
        reason: 'invalid-signature',
        message: 'No v1 signature in the header matched the expected HMAC.',
      });
    }
  });

  it('falls back to the UTF-8 key for whsec_ secrets with non-base64 remainders', async () => {
    const now = 1_765_000_000_000;
    const ts = Math.floor(now / 1000);
    const nonBase64Secrets = ['whsec_legacy!secret', 'whsec_abcde', 'whsec_===='];

    for (const secret of nonBase64Secrets) {
      const signed = await buildSignedPolarWebhook(
        secret,
        { type: 'order.paid', data: { id: 'ord_legacy' } },
        { webhookId: 'msg_legacy', timestamp: ts, keyScheme: 'polar-utf8' }
      );
      expect(await verifyPolarWebhook(signed.headers, signed.body, secret, now)).toEqual({
        ok: true,
        webhookId: 'msg_legacy',
      });

      const wrongSig = await buildSignedPolarWebhook(
        secret,
        { type: 'order.paid', data: { id: 'ord_legacy' } },
        {
          webhookId: 'msg_legacy',
          timestamp: ts,
          keyScheme: 'polar-utf8',
          signatureOverride: 'v1,wrong==',
        }
      );
      expect(await verifyPolarWebhook(wrongSig.headers, wrongSig.body, secret, now)).toEqual({
        ok: false,
        reason: 'invalid-signature',
        message: 'No v1 signature in the header matched the expected HMAC.',
        skippedInvalidBase64: true,
      });
    }
  });

  it('rejects mixed standard and base64url alphabets as invalid base64 for whsec_ secrets', async () => {
    const now = 1_765_000_000_000;
    const ts = Math.floor(now / 1000);
    const mixedSecrets = [`whsec_${'ab+c-d/e'}`, `whsec_${'ab_c+d/e'}`, `whsec_${'ab-c/d+e'}`];

    for (const secret of mixedSecrets) {
      const validUtf8 = await buildSignedPolarWebhook(
        secret,
        { type: 'order.paid', data: { id: 'ord_mixed' } },
        { webhookId: 'msg_mixed', timestamp: ts, keyScheme: 'polar-utf8' }
      );
      expect(await verifyPolarWebhook(validUtf8.headers, validUtf8.body, secret, now)).toEqual({
        ok: true,
        webhookId: 'msg_mixed',
      });

      const forgedMixedDecoded = await buildSignedPolarWebhook(
        secret,
        { type: 'order.paid', data: { id: 'ord_mixed' } },
        { webhookId: 'msg_mixed', timestamp: ts, keyScheme: 'standard' }
      );
      expect(
        await verifyPolarWebhook(forgedMixedDecoded.headers, forgedMixedDecoded.body, secret, now)
      ).toEqual({
        ok: false,
        reason: 'invalid-signature',
        message: 'No v1 signature in the header matched the expected HMAC.',
        skippedInvalidBase64: true,
      });

      const badSig = await buildSignedPolarWebhook(
        secret,
        { type: 'order.paid', data: { id: 'ord_mixed' } },
        {
          webhookId: 'msg_mixed',
          timestamp: ts,
          keyScheme: 'polar-utf8',
          signatureOverride: 'v1,wrong==',
        }
      );
      expect(await verifyPolarWebhook(badSig.headers, badSig.body, secret, now)).toEqual({
        ok: false,
        reason: 'invalid-signature',
        message: 'No v1 signature in the header matched the expected HMAC.',
        skippedInvalidBase64: true,
      });
    }
  });

  it('rejects unset, blank, and empty-remainder whsec_ secrets before header or timestamp checks', async () => {
    const now = 1_765_000_000_000;
    const ts = Math.floor(now / 1000);
    const validRequest = await buildSignedPolarWebhook(
      PLAIN_SECRET,
      { type: 'order.paid', data: { id: 'ord_cfg' } },
      { timestamp: ts }
    );
    const staleRequest = await buildSignedPolarWebhook(
      PLAIN_SECRET,
      { type: 'order.paid', data: { id: 'ord_cfg' } },
      { timestamp: ts - 600 }
    );

    for (const missingSecret of [undefined, '', '   '] as const) {
      for (const headers of [validRequest.headers, new Headers(), staleRequest.headers]) {
        expect(await verifyPolarWebhook(headers, validRequest.body, missingSecret, now)).toEqual({
          ok: false,
          reason: 'invalid-secret',
          message: 'POLAR_WEBHOOK_SECRET is not set.',
        });
      }
    }

    for (const emptyRemainder of ['whsec_', 'whsec_   ', ' whsec_ ']) {
      for (const headers of [validRequest.headers, new Headers(), staleRequest.headers]) {
        expect(await verifyPolarWebhook(headers, validRequest.body, emptyRemainder, now)).toEqual({
          ok: false,
          reason: 'invalid-secret',
          message: 'POLAR_WEBHOOK_SECRET is empty after whsec_ prefix.',
        });
      }
    }
  });

  it('trims surrounding whitespace on valid whsec_ secrets for both schemes', async () => {
    const now = 1_765_000_000_000;
    const ts = Math.floor(now / 1000);

    for (const keyScheme of ['standard', 'polar-utf8'] as const) {
      const signed = await buildSignedPolarWebhook(
        WHSEC_SECRET,
        { type: 'order.paid', data: { id: 'ord_ws' } },
        { webhookId: 'msg_ws', timestamp: ts, keyScheme }
      );
      for (const paddedSecret of [`${WHSEC_SECRET}\n`, ` ${WHSEC_SECRET} `]) {
        expect(await verifyPolarWebhook(signed.headers, signed.body, paddedSecret, now)).toEqual({
          ok: true,
          webhookId: 'msg_ws',
        });
      }
    }
  });

  it('accepts unpadded base64url whsec_ secrets under both schemes', async () => {
    const now = 1_765_000_000_000;
    const ts = Math.floor(now / 1000);
    const base64UrlPayload = btoa('\xfb\xff\xfe\xfb\xff\xfe\xfb')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    expect(base64UrlPayload).toContain('-');
    expect(base64UrlPayload).toContain('_');
    expect(base64UrlPayload).not.toContain('=');
    const base64UrlSecret = `whsec_${base64UrlPayload}`;

    for (const keyScheme of ['standard', 'polar-utf8'] as const) {
      const signed = await buildSignedPolarWebhook(
        base64UrlSecret,
        { type: 'order.paid', data: { id: 'ord_b64url' } },
        { webhookId: 'msg_b64url', timestamp: ts, keyScheme }
      );
      expect(await verifyPolarWebhook(signed.headers, signed.body, base64UrlSecret, now)).toEqual({
        ok: true,
        webhookId: 'msg_b64url',
      });
    }
  });

  it('accepts multi-signature headers when a v1 entry matches Polar UTF-8 scheme', async () => {
    const now = 1_765_000_000_000;
    const ts = Math.floor(now / 1000);
    const signed = await buildSignedPolarWebhook(
      WHSEC_SECRET,
      { type: 'order.paid', data: { id: 'ord_multi_utf8' } },
      { webhookId: 'msg_multi_utf8', timestamp: ts, keyScheme: 'polar-utf8' }
    );
    const valid = signed.headers.get('webhook-signature')!;
    signed.headers.set('webhook-signature', `v1,badSig== ${valid}`);
    expect(await verifyPolarWebhook(signed.headers, signed.body, WHSEC_SECRET, now)).toEqual({
      ok: true,
      webhookId: 'msg_multi_utf8',
    });
  });

  it('enforces replay window, bad timestamp, and missing headers for both schemes', async () => {
    const now = 1_765_000_000_000;
    const ts = Math.floor(now / 1000);

    for (const keyScheme of ['standard', 'polar-utf8'] as const) {
      const signed = await buildSignedPolarWebhook(
        WHSEC_SECRET,
        { type: 'order.paid', data: { id: 'ord_guards' } },
        { timestamp: ts, keyScheme }
      );

      expect(
        await verifyPolarWebhook(new Headers(), signed.body, WHSEC_SECRET, now)
      ).toMatchObject({ ok: false, reason: 'missing-headers' });

      const badTsHeaders = new Headers(signed.headers);
      badTsHeaders.set('webhook-timestamp', 'not-a-timestamp');
      expect(
        await verifyPolarWebhook(badTsHeaders, signed.body, WHSEC_SECRET, now)
      ).toMatchObject({ ok: false, reason: 'bad-timestamp' });

      const stale = await buildSignedPolarWebhook(
        WHSEC_SECRET,
        { type: 'order.paid', data: { id: 'ord_guards' } },
        { timestamp: ts - 600, keyScheme }
      );
      expect(
        await verifyPolarWebhook(stale.headers, stale.body, WHSEC_SECRET, now)
      ).toMatchObject({ ok: false, reason: 'replay-window' });
    }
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
