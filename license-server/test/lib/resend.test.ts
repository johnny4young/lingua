import { describe, expect, it, vi } from 'vitest';
import { sendLicenseEmail } from '../../src/lib/resend';

function createMockFetch() {
  const captured: Array<{
    url: string;
    body: { from: string; to: string[]; subject: string; html: string; text: string };
  }> = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    captured.push({
      url: String(input),
      body: JSON.parse(String(init?.body ?? '{}')) as {
        from: string;
        to: string[];
        subject: string;
        html: string;
        text: string;
      },
    });
    return new Response(JSON.stringify({ id: 'em_paid_1' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, captured };
}

describe('sendLicenseEmail', () => {
  it('renders a dark table-based HTML email and structured plain text for Pro Lifetime', async () => {
    const { fetchImpl, captured } = createMockFetch();
    const supportWindowEndsAt = Math.floor(Date.parse('2027-12-17T00:00:00.000Z') / 1000);
    const token = 'eyJ0aWVyIjoicHJvX2xpZmV0aW1lIn0.signaturePayload123';

    const result = await sendLicenseEmail({
      to: 'buyer@example.com',
      fromEmail: 'noreply@linguacode.dev',
      fromName: 'Lingua',
      apiKey: 're_test_key',
      licenseToken: token,
      tier: 'pro_lifetime',
      productId: 'lingua_lifetime',
      supportWindowEndsAt,
      expiresAt: null,
      deviceLimit: 3,
      fetchImpl,
    });

    expect(result).toEqual({ ok: true, id: 'em_paid_1' });
    expect(captured).toHaveLength(1);
    const email = captured[0]!.body;
    expect(email.from).toBe('Lingua <noreply@linguacode.dev>');
    expect(email.to).toEqual(['buyer@example.com']);
    expect(email.subject).toBe('Your Lingua Pro license');

    // Dark Lingua brand palette, table-based 560px layout, and full-border card (no left accent bars)
    expect(email.html).toContain('max-width:560px');
    expect(email.html).toContain('#0c1017');
    expect(email.html).toContain('#161b22');
    expect(email.html).toContain('#0ea5b7');
    expect(email.html).toContain('border:1px solid #263042');
    expect(email.html).not.toMatch(/border-left|border-inline-start/i);

    // Core content: brand header, greeting, CTA deep link, summary rows, token box, footer
    expect(email.html).toContain('Welcome to Lingua Pro');
    expect(email.html).toContain('Hi buyer@example.com,');
    expect(email.html).toContain(
      `href="lingua://license?token=${encodeURIComponent(token)}"`
    );
    expect(email.html).toContain('Activate in Lingua');
    expect(email.html).toContain('Settings → Account → License → Paste a license token');
    expect(email.html).toContain(
      'Through December 17, 2027 (features stay unlocked forever; security updates remain free during the 5-year support period)'
    );
    expect(email.html).toContain('Up to 3 desktops + 3 browsers');
    expect(email.html).toContain(token);
    expect(email.html).toContain('Settings → Account → License → Recover your license');
    expect(email.html).toContain('mailto:hello@linguacode.dev');

    // Plain-text counterpart carries the same essential details
    expect(email.text).toContain('Welcome to Lingua Pro');
    expect(email.text).toContain(`Activate in Lingua: lingua://license?token=${encodeURIComponent(token)}`);
    expect(email.text).toContain(token);
    expect(email.text).toContain('Plan: Lingua Pro');
    expect(email.text).toContain(
      'Updates & Support: Through December 17, 2027 (features stay unlocked forever; security updates remain free during the 5-year support period)'
    );
    expect(email.text).toContain('Devices: Up to 3 desktops + 3 browsers');
    expect(email.text).toContain('hello@linguacode.dev');
  });

  it('renders Monthly and Team plans with subscription summary and scaled Team device limit', async () => {
    const { fetchImpl, captured } = createMockFetch();
    const renewsAt = Math.floor(Date.parse('2027-01-15T00:00:00.000Z') / 1000);

    await sendLicenseEmail({
      to: 'monthly@example.com',
      fromEmail: 'noreply@linguacode.dev',
      fromName: 'Lingua',
      apiKey: 're_test_key',
      licenseToken: 'monthly.token',
      tier: 'pro',
      productId: 'lingua_monthly',
      supportWindowEndsAt: renewsAt + 14 * 86_400,
      expiresAt: renewsAt,
      deviceLimit: 3,
      fetchImpl,
    });

    await sendLicenseEmail({
      to: 'lead@example.com',
      fromEmail: 'noreply@linguacode.dev',
      fromName: 'Lingua',
      apiKey: 're_test_key',
      licenseToken: 'team.token',
      tier: 'team',
      productId: 'lingua_team',
      supportWindowEndsAt: renewsAt + 14 * 86_400,
      expiresAt: renewsAt,
      deviceLimit: 12,
      fetchImpl,
    });

    expect(captured).toHaveLength(2);
    const monthly = captured[0]!.body;
    expect(monthly.subject).toBe('Your Lingua Monthly license');
    expect(monthly.html).toContain('Welcome to Lingua Monthly');
    expect(monthly.html).toContain('Included while active (current period through January 15, 2027)');
    expect(monthly.html).toContain('Up to 3 desktops + 3 browsers');

    const team = captured[1]!.body;
    expect(team.subject).toBe('Your Lingua Team license');
    expect(team.html).toContain('Welcome to Lingua Team');
    expect(team.html).toContain('Included while active (current period through January 15, 2027)');
    expect(team.html).toContain('Up to 12 desktops + 12 browsers');
  });

  it('keeps backwards compatibility when optional fields are omitted', async () => {
    const { fetchImpl, captured } = createMockFetch();

    const result = await sendLicenseEmail({
      to: 'legacy@example.com',
      fromEmail: 'noreply@linguacode.dev',
      fromName: 'Lingua',
      apiKey: 're_test_key',
      licenseToken: 'legacy.token',
      tier: 'pro_lifetime',
      productId: 'lingua_lifetime',
      supportWindowEndsAt: null,
      fetchImpl,
    });

    expect(result.ok).toBe(true);
    const email = captured[0]!.body;
    expect(email.html).toContain(
      'Features stay unlocked forever; security updates remain free during the 5-year support period (optional renewal for future feature updates)'
    );
    expect(email.html).toContain('Up to 3 desktops + 3 browsers');
  });

  it('escapes HTML-significant characters across every dynamic field', async () => {
    const { fetchImpl, captured } = createMockFetch();

    await sendLicenseEmail({
      to: 'user+<script>@example.com',
      fromEmail: 'noreply@linguacode.dev',
      fromName: 'Lingua',
      apiKey: 're_test_key',
      licenseToken: 'tok"><img src=x onerror=alert(1)>',
      tier: 'pro_lifetime',
      productId: 'lingua_lifetime',
      supportWindowEndsAt: null,
      deepLink: 'lingua://license?token=a&x="><script>',
      fetchImpl,
    });

    const html = captured[0]!.body.html;
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('user+&lt;script&gt;@example.com');
    expect(html).toContain('tok&quot;&gt;&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('lingua://license?token=a&amp;x=&quot;&gt;&lt;script&gt;');
  });

  it('returns no-api-key without invoking fetch when RESEND_API_KEY is missing', async () => {
    const { fetchImpl, captured } = createMockFetch();

    const result = await sendLicenseEmail({
      to: 'buyer@example.com',
      fromEmail: 'noreply@linguacode.dev',
      fromName: 'Lingua',
      apiKey: undefined,
      licenseToken: 'a.b',
      tier: 'pro_lifetime',
      productId: 'lingua_lifetime',
      supportWindowEndsAt: null,
      fetchImpl,
    });

    expect(result).toEqual({ ok: false, reason: 'no-api-key' });
    expect(captured).toHaveLength(0);
  });
});
