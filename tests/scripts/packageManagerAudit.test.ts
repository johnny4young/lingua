import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  ADVISORY_ENDPOINT,
  auditPinnedPnpm,
  offendingPnpmAdvisories,
  pinnedPnpmVersion,
} from '../../scripts/lib/packageManagerAudit.mjs';

const REPO_ROOT = path.resolve(__dirname, '../..');

const advisory = (severity: string, title = severity) => ({
  severity,
  title,
  url: `https://example.test/${title}`,
});

const answer = (payload: unknown, status = 200) =>
  vi.fn<typeof fetch>(async () => new Response(JSON.stringify(payload), { status }));

const audit = (fetchImpl: typeof fetch, level?: string) =>
  auditPinnedPnpm({ repoRoot: REPO_ROOT, level, timeout: 1_000, fetchImpl });

describe('pinnedPnpmVersion', () => {
  it('reads an exact pin, with or without a Corepack hash', () => {
    expect(pinnedPnpmVersion('pnpm@11.29.1', 'package.json')).toBe('11.29.1');
    expect(pinnedPnpmVersion('pnpm@11.29.1+sha512.abc123', 'package.json')).toBe('11.29.1');
  });

  it.each([undefined, 'pnpm@11', 'pnpm@^11.29.1', 'pnpm@latest', 'npm@11.0.0'])('refuses %s', value => {
    expect(() => pinnedPnpmVersion(value, 'license-server/package.json')).toThrow(/license-server\/package\.json must pin/u);
  });
});

describe('offendingPnpmAdvisories', () => {
  it('keeps advisories at or above the level, worst first', () => {
    const payload = { pnpm: [advisory('moderate'), advisory('high'), advisory('critical')] };
    expect(offendingPnpmAdvisories(payload).map(({ severity }) => severity)).toEqual(['critical', 'high']);
    expect(offendingPnpmAdvisories(payload, 'critical').map(({ severity }) => severity)).toEqual(['critical']);
  });

  it('reads an empty object as no advisories', () => {
    expect(offendingPnpmAdvisories({})).toEqual([]);
  });

  it.each([null, [], 'nope', { error: 'rate limited' }, { pnpm: {} }, { pnpm: [null] }, { pnpm: [{ severity: 'HIGH' }] }])(
    'refuses a payload it cannot read: %j',
    payload => {
      expect(() => offendingPnpmAdvisories(payload)).toThrow(/advisory endpoint/u);
    }
  );
});

describe('auditPinnedPnpm', () => {
  it('asks once about the version every pnpm project pins', async () => {
    const fetchImpl = answer({});
    const result = await audit(fetchImpl);
    expect(result).toEqual({ versions: [expect.stringMatching(/^\d+\.\d+\.\d+$/u)], failures: [] });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(ADVISORY_ENDPOINT);
    expect(JSON.parse(String(init?.body))).toEqual({ pnpm: result.versions });
  });

  it('names the projects that pin a version with a high advisory', async () => {
    const { failures } = await audit(answer({ pnpm: [advisory('high', 'escape'), advisory('low', 'minor')] }));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('package.json, license-server/package.json, update-server/package.json');
    expect(failures[0]).toContain('https://example.test/escape');
  });

  it('fails closed when the endpoint answers an error', async () => {
    await expect(audit(answer({}, 503))).rejects.toThrow(/answered 503/u);
  });
});
