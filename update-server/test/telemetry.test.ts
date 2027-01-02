/**
 * implementation — `/telemetry` ingest endpoint tests.
 *
 * Covers:
 *   - Method negotiation: POST, OPTIONS preflight, 405 for everything else.
 *   - Payload size cap (8 KB) on both the Content-Length and body paths.
 *   - JSON parse + structural validation (missing/unknown event, bad
 *     property bag).
 *   - Allowlist enforcement: unknown property keys silently dropped
 *     so a sneaky `sourceCode` field never reaches the log line.
 *   - implementation note — `DENY_SUBSTRINGS` substring deny pass mirrored from
 *     the renderer telemetry responsibility modules.
 *   - implementation note — per-IP rate limit (5 req/s ceiling, CF Cache API).
 *   - implementation note — parity test: `TELEMETRY_EVENT_NAMES` and
 *     `EVENT_PROPERTY_ALLOWLIST` here must equal the renderer copies
 *     behind `src/shared/telemetry.ts`. Drift between the two is exactly
 *     the failure mode this test guards.
 */

import { SQL_DB_TEST_STEPS } from '../../src/shared/sqlDb';
import {
  SQL_CONNECTION_TEST_STEPS_SET as RENDERER_SQL_CONNECTION_TEST_STEPS_SET,
  SQL_ENGINES_SET as RENDERER_SQL_ENGINES_SET,
} from '../../src/shared/telemetry/valueCatalog';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import worker, { type Env } from '../src/index';
import {
  DENY_SUBSTRINGS,
  EVENT_PROPERTY_ALLOWLIST,
  ONBOARDING_DISMISS_MODES as WORKER_ONBOARDING_DISMISS_MODES,
  ONBOARDING_LANGUAGE_IDS as WORKER_ONBOARDING_LANGUAGE_IDS,
  ONBOARDING_TOAST_STAGES as WORKER_ONBOARDING_TOAST_STAGES,
  OUTPUT_ORIGIN_SURFACES as WORKER_OUTPUT_ORIGIN_SURFACES,
  GIT_LAYER_REPO_STATES as WORKER_GIT_LAYER_REPO_STATES,
  REVEAL_IN_SC_TARGETS as WORKER_REVEAL_IN_SC_TARGETS,
  EXTERNAL_RELOAD_MODES as WORKER_EXTERNAL_RELOAD_MODES,
  HTTP_METHODS_SET as WORKER_HTTP_METHODS_SET,
  HTTP_STATUS_BUCKETS_SET as WORKER_HTTP_STATUS_BUCKETS_SET,
  SQL_QUERY_STATUSES_SET as WORKER_SQL_QUERY_STATUSES_SET,
  SQL_DURATION_BUCKETS_SET as WORKER_SQL_DURATION_BUCKETS_SET,
  SQL_STORAGE_MODES_SET as WORKER_SQL_STORAGE_MODES_SET,
  SQL_ENGINES_SET as WORKER_SQL_ENGINES_SET,
  SQL_CONNECTION_TEST_STEPS_SET as WORKER_SQL_CONNECTION_TEST_STEPS_SET,
  PIPELINE_RUN_STATUSES_SET as WORKER_PIPELINE_RUN_STATUSES_SET,
  PIPELINE_TEMPLATE_IDS_SET as WORKER_PIPELINE_TEMPLATE_IDS_SET,
  IMPORTER_IDS_SET as WORKER_IMPORTER_IDS_SET,
  IMPORT_STATUSES_SET as WORKER_IMPORT_STATUSES_SET,
  NOTEBOOK_WARNING_KINDS_SET as WORKER_NOTEBOOK_WARNING_KINDS_SET,
  RECIPE_RUN_STATUSES_SET as WORKER_RECIPE_RUN_STATUSES_SET,
  NOTEBOOK_CELL_STATUSES_SET as WORKER_NOTEBOOK_CELL_STATUSES_SET,
  DEPENDENCY_COUNT_BUCKETS as WORKER_DEPENDENCY_COUNT_BUCKETS,
  TEMPLATE_PROJECT_IDS as WORKER_TEMPLATE_PROJECT_IDS,
  PRIVACY_DASHBOARD_SURFACES as WORKER_PRIVACY_DASHBOARD_SURFACES,
  FS_BLOCKED_FAMILIES as WORKER_FS_BLOCKED_FAMILIES,
  LANGUAGE_SCORECARD_PLATFORMS as WORKER_LANGUAGE_SCORECARD_PLATFORMS,
  TELEMETRY_EVENT_NAMES,
  checkRateLimit,
  ipBucket,
  keyLooksSensitive,
  validateTelemetryPayload,
} from '../src/telemetry';
import {
  ONBOARDING_DISMISS_MODES as RENDERER_ONBOARDING_DISMISS_MODES,
  ONBOARDING_TOAST_STAGES as RENDERER_ONBOARDING_TOAST_STAGES,
  OUTPUT_ORIGIN_SURFACES as RENDERER_OUTPUT_ORIGIN_SURFACES,
  GIT_LAYER_REPO_STATES as RENDERER_GIT_LAYER_REPO_STATES,
  REVEAL_IN_SC_TARGETS as RENDERER_REVEAL_IN_SC_TARGETS,
  EXTERNAL_RELOAD_MODES as RENDERER_EXTERNAL_RELOAD_MODES,
  HTTP_METHODS_SET as RENDERER_HTTP_METHODS_SET,
  HTTP_STATUS_BUCKETS_SET as RENDERER_HTTP_STATUS_BUCKETS_SET,
  SQL_QUERY_STATUSES_SET as RENDERER_SQL_QUERY_STATUSES_SET,
  SQL_DURATION_BUCKETS_SET as RENDERER_SQL_DURATION_BUCKETS_SET,
  SQL_STORAGE_MODES_SET as RENDERER_SQL_STORAGE_MODES_SET,
  PIPELINE_RUN_STATUSES_SET as RENDERER_PIPELINE_RUN_STATUSES_SET,
  PIPELINE_TEMPLATE_IDS_SET as RENDERER_PIPELINE_TEMPLATE_IDS_SET,
  IMPORTER_IDS_SET as RENDERER_IMPORTER_IDS_SET,
  IMPORT_STATUSES_SET as RENDERER_IMPORT_STATUSES_SET,
  NOTEBOOK_WARNING_KINDS_SET as RENDERER_NOTEBOOK_WARNING_KINDS_SET,
  RECIPE_RUN_STATUSES_SET as RENDERER_RECIPE_RUN_STATUSES_SET,
  NOTEBOOK_CELL_STATUSES_SET as RENDERER_NOTEBOOK_CELL_STATUSES_SET,
  DEPENDENCY_COUNT_BUCKETS_SET as RENDERER_DEPENDENCY_COUNT_BUCKETS_SET,
  TEMPLATE_PROJECT_IDS as RENDERER_TEMPLATE_PROJECT_IDS,
  PRIVACY_DASHBOARD_SURFACES as RENDERER_PRIVACY_DASHBOARD_SURFACES,
  FS_BLOCKED_FAMILIES as RENDERER_FS_BLOCKED_FAMILIES,
  LANGUAGE_SCORECARD_PLATFORMS as RENDERER_LANGUAGE_SCORECARD_PLATFORMS,
  TELEMETRY_EVENTS as RENDERER_TELEMETRY_EVENTS,
} from '../../src/shared/telemetry';
import {
  IMPORT_FLOW_IDS as RENDERER_IMPORTER_IDS,
  NOTEBOOK_WARNING_KINDS as RENDERER_NOTEBOOK_WARNING_KINDS,
} from '../../src/shared/importers/types';
// implementation (SQL OPFS) implementation note — cross-import the canonical
// SQL_STORAGE_MODES tuple so the 3-way parity check below catches drift
// between the canonical list and either telemetry Set copy.
import { SQL_STORAGE_MODES as CANONICAL_SQL_STORAGE_MODES } from '../../src/shared/sqlWorkspace';
// implementation note — canonical pipeline template ids for the 3-way
// parity check (worker <-> renderer telemetry copy <-> catalog source).
import { PIPELINE_TEMPLATE_IDS as CANONICAL_PIPELINE_TEMPLATE_IDS } from '../../src/shared/utilityPipelineTemplates';
// implementation Slice B implementation note — cross-import the canonical `RECIPE_RUN_STATUSES`
// const tuple from the renderer source-of-truth (`lessonRunner.ts`).
// The two `_SET` duplicates in `src/shared/telemetry/valueCatalog.ts` +
// `update-server/src/telemetry.ts` are derived from this tuple; the
// 3-way parity check catches drift between the canonical tuple and
// either Set (mirrors the internal importer parity precedent).
import { RECIPE_RUN_STATUSES as RENDERER_RECIPE_RUN_STATUSES } from '../../src/shared/lessonRunner';
// implementation Slice A implementation note — cross-import the canonical
// `NOTEBOOK_CELL_STATUSES` const tuple from the renderer
// source-of-truth (`notebookSession.ts`). The two `_SET` duplicates
// in `src/shared/telemetry/valueCatalog.ts` + `update-server/src/telemetry.ts`
// are derived from this tuple; the 3-way parity check catches drift
// between the canonical tuple and either Set.
import { NOTEBOOK_CELL_STATUSES as RENDERER_NOTEBOOK_CELL_STATUSES } from '../../src/renderer/runtime/notebookSession';
// implementation reviewer pass — cross-import the renderer's
// canonical DENY_SUBSTRINGS so the parity test cannot silently
// drift when the renderer extends the deny pass (as it did in this
// slice for apiKey / secret / credential / authorization /
// privateKey / accessKey / licenseKey patterns). The worker DENY
// list MUST be a byte-for-byte superset of the renderer list — the
// worker's job is defense in depth against renderer regressions, so
// it can't redact LESS than the renderer does.
import { DENY_SUBSTRINGS as RENDERER_DENY_SUBSTRINGS } from '../../src/shared/redaction';
import { LANGUAGE_PACKS } from '../../src/shared/languagePacks';
// implementation detail — cross-import the canonical filesystem-denylist family
// tuple from the main-process source of truth so the 3-way parity check below
// catches drift between it and either telemetry mirror.
import { BLOCKED_PATH_FAMILIES } from '../../src/main/ipc/permissions';

type FetchMock = Mock<typeof fetch>;

function createMockCacheStorage(): { mockCache: Cache; store: Map<string, Response> } {
  const store = new Map<string, Response>();
  const mockCache: Cache = {
    match: vi.fn(async (request: RequestInfo | URL) => {
      const key = typeof request === 'string' ? request : (request as Request).url;
      const cached = store.get(key);
      return cached ? cached.clone() : undefined;
    }),
    put: vi.fn(async (request: RequestInfo | URL, response: Response) => {
      const key = typeof request === 'string' ? request : (request as Request).url;
      store.set(key, response.clone());
    }),
    add: vi.fn(),
    addAll: vi.fn(),
    delete: vi.fn(),
    keys: vi.fn(),
    matchAll: vi.fn(),
  } as unknown as Cache;
  return { mockCache, store };
}

function createEnv(overrides: Partial<Env> = {}): Env {
  return { GITHUB_TOKEN: 'gh_test_token', TELEMETRY_ENABLED: '1', ...overrides };
}

function postTelemetry(body: unknown, init: RequestInit = {}, ip = '203.0.113.1') {
  return worker.fetch(
    new Request('https://updates.linguacode.dev/telemetry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': ip },
      body: typeof body === 'string' ? body : JSON.stringify(body),
      ...init,
    }),
    createEnv()
  );
}

describe('/telemetry route gate (disabled by default in production)', () => {
  it('returns 404 for POST and OPTIONS when TELEMETRY_ENABLED is unset', async () => {
    const prodEnv: Env = { GITHUB_TOKEN: 'gh_test_token' };
    const postRes = await worker.fetch(
      new Request('https://updates.linguacode.dev/telemetry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.9' },
        body: JSON.stringify({ event: 'app.launched', properties: { platform: 'web' } }),
      }),
      prodEnv
    );
    expect(postRes.status).toBe(404);

    const optionsRes = await worker.fetch(
      new Request('https://updates.linguacode.dev/telemetry', {
        method: 'OPTIONS',
      }),
      prodEnv
    );
    expect(optionsRes.status).toBe(404);
  });
});

beforeEach(() => {
  vi.unstubAllGlobals();
  const { mockCache } = createMockCacheStorage();
  vi.stubGlobal('caches', { default: mockCache });
  // Telemetry handler never reaches out to GitHub; pin fetch to a
  // throwing stub so an accidental call surfaces as a hard failure.
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('telemetry handler must not call fetch');
    }) as FetchMock
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('POST /telemetry — method negotiation', () => {
  it('returns 204 on OPTIONS preflight with CORS headers', async () => {
    const response = await worker.fetch(
      new Request('https://updates.linguacode.dev/telemetry', { method: 'OPTIONS' }),
      createEnv()
    );

    expect(response.status).toBe(204);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(response.headers.get('Access-Control-Allow-Methods')).toBe('POST, OPTIONS');
    expect(response.headers.get('Access-Control-Allow-Headers')).toBe('Content-Type');
  });

  it('returns 405 with Allow: POST, OPTIONS for GET', async () => {
    const response = await worker.fetch(
      new Request('https://updates.linguacode.dev/telemetry'),
      createEnv()
    );

    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('POST, OPTIONS');
  });
});

describe('POST /telemetry — payload validation', () => {
  it('returns 400 when the body is not valid JSON', async () => {
    const response = await postTelemetry('not-json');
    expect(response.status).toBe(400);
  });

  it('returns 400 when the body is missing the `event` field', async () => {
    const response = await postTelemetry({ properties: { language: 'js' } });
    expect(response.status).toBe(400);
  });

  it('returns 400 when `event` is not in the allowlist', async () => {
    const response = await postTelemetry({ event: 'app.spied_on' });
    expect(response.status).toBe(400);
  });

  it('returns 400 when `properties` is a non-object', async () => {
    const response = await postTelemetry({
      event: 'app.launched',
      properties: 'not-an-object',
    });
    expect(response.status).toBe(400);
  });

  it('accepts an allowed event with no properties (returns 204)', async () => {
    const response = await postTelemetry({ event: 'app.launched' });
    expect(response.status).toBe(204);
  });

  it('accepts an allowed event with valid properties (returns 204)', async () => {
    const response = await postTelemetry({
      event: 'runner.executed',
      properties: { language: 'js', status: 'ok', durationBucketMs: 250 },
    });
    expect(response.status).toBe(204);
  });

  it('accepts only closed boot phase duration buckets', async () => {
    const accepted = await postTelemetry({
      event: 'app.boot_phase',
      properties: {
        phase: 'first-paint',
        durationBucket: '50-249ms',
        durationMs: 83.42,
        filePath: '/Users/private',
      },
    });
    expect(accepted.status).toBe(204);
  });
});

describe('POST /telemetry — silent property drop (no signal leakage)', () => {
  it('drops unknown property keys without surfacing a 400', async () => {
    // The privacy contract: never signal "we saw your sneaky key" by
    // reflecting a rejection. Drop + 204 is what the renderer
    // redactor already does locally.
    const response = await postTelemetry({
      event: 'runner.executed',
      properties: { language: 'js', status: 'ok', sourceCode: 'leak me' },
    });
    expect(response.status).toBe(204);
  });

  it('drops non-primitive property values silently', async () => {
    const response = await postTelemetry({
      event: 'runner.executed',
      properties: { language: 'js', status: { nested: 'object' } },
    });
    expect(response.status).toBe(204);
  });

  it('drops suspicious free-form values even when the property key is allow-listed', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const response = await postTelemetry({
      event: 'runner.executed',
      properties: {
        language: 'console.log(secret)',
        status: 'ok',
        durationBucketMs: 250,
      },
    });

    expect(response.status).toBe(204);
    const eventLine = consoleSpy.mock.calls
      .map(call => String(call[0] ?? ''))
      .find(line => line.includes('"telemetry.event"'));
    expect(eventLine).toBeDefined();
    const parsed = JSON.parse(eventLine!);
    expect(parsed.properties).toEqual({
      status: 'ok',
      durationBucketMs: 250,
    });
    expect(eventLine).not.toContain('console.log(secret)');
  });

  it('drops invalid enum values from allow-listed keys', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const response = await postTelemetry({
      event: 'update.checked',
      properties: { status: 'full stacktrace with path /Users/me/app' },
    });

    expect(response.status).toBe(204);
    const eventLine = consoleSpy.mock.calls
      .map(call => String(call[0] ?? ''))
      .find(line => line.includes('"telemetry.event"'));
    expect(eventLine).toBeDefined();
    const parsed = JSON.parse(eventLine!);
    expect(parsed.properties).toEqual({});
  });
});

describe('POST /telemetry — implementation note: deny-substring guard', () => {
  it('keyLooksSensitive returns true for every DENY_SUBSTRING entry', () => {
    for (const deny of DENY_SUBSTRINGS) {
      // Bare substring as the whole key (e.g., `token`).
      expect(keyLooksSensitive(deny), `bare ${deny}`).toBe(true);
      // Substring embedded inside a longer key (e.g., `myToken`).
      expect(keyLooksSensitive(`my${deny}`), `prefixed ${deny}`).toBe(true);
      expect(keyLooksSensitive(`${deny}Field`), `suffixed ${deny}`).toBe(true);
    }
  });

  it('keyLooksSensitive is case-insensitive', () => {
    // A property key like `SourceCode` (mixed case) must hit the
    // substring check the same as `sourcecode`. Without this guard
    // a future allowlist regression that ever permitted a
    // capitalised sensitive key would slip through.
    expect(keyLooksSensitive('SourceCode')).toBe(true);
    expect(keyLooksSensitive('EMAIL_ADDRESS')).toBe(true);
    expect(keyLooksSensitive('UserPath')).toBe(true);
  });

  it('keyLooksSensitive returns false for benign keys', () => {
    expect(keyLooksSensitive('platform')).toBe(false);
    expect(keyLooksSensitive('language')).toBe(false);
    expect(keyLooksSensitive('status')).toBe(false);
    expect(keyLooksSensitive('durationBucketMs')).toBe(false);
  });

  it('end-to-end: a sneaky deny key in a POST is silently dropped from the log line', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await postTelemetry({
      event: 'runner.executed',
      properties: { language: 'js', status: 'ok', sourceCode: 'leak me' },
    });
    const eventLine = consoleSpy.mock.calls
      .map(call => String(call[0] ?? ''))
      .find(line => line.includes('"telemetry.event"'));
    expect(eventLine).toBeDefined();
    expect(eventLine!.toLowerCase()).not.toContain('sourcecode');
    expect(eventLine!.toLowerCase()).not.toContain('leak me');
  });
});

describe('POST /telemetry — payload size cap (8 KB)', () => {
  it('returns 413 when Content-Length declares an over-size body', async () => {
    const response = await worker.fetch(
      new Request('https://updates.linguacode.dev/telemetry', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'content-length': String(9000),
          'cf-connecting-ip': '203.0.113.1',
        },
        // Send the smallest body — the cap fires on the declared
        // length before the body is read.
        body: '{}',
      }),
      createEnv()
    );
    expect(response.status).toBe(413);
  });

  it('returns 413 when the read body exceeds the cap', async () => {
    // 12 KB JSON payload — well above the 8 KB cap. Build by
    // padding `properties.platform` with a long string so the JSON
    // is still parseable.
    const padding = 'x'.repeat(12 * 1024);
    const response = await postTelemetry({
      event: 'app.launched',
      properties: { platform: padding },
    });
    expect(response.status).toBe(413);
  });

  it('returns 413 when a multi-byte body exceeds the byte cap', async () => {
    const response = await postTelemetry({
      event: 'app.launched',
      properties: { platform: '😀'.repeat(3000) },
    });
    expect(response.status).toBe(413);
  });
});

describe('POST /telemetry — implementation note: per-IP rate limit', () => {
  it('allows up to RATE_LIMIT_PER_SECOND requests in the same second', async () => {
    const ip = '198.51.100.1';
    const now = Math.floor(Date.now() / 1000);
    const results = await Promise.all([
      checkRateLimit({ ip, now, perSecond: 5 }),
      checkRateLimit({ ip, now, perSecond: 5 }),
      checkRateLimit({ ip, now, perSecond: 5 }),
      checkRateLimit({ ip, now, perSecond: 5 }),
      checkRateLimit({ ip, now, perSecond: 5 }),
    ]);
    // Sequential / serialised: every call returns allowed.
    expect(results.every(allowed => allowed)).toBe(true);
  });

  it('blocks the 6th request in the same second', async () => {
    const ip = '198.51.100.2';
    const now = Math.floor(Date.now() / 1000);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await checkRateLimit({ ip, now, perSecond: 5 });
    }
    const sixth = await checkRateLimit({ ip, now, perSecond: 5 });
    expect(sixth).toBe(false);
  });

  it('returns 429 on the endpoint when the IP is over the ceiling', async () => {
    const ip = '198.51.100.3';
    // Keep every request in the same rate-limit bucket. Using the
    // wall clock here makes the assertion flaky when the loop crosses
    // a one-second boundary, which legitimately resets the budget.
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 0, 1));

    // Burn the budget, then assert the 6th POST hits 429 instead of 204.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await postTelemetry({ event: 'app.launched' }, {}, ip);
    }
    const response = await postTelemetry({ event: 'app.launched' }, {}, ip);
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('1');
  });

  it('isolates rate-limit buckets per IP', async () => {
    const now = Math.floor(Date.now() / 1000);
    // IP A burns its budget.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await checkRateLimit({ ip: 'A', now, perSecond: 5 });
    }
    // IP B starts fresh.
    const otherAllowed = await checkRateLimit({ ip: 'B', now, perSecond: 5 });
    expect(otherAllowed).toBe(true);
  });
});

describe('telemetry observability log line', () => {
  it('writes a `telemetry.event` log line with the validated payload', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await postTelemetry({
      event: 'runner.executed',
      properties: { language: 'js', status: 'ok', durationBucketMs: 250 },
    });
    const eventLine = consoleSpy.mock.calls
      .map(call => String(call[0] ?? ''))
      .find(line => line.includes('"telemetry.event"'));
    expect(eventLine, 'telemetry.event log line was never written').toBeDefined();
    const parsed = JSON.parse(eventLine!);
    expect(parsed.event).toBe('telemetry.event');
    expect(parsed.eventName).toBe('runner.executed');
    expect(parsed.properties).toEqual({
      language: 'js',
      status: 'ok',
      durationBucketMs: 250,
    });
    // Privacy guard — never log any deny-substring key, even if a
    // future allowlist regression let one through. (Asserts the
    // log line directly rather than relying on the validator alone.)
    for (const deny of DENY_SUBSTRINGS) {
      expect(eventLine!.toLowerCase()).not.toContain(`"${deny}`);
    }
  });
});

describe('implementation note — allowlist parity vs src/shared/telemetry.ts', () => {
  it('TELEMETRY_EVENT_NAMES matches the renderer authority verbatim', () => {
    // Same order, same length, same entries. Drift here is exactly
    // the failure mode the parity test guards.
    expect([...TELEMETRY_EVENT_NAMES]).toEqual([...RENDERER_TELEMETRY_EVENTS]);
  });

  it('every renderer event has a property allowlist on the worker side', () => {
    for (const event of RENDERER_TELEMETRY_EVENTS) {
      expect(EVENT_PROPERTY_ALLOWLIST, `missing allowlist for ${event}`).toHaveProperty(event);
    }
  });

  it('validates the Run Ledger event payloads without accepting extra data', () => {
    expect(EVENT_PROPERTY_ALLOWLIST['ledger.toggled']).toEqual(['enabled']);
    expect(EVENT_PROPERTY_ALLOWLIST['ledger.cleared']).toEqual([]);

    const toggled = validateTelemetryPayload({
      event: 'ledger.toggled',
      properties: { enabled: true, sourceCode: 'must not reach the worker' },
    });
    expect(toggled).toEqual({
      ok: true,
      event: 'ledger.toggled',
      properties: { enabled: true },
    });

    const cleared = validateTelemetryPayload({
      event: 'ledger.cleared',
      properties: { tabName: 'must not reach the worker' },
    });
    expect(cleared).toEqual({ ok: true, event: 'ledger.cleared', properties: {} });
  });

  it('worker EVENT_PROPERTY_ALLOWLIST has no extra event keys', () => {
    const rendererSet = new Set<string>(RENDERER_TELEMETRY_EVENTS);
    for (const event of Object.keys(EVENT_PROPERTY_ALLOWLIST)) {
      expect(rendererSet.has(event), `${event} on worker but not renderer`).toBe(true);
    }
  });

  it('FS_BLOCKED_FAMILIES stays in 3-way sync (worker / renderer / permissions) — implementation detail', () => {
    const worker = [...WORKER_FS_BLOCKED_FAMILIES].sort();
    const renderer = [...RENDERER_FS_BLOCKED_FAMILIES].sort();
    const canonical = [...BLOCKED_PATH_FAMILIES].sort();
    expect(worker).toEqual(renderer);
    expect(worker).toEqual(canonical);
  });

  it('LANGUAGE_SCORECARD_PLATFORMS stays in sync with the renderer enum ', () => {
    expect([...WORKER_LANGUAGE_SCORECARD_PLATFORMS].sort()).toEqual(
      [...RENDERER_LANGUAGE_SCORECARD_PLATFORMS].sort()
    );
    expect([...WORKER_LANGUAGE_SCORECARD_PLATFORMS].sort()).toEqual([
      'all',
      'desktop',
      'web',
    ]);
  });

  it('CAPSULE_EXPORT_TRIGGERS stays in sync with the renderer enum (implementation note)', async () => {
    // Closed-enum parity for the `capsule.exported.trigger` field.
    // Drift here would silently widen the surface the export
    // telemetry accepts on one side without the other.
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const workerPath = path.resolve(process.cwd(), 'src/telemetry.ts');
    const sharedPath = path.resolve(process.cwd(), '..', 'src/shared/telemetry/valueCatalog.ts');
    const workerSource = await fs.readFile(workerPath, 'utf-8');
    const sharedSource = await fs.readFile(sharedPath, 'utf-8');
    const literalRe = /CAPSULE_EXPORT_TRIGGERS\s*=\s*new\s+Set\(\s*\[([^\]]+)\]\s*\)/u;
    const workerMatch = workerSource.match(literalRe);
    const sharedMatch = sharedSource.match(literalRe);
    expect(workerMatch).not.toBeNull();
    expect(sharedMatch).not.toBeNull();
    const workerValues = [...(workerMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    const sharedValues = [...(sharedMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    expect(workerValues).toEqual(sharedValues);
    expect(workerValues).toEqual([
      'list-export',
      // internal — self-contained HTML export from the browse overlay row.
      'list-export-html',
      'list-export-workspace',
      'palette-export',
      'pipeline-run',
      'result-panel-export',
      'settings-export',
      'settings-export-file',
      // internal — self-contained HTML export from Settings latest-run.
      'settings-export-html',
    ]);
  });

  it('IMAGE_CLIPBOARD_PASTE_STATUSES stays in sync with the renderer enum (implementation detail)', async () => {
    // Closed-enum parity for `runtime.image_clipboard_pasted.status`.
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const workerPath = path.resolve(process.cwd(), 'src/telemetry.ts');
    const sharedPath = path.resolve(process.cwd(), '..', 'src/shared/telemetry/valueCatalog.ts');
    const workerSource = await fs.readFile(workerPath, 'utf-8');
    const sharedSource = await fs.readFile(sharedPath, 'utf-8');
    const literalRe =
      /IMAGE_CLIPBOARD_PASTE_STATUSES\s*=\s*new\s+Set\(\s*\[([^\]]+)\]\s*\)/u;
    const workerMatch = workerSource.match(literalRe);
    const sharedMatch = sharedSource.match(literalRe);
    expect(workerMatch).not.toBeNull();
    expect(sharedMatch).not.toBeNull();
    const workerValues = [...(workerMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    const sharedValues = [...(sharedMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    expect(workerValues).toEqual(sharedValues);
    expect(workerValues).toEqual([
      'pasted',
      'rejected-oversized',
      'rejected-unreadable',
      'resized',
    ]);
  });

  it('SQL_IMPORT_FORMATS_SET + SQL_IMPORT_SOURCES_SET stay in sync with shared (implementation SQL import implementation note)', async () => {
    // Closed-enum parity for the `sql.table_imported.{format,source}`
    // fields. Source-regex (not import) so the worker bundle stays free
    // of a renderer/shared import.
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const workerPath = path.resolve(process.cwd(), 'src/telemetry.ts');
    const sharedPath = path.resolve(process.cwd(), '..', 'src/shared/telemetry/valueCatalog.ts');
    const workerSource = await fs.readFile(workerPath, 'utf-8');
    const sharedSource = await fs.readFile(sharedPath, 'utf-8');
    const extract = (source: string, name: string): string[] => {
      const re = new RegExp(`${name}\\s*=\\s*new\\s+Set\\(\\s*\\[([^\\]]+)\\]\\s*\\)`, 'u');
      const match = source.match(re);
      expect(match, `${name} not found`).not.toBeNull();
      return [...(match![1] ?? '').matchAll(/'([^']+)'/gu)]
        .map((m) => m[1]!)
        .sort();
    };
    expect(extract(workerSource, 'SQL_IMPORT_FORMATS_SET')).toEqual(
      extract(sharedSource, 'SQL_IMPORT_FORMATS_SET')
    );
    expect(extract(workerSource, 'SQL_IMPORT_FORMATS_SET')).toEqual([
      'csv',
      'json',
      'parquet',
    ]);
    expect(extract(workerSource, 'SQL_IMPORT_SOURCES_SET')).toEqual(
      extract(sharedSource, 'SQL_IMPORT_SOURCES_SET')
    );
    expect(extract(workerSource, 'SQL_IMPORT_SOURCES_SET')).toEqual([
      'drop',
      'picker',
    ]);
  });

  it('PROJECT_BUNDLE_* enums stay in sync across worker, shared, and projectBundle ', async () => {
    // 3-way closed-enum parity for the project zip bundle events. The
    // status enums live in worker + shared telemetry; the reject-reason
    // enum additionally mirrors the canonical `BUNDLE_REJECT_REASONS`
    // tuple in `src/shared/projectBundle.ts`. Source-regex (not import)
    // so the worker test never pulls fflate.
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const workerSource = await fs.readFile(
      path.resolve(process.cwd(), 'src/telemetry.ts'),
      'utf-8'
    );
    const sharedSource = await fs.readFile(
      path.resolve(process.cwd(), '..', 'src/shared/telemetry/valueCatalog.ts'),
      'utf-8'
    );
    const bundleSource = await fs.readFile(
      path.resolve(process.cwd(), '..', 'src/shared/projectBundle.ts'),
      'utf-8'
    );
    const extractSet = (source: string, name: string): string[] => {
      const match = source.match(
        new RegExp(`${name}\\s*=\\s*new\\s+Set\\(\\s*\\[([^\\]]+)\\]`, 'u')
      );
      expect(match, `${name} Set literal not found`).not.toBeNull();
      return [...(match![1] ?? '').matchAll(/'([^']+)'/gu)]
        .map((m) => m[1]!)
        .sort();
    };

    for (const name of [
      'PROJECT_BUNDLE_EXPORT_STATUSES',
      'PROJECT_BUNDLE_IMPORT_STATUSES',
      'PROJECT_BUNDLE_REJECT_REASONS',
    ]) {
      expect(extractSet(workerSource, name)).toEqual(extractSet(sharedSource, name));
    }
    expect(extractSet(workerSource, 'PROJECT_BUNDLE_EXPORT_STATUSES')).toEqual([
      'cancelled',
      'empty',
      'exported',
      'failed',
    ]);
    expect(extractSet(workerSource, 'PROJECT_BUNDLE_IMPORT_STATUSES')).toEqual([
      'cancelled',
      'imported',
      'non-empty-dir',
      'rejected',
    ]);
    // The reject-reason enum mirrors the canonical const tuple
    // `BUNDLE_REJECT_REASONS = [ ... ] as const` in projectBundle.ts.
    const bundleTupleMatch = bundleSource.match(
      /BUNDLE_REJECT_REASONS\s*=\s*\[([^\]]+)\]\s*as\s+const/u
    );
    expect(bundleTupleMatch, 'BUNDLE_REJECT_REASONS tuple not found').not.toBeNull();
    const canonical = [...(bundleTupleMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((m) => m[1]!)
      .sort();
    expect(extractSet(workerSource, 'PROJECT_BUNDLE_REJECT_REASONS')).toEqual(
      canonical
    );
  });

  it('CAPSULE_BROWSE_SURFACES stays in sync with the renderer enum (implementation note)', async () => {
    // Closed-enum parity for the `capsule.browse_opened.surface` field.
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const workerPath = path.resolve(process.cwd(), 'src/telemetry.ts');
    const sharedPath = path.resolve(process.cwd(), '..', 'src/shared/telemetry/valueCatalog.ts');
    const workerSource = await fs.readFile(workerPath, 'utf-8');
    const sharedSource = await fs.readFile(sharedPath, 'utf-8');
    const literalRe = /CAPSULE_BROWSE_SURFACES\s*=\s*new\s+Set\(\s*\[([^\]]+)\]\s*\)/u;
    const workerMatch = workerSource.match(literalRe);
    const sharedMatch = sharedSource.match(literalRe);
    expect(workerMatch).not.toBeNull();
    expect(sharedMatch).not.toBeNull();
    const workerValues = [...(workerMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    const sharedValues = [...(sharedMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    expect(workerValues).toEqual(sharedValues);
    expect(workerValues).toEqual([
      'action-pill',
      'palette',
      'settings',
      'shortcut',
    ]);
  });

  it('CAPSULE_SIZE_BUCKETS stays in sync with the renderer enum (implementation note)', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const workerPath = path.resolve(process.cwd(), 'src/telemetry.ts');
    const sharedPath = path.resolve(process.cwd(), '..', 'src/shared/telemetry/valueCatalog.ts');
    const workerSource = await fs.readFile(workerPath, 'utf-8');
    const sharedSource = await fs.readFile(sharedPath, 'utf-8');
    const literalRe = /CAPSULE_SIZE_BUCKETS\s*=\s*new\s+Set\(\s*\[([^\]]+)\]\s*\)/u;
    const workerMatch = workerSource.match(literalRe);
    const sharedMatch = sharedSource.match(literalRe);
    expect(workerMatch).not.toBeNull();
    expect(sharedMatch).not.toBeNull();
    const workerValues = [...(workerMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    const sharedValues = [...(sharedMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    expect(workerValues).toEqual(sharedValues);
    expect(workerValues).toEqual([
      '<100kb',
      '<10kb',
      '<1mb',
      '<4mb',
      '>=4mb',
    ]);
  });

  it('CAPSULE_IMPORT_SOURCES stays in sync with the renderer enum (implementation note)', async () => {
    // Closed-enum parity for the `capsule.imported.sourceSurface`
    // field. Drift on either side would silently widen which import
    // surfaces telemetry accepts.
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const workerPath = path.resolve(process.cwd(), 'src/telemetry.ts');
    const sharedPath = path.resolve(process.cwd(), '..', 'src/shared/telemetry/valueCatalog.ts');
    const workerSource = await fs.readFile(workerPath, 'utf-8');
    const sharedSource = await fs.readFile(sharedPath, 'utf-8');
    const literalRe = /CAPSULE_IMPORT_SOURCES\s*=\s*new\s+Set\(\s*\[([^\]]+)\]\s*\)/u;
    const workerMatch = workerSource.match(literalRe);
    const sharedMatch = sharedSource.match(literalRe);
    expect(workerMatch).not.toBeNull();
    expect(sharedMatch).not.toBeNull();
    const workerValues = [...(workerMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    const sharedValues = [...(sharedMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    expect(workerValues).toEqual(sharedValues);
    expect(workerValues).toEqual(['drag-drop', 'file-picker', 'paste']);
  });

  it('CAPSULE_IMPORT_STATUSES stays in sync with the renderer enum (implementation note)', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const workerPath = path.resolve(process.cwd(), 'src/telemetry.ts');
    const sharedPath = path.resolve(process.cwd(), '..', 'src/shared/telemetry/valueCatalog.ts');
    const workerSource = await fs.readFile(workerPath, 'utf-8');
    const sharedSource = await fs.readFile(sharedPath, 'utf-8');
    const literalRe = /CAPSULE_IMPORT_STATUSES\s*=\s*new\s+Set\(\s*\[([^\]]+)\]\s*\)/u;
    const workerMatch = workerSource.match(literalRe);
    const sharedMatch = sharedSource.match(literalRe);
    expect(workerMatch).not.toBeNull();
    expect(sharedMatch).not.toBeNull();
    const workerValues = [...(workerMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    const sharedValues = [...(sharedMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    expect(workerValues).toEqual(sharedValues);
    expect(workerValues).toEqual([
      'cancelled',
      'decoded',
      'open-confirmed',
      'rejected',
    ]);
  });

  it('capsule.imported accepts closed-enum sourceSurface+status+sizeBucket, drops unknown (implementation note)', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const okResponse = await postTelemetry({
      event: 'capsule.imported',
      properties: {
        surface: 'paste',
        status: 'decoded',
        sizeBucket: '<10kb',
      },
    });
    expect(okResponse.status).toBe(204);
    const unknownSurface = await postTelemetry({
      event: 'capsule.imported',
      properties: {
        surface: 'webhook',
        status: 'decoded',
        sizeBucket: '<10kb',
      },
    });
    expect(unknownSurface.status).toBe(204);
    const unknownStatus = await postTelemetry({
      event: 'capsule.imported',
      properties: {
        surface: 'paste',
        status: 'success',
        sizeBucket: '<10kb',
      },
    });
    expect(unknownStatus.status).toBe(204);
    const eventLines = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .filter((line) => line.includes('"capsule.imported"'));
    expect(eventLines.length).toBeGreaterThanOrEqual(3);
    const okLine = eventLines.find(
      (line) =>
        line.includes('"surface":"paste"') &&
        line.includes('"status":"decoded"') &&
        line.includes('"sizeBucket":"<10kb"')
    );
    expect(okLine).toBeDefined();
    const unknownSurfaceLine = eventLines.find((line) =>
      line.includes('"webhook"')
    );
    expect(unknownSurfaceLine).toBeUndefined();
    const unknownStatusLine = eventLines.find(
      (line) => line.includes('"status":"success"')
    );
    expect(unknownStatusLine).toBeUndefined();
    consoleSpy.mockRestore();
  });

  it('capsule.exported accepts closed-enum trigger+sizeBucket, drops unknown (implementation note)', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const okResponse = await postTelemetry({
      event: 'capsule.exported',
      properties: { trigger: 'settings-export', sizeBucket: '<10kb' },
    });
    expect(okResponse.status).toBe(204);
    const unknownTrigger = await postTelemetry({
      event: 'capsule.exported',
      properties: { trigger: 'remote-upload', sizeBucket: '<10kb' },
    });
    expect(unknownTrigger.status).toBe(204);
    const unknownBucket = await postTelemetry({
      event: 'capsule.exported',
      properties: { trigger: 'settings-export', sizeBucket: 'gigantic' },
    });
    expect(unknownBucket.status).toBe(204);
    const eventLines = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .filter((line) => line.includes('"capsule.exported"'));
    expect(eventLines.length).toBeGreaterThanOrEqual(3);
    const okLine = eventLines.find(
      (line) =>
        line.includes('"trigger":"settings-export"') &&
        line.includes('"sizeBucket":"<10kb"')
    );
    expect(okLine).toBeDefined();
    const unknownTriggerLine = eventLines.find((line) =>
      line.includes('"remote-upload"')
    );
    expect(unknownTriggerLine).toBeUndefined();
    const unknownBucketLine = eventLines.find((line) =>
      line.includes('"gigantic"')
    );
    expect(unknownBucketLine).toBeUndefined();
    consoleSpy.mockRestore();
  });

  it('capsule.browse_opened accepts closed-enum surface + safe-token tier, drops unknown (implementation note)', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const okResponse = await postTelemetry({
      event: 'capsule.browse_opened',
      properties: { surface: 'palette', tier: 'pro' },
    });
    expect(okResponse.status).toBe(204);
    const unknownSurface = await postTelemetry({
      event: 'capsule.browse_opened',
      properties: { surface: 'telepathy', tier: 'free' },
    });
    expect(unknownSurface.status).toBe(204);
    const eventLines = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .filter((line) => line.includes('"capsule.browse_opened"'));
    expect(eventLines.length).toBeGreaterThanOrEqual(2);
    const okLine = eventLines.find(
      (line) => line.includes('"surface":"palette"') && line.includes('"tier":"pro"')
    );
    expect(okLine).toBeDefined();
    const unknownSurfaceLine = eventLines.find((line) =>
      line.includes('"telepathy"')
    );
    expect(unknownSurfaceLine).toBeUndefined();
    consoleSpy.mockRestore();
  });

  it('language_scorecard_platform_toggled accepts closed-enum platform, drops unknown values ', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const okResponse = await postTelemetry({
      event: 'language_scorecard_platform_toggled',
      properties: { platform: 'desktop' },
    });
    expect(okResponse.status).toBe(204);
    const unknownResponse = await postTelemetry({
      event: 'language_scorecard_platform_toggled',
      properties: { platform: 'mobile' },
    });
    expect(unknownResponse.status).toBe(204);

    const eventLines = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .filter((line) => line.includes('"language_scorecard_platform_toggled"'));
    expect(eventLines.length).toBeGreaterThanOrEqual(2);
    const okLine = eventLines.find((line) =>
      line.includes('"platform":"desktop"')
    );
    expect(okLine).toBeDefined();
    const unknownPlatformLine = eventLines.find((line) =>
      line.includes('"mobile"')
    );
    expect(unknownPlatformLine).toBeUndefined();
    consoleSpy.mockRestore();
  });

  it('onboarding closed enums stay in sync with the renderer source of truth ', () => {
    expect([...WORKER_ONBOARDING_TOAST_STAGES].sort()).toEqual(
      [...RENDERER_ONBOARDING_TOAST_STAGES].sort()
    );
    expect([...WORKER_ONBOARDING_DISMISS_MODES].sort()).toEqual(
      [...RENDERER_ONBOARDING_DISMISS_MODES].sort()
    );
    expect([...WORKER_ONBOARDING_LANGUAGE_IDS].sort()).toEqual(
      LANGUAGE_PACKS.map((pack) => pack.id).sort()
    );
  });

  it('onboarding telemetry accepts closed payloads and drops unknown values ', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const firstRunOk = await postTelemetry({
      event: 'onboarding.first_run_completed',
      properties: { language: 'javascript' },
    });
    expect(firstRunOk.status).toBe(204);
    const firstRunUnknown = await postTelemetry({
      event: 'onboarding.first_run_completed',
      properties: { language: 'brainfuck' },
    });
    expect(firstRunUnknown.status).toBe(204);
    const dismissedOk = await postTelemetry({
      event: 'onboarding.toast_dismissed',
      properties: { stage: 'first_run', dismissMode: 'cta' },
    });
    expect(dismissedOk.status).toBe(204);
    const dismissedUnknown = await postTelemetry({
      event: 'onboarding.toast_dismissed',
      properties: { stage: 'welcome', dismissMode: 'keyboard' },
    });
    expect(dismissedUnknown.status).toBe(204);
    const clobberedOk = await postTelemetry({
      event: 'onboarding.toast_clobbered',
      properties: { outstandingStage: 'first_snippet' },
    });
    expect(clobberedOk.status).toBe(204);
    const clobberedUnknown = await postTelemetry(
      {
        event: 'onboarding.toast_clobbered',
        properties: { outstandingStage: 'welcome' },
      },
      {},
      '203.0.113.2'
    );
    expect(clobberedUnknown.status).toBe(204);
    const firstSnippet = await postTelemetry(
      {
        event: 'onboarding.first_snippet_saved',
        properties: { stage: 'first_snippet' },
      },
      {},
      '203.0.113.3'
    );
    expect(firstSnippet.status).toBe(204);

    const eventLines = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .filter((line) => line.includes('"onboarding.'));
    expect(eventLines.length).toBeGreaterThanOrEqual(5);
    expect(
      eventLines.some((line) => line.includes('"language":"javascript"'))
    ).toBe(true);
    expect(eventLines.some((line) => line.includes('"brainfuck"'))).toBe(false);
    expect(
      eventLines.some(
        (line) =>
          line.includes('"stage":"first_run"') &&
          line.includes('"dismissMode":"cta"')
      )
    ).toBe(true);
    expect(
      eventLines.some((line) =>
        line.includes('"outstandingStage":"first_snippet"')
      )
    ).toBe(true);
    expect(eventLines.some((line) => line.includes('"welcome"'))).toBe(false);
    expect(eventLines.some((line) => line.includes('"keyboard"'))).toBe(false);
    consoleSpy.mockRestore();
  });

  it('privacy dashboard surfaces stay in sync with the renderer source of truth ', () => {
    expect([...WORKER_PRIVACY_DASHBOARD_SURFACES].sort()).toEqual(
      [...RENDERER_PRIVACY_DASHBOARD_SURFACES].sort()
    );
  });

  it('output origin surfaces stay in sync with the renderer source of truth ', () => {
    expect([...WORKER_OUTPUT_ORIGIN_SURFACES].sort()).toEqual(
      [...RENDERER_OUTPUT_ORIGIN_SURFACES].sort()
    );
  });

  it('git layer repo states stay in sync with the renderer source of truth (implementation note)', () => {
    // Closed-enum parity for the `git.layer_attached.repoState` field.
    // A future implementation addition (e.g. `'detached-head'`, `'submodule'`)
    // must land in both copies at the same time or this guard fails
    // CI before the diff reaches main.
    expect([...WORKER_GIT_LAYER_REPO_STATES].sort()).toEqual(
      [...RENDERER_GIT_LAYER_REPO_STATES].sort()
    );
  });

  it('git reveal-in-source-control targets stay in sync ', () => {
    // Closed-enum parity for `git.reveal_in_source_control_clicked.target`.
    // Single value today; any future implementation extension (e.g.
    // `'commit-hash'`, `'branch-history'`) must land in both copies
    // at the same time.
    expect([...WORKER_REVEAL_IN_SC_TARGETS].sort()).toEqual(
      [...RENDERER_REVEAL_IN_SC_TARGETS].sort()
    );
    expect([...WORKER_REVEAL_IN_SC_TARGETS]).toEqual(['repo-root']);
  });

  it('git external-modification reload modes stay in sync (implementation note)', () => {
    // Closed-enum parity for `git.external_modification_reload.mode`.
    // `'auto-applied'` is reserved; renderer never emits it today.
    expect([...WORKER_EXTERNAL_RELOAD_MODES].sort()).toEqual(
      [...RENDERER_EXTERNAL_RELOAD_MODES].sort()
    );
    expect([...WORKER_EXTERNAL_RELOAD_MODES].sort()).toEqual([
      'auto-applied',
      'user-accepted',
      'user-rejected',
    ]);
  });

  it('HTTP methods stay in sync (implementation note)', () => {
    // Closed-enum parity for `http.request_executed.method`. The
    // canonical source of truth is `HTTP_METHODS` in
    // `src/shared/httpWorkspace.ts`; both telemetry copies mirror it.
    // Adding a new method (e.g. CONNECT, TRACE) requires touching
    // BOTH copies — this guard fails CI when only one side drifts.
    expect([...WORKER_HTTP_METHODS_SET].sort()).toEqual(
      [...RENDERER_HTTP_METHODS_SET].sort()
    );
    expect([...WORKER_HTTP_METHODS_SET].sort()).toEqual([
      'DELETE',
      'GET',
      'HEAD',
      'OPTIONS',
      'PATCH',
      'POST',
      'PUT',
    ]);
  });

  it('HTTP status buckets stay in sync (implementation note)', () => {
    // Closed-enum parity for `http.request_executed.statusBucket`.
    // The renderer + worker copies BOTH carry the typed runtime
    // failures (`'network-error'`, `'timeout'`, `'cors-error'`)
    // alongside the standard `2xx / 3xx / 4xx / 5xx` buckets.
    expect([...WORKER_HTTP_STATUS_BUCKETS_SET].sort()).toEqual(
      [...RENDERER_HTTP_STATUS_BUCKETS_SET].sort()
    );
    expect([...WORKER_HTTP_STATUS_BUCKETS_SET].sort()).toEqual([
      '2xx',
      '3xx',
      '4xx',
      '5xx',
      'cors-error',
      'network-error',
      'timeout',
    ]);
  });

  it('HTTP redactedHeadersBucket uses the same DEPENDENCY_COUNT_BUCKETS as the renderer (implementation note)', () => {
    // Reviewer pass — the worker validates `redactedHeadersBucket`
    // against `DEPENDENCY_COUNT_BUCKETS` while the renderer uses
    // `DEPENDENCY_COUNT_BUCKETS_SET`. Both copies live in their
    // respective telemetry.ts files; without this guard, a future
    // bucket change on one side would silently bypass the gate on
    // the other.
    expect([...WORKER_DEPENDENCY_COUNT_BUCKETS].sort()).toEqual(
      [...RENDERER_DEPENDENCY_COUNT_BUCKETS_SET].sort()
    );
    expect([...WORKER_DEPENDENCY_COUNT_BUCKETS].sort()).toEqual([
      '0',
      '1',
      '2-5',
      '6-10',
      '>10',
    ]);
  });

  it('http.request_executed allowlist carries resolvedVarsBucket + validator accepts it (implementation note)', () => {
    // The implementation note property must be on the worker allowlist, and
    // the validator must accept a DEPENDENCY_COUNT_BUCKETS value for it
    // while rejecting an off-enum value. Guards drift between the
    // allowlist array and the validator switch.
    expect(EVENT_PROPERTY_ALLOWLIST['http.request_executed']).toEqual([
      'method',
      'statusBucket',
      'redactedHeadersBucket',
      'resolvedVarsBucket',
    ]);
    const accepted = validateTelemetryPayload({
      event: 'http.request_executed',
      properties: {
        method: 'GET',
        statusBucket: '2xx',
        redactedHeadersBucket: '0',
        resolvedVarsBucket: '2-5',
      },
    });
    expect(accepted.ok).toBe(true);
    expect(accepted.ok && accepted.properties.resolvedVarsBucket).toBe('2-5');
    const rejected = validateTelemetryPayload({
      event: 'http.request_executed',
      properties: {
        method: 'GET',
        statusBucket: '2xx',
        redactedHeadersBucket: '0',
        resolvedVarsBucket: '999',
      },
    });
    expect(rejected.ok).toBe(true);
    expect(
      rejected.ok && rejected.properties.resolvedVarsBucket
    ).toBeUndefined();
  });

  it('SQL query statuses stay in sync (implementation note)', () => {
    // Closed-enum parity for `sql.query_executed.status`. The
    // canonical source of truth is `SQL_QUERY_STATUSES` in
    // `src/shared/sqlWorkspace.ts`; both telemetry copies mirror
    // the same status list. Adding a status requires touching BOTH
    // copies — this guard fails CI when only one side drifts.
    expect([...WORKER_SQL_QUERY_STATUSES_SET].sort()).toEqual(
      [...RENDERER_SQL_QUERY_STATUSES_SET].sort()
    );
    expect([...WORKER_SQL_QUERY_STATUSES_SET].sort()).toEqual([
      'blocked-target',
      'cancelled',
      'connection-failed',
      'engine-load-failed',
      'sql-error',
      'success',
      'timeout',
      'too-large',
    ]);
  });

  it('SQL engines and connection test steps stay in sync', () => {
    expect([...WORKER_SQL_ENGINES_SET].sort()).toEqual([...RENDERER_SQL_ENGINES_SET].sort());
    expect([...WORKER_SQL_ENGINES_SET].sort()).toEqual(['clickhouse', 'd1', 'duckdb', 'libsql', 'mysql', 'neon', 'postgres', 'sqlite', 'sqlserver']);
    expect([...WORKER_SQL_CONNECTION_TEST_STEPS_SET].sort()).toEqual([...RENDERER_SQL_CONNECTION_TEST_STEPS_SET].sort());
    expect([...RENDERER_SQL_CONNECTION_TEST_STEPS_SET].filter((step) => step !== 'none').sort()).toEqual([...SQL_DB_TEST_STEPS].sort());
  });

  it('SQL duration buckets stay in sync (implementation note)', () => {
    // Closed-enum parity for `sql.query_executed.durationBucket`.
    // The renderer + worker copies BOTH carry the same six buckets
    // tuned to the SQL workspace shape (sub-10ms hot path through
    // >=30s long-running).
    expect([...WORKER_SQL_DURATION_BUCKETS_SET].sort()).toEqual(
      [...RENDERER_SQL_DURATION_BUCKETS_SET].sort()
    );
    expect([...WORKER_SQL_DURATION_BUCKETS_SET].sort()).toEqual([
      '<100ms',
      '<10ms',
      '<1s',
      '<30s',
      '<5s',
      '>=30s',
    ]);
  });

  it('SQL storage modes stay in sync (implementation note)', () => {
    // Closed-enum parity for `sql.storage_mode.{mode,requested}`. The
    // canonical source of truth is `SQL_STORAGE_MODES` in
    // `src/shared/sqlWorkspace.ts`; both telemetry copies mirror it.
    // 3-way check (worker ↔ renderer ↔ canonical) so adding a future
    // backing (e.g. an IndexedDB fallback) must touch all three.
    expect([...WORKER_SQL_STORAGE_MODES_SET].sort()).toEqual(
      [...RENDERER_SQL_STORAGE_MODES_SET].sort()
    );
    expect([...WORKER_SQL_STORAGE_MODES_SET].sort()).toEqual(
      [...CANONICAL_SQL_STORAGE_MODES].sort()
    );
    expect([...WORKER_SQL_STORAGE_MODES_SET].sort()).toEqual([
      'memory',
      'opfs',
    ]);
  });

  it('utility pipeline run statuses stay in sync (implementation note)', () => {
    // Closed-enum parity for `utility.pipeline_executed.status`. The
    // canonical source of truth is `PIPELINE_RUN_STATUSES` in
    // `src/shared/utilityPipeline.ts`; both telemetry copies mirror
    // the four-status aggregate (all-ok / partial / all-failed /
    // incompatible). Adding a new aggregate status requires touching
    // BOTH copies.
    expect([...WORKER_PIPELINE_RUN_STATUSES_SET].sort()).toEqual(
      [...RENDERER_PIPELINE_RUN_STATUSES_SET].sort()
    );
    expect([...WORKER_PIPELINE_RUN_STATUSES_SET].sort()).toEqual([
      'all-failed',
      'all-ok',
      'incompatible',
      'partial',
    ]);
  });

  it('pipeline template ids stay in sync (implementation note)', () => {
    // Closed-enum parity for `utility.pipeline_template_used.templateId`.
    // Canonical source is `PIPELINE_TEMPLATE_IDS` in
    // `src/shared/utilityPipelineTemplates.ts`; both telemetry copies
    // mirror it. 3-way check so a new template id must touch all three.
    expect([...WORKER_PIPELINE_TEMPLATE_IDS_SET].sort()).toEqual(
      [...RENDERER_PIPELINE_TEMPLATE_IDS_SET].sort()
    );
    expect([...WORKER_PIPELINE_TEMPLATE_IDS_SET].sort()).toEqual(
      [...CANONICAL_PIPELINE_TEMPLATE_IDS].sort()
    );
    expect([...WORKER_PIPELINE_TEMPLATE_IDS_SET].sort()).toEqual([
      'base64-decode-json',
      'convert-color',
      'decode-jwt',
      'hash-base64',
      'html-decode',
      'humanize-timestamp',
      'inspect-hidden-chars',
      'slugify',
      'url-decode-json',
    ]);
  });

  it('notebook cell statuses stay in sync (implementation Slice A implementation note)', () => {
    // 3-way closed-enum parity for `notebook.cell_executed.status`:
    //   1. canonical const tuple `NOTEBOOK_CELL_STATUSES` in
    //      `src/renderer/runtime/notebookSession.ts`,
    //   2. duplicated Set `NOTEBOOK_CELL_STATUSES_SET` in
    //      `src/shared/telemetry/valueCatalog.ts`,
    //   3. duplicated Set `NOTEBOOK_CELL_STATUSES_SET` in
    //      `update-server/src/telemetry.ts`.
    // Drift between any pair would let the renderer or worker accept
    // a status the canonical rollup would never produce. Mirrors the
    // implementation Recipes 3-way pattern.
    expect([...WORKER_NOTEBOOK_CELL_STATUSES_SET].sort()).toEqual(
      [...RENDERER_NOTEBOOK_CELL_STATUSES].sort()
    );
    expect([...WORKER_NOTEBOOK_CELL_STATUSES_SET].sort()).toEqual(
      [...RENDERER_NOTEBOOK_CELL_STATUSES_SET].sort()
    );
    expect([...WORKER_NOTEBOOK_CELL_STATUSES_SET].sort()).toEqual([
      'error',
      'ok',
      'stopped',
    ]);
  });

  it('recipe run statuses stay in sync (implementation Slice B implementation note)', () => {
    // 3-way closed-enum parity for `recipe.test_run.status`:
    //   1. canonical const tuple `RECIPE_RUN_STATUSES` in
    //      `src/shared/lessonRunner.ts` (the source of truth that
    //      `rollupRunStatus` returns and `parseAssertionResults`
    //      validates against),
    //   2. duplicated Set `RECIPE_RUN_STATUSES_SET` in
    //      `src/shared/telemetry/valueCatalog.ts` (the renderer-side validator,
    //      copied so the telemetry module stays import-cycle-free),
    //   3. duplicated Set `RECIPE_RUN_STATUSES_SET` in
    //      `update-server/src/telemetry.ts` (the worker mirror).
    // A drift between (1) ↔ (2) would let the renderer accept a
    // status the canonical rollup would never produce; a drift
    // between (2) ↔ (3) would let the worker drop a status the
    // renderer happily wrote. Mirrors the 3-way pattern from
    // internal (`IMPORTER_IDS`). NO `recipe.opened` parity needed —
    // its payload is a language string validated by `isSafeToken`.
    expect([...WORKER_RECIPE_RUN_STATUSES_SET].sort()).toEqual(
      [...RENDERER_RECIPE_RUN_STATUSES].sort()
    );
    expect([...WORKER_RECIPE_RUN_STATUSES_SET].sort()).toEqual(
      [...RENDERER_RECIPE_RUN_STATUSES_SET].sort()
    );
    expect([...WORKER_RECIPE_RUN_STATUSES_SET].sort()).toEqual([
      'all-failed',
      'all-passed',
      'execution-error',
      'sentinel-missing',
      'some-failed',
    ]);
  });

  it('importer ids + import statuses stay in sync (implementation note)', () => {
    // Closed-enum parity for `import.applied.importerId` +
    // `import.applied.status`. The canonical source of truth is
    // `IMPORT_FLOW_IDS` in `src/shared/importers/types.ts` (renderer)
    // and `IMPORTER_IDS_SET` / `IMPORT_STATUSES_SET` in
    // `src/shared/telemetry/valueCatalog.ts`. Worker mirrors live in
    // `update-server/src/telemetry.ts`. Adding an importer requires
    // touching BOTH telemetry copies.
    expect([...WORKER_IMPORTER_IDS_SET].sort()).toEqual(
      [...RENDERER_IMPORTER_IDS].sort()
    );
    expect([...WORKER_IMPORTER_IDS_SET].sort()).toEqual(
      [...RENDERER_IMPORTER_IDS_SET].sort()
    );
    // implementation widened to include the `.ipynb` adapter; implementation
    // added the Postman + Bruno collection adapters; implementation
    // added the native `.linguanb` adapter.
    expect([...WORKER_IMPORTER_IDS_SET].sort()).toEqual([
      'bruno-collection',
      'curl-http',
      'ipynb-notebook',
      'linguanb-notebook',
      'playground-url',
      'postman-collection',
      'val-town',
    ]);
    expect([...WORKER_IMPORT_STATUSES_SET].sort()).toEqual(
      [...RENDERER_IMPORT_STATUSES_SET].sort()
    );
    expect([...WORKER_IMPORT_STATUSES_SET].sort()).toEqual([
      'cancelled',
      'ok',
      'rejected',
    ]);
  });

  it('notebook warning kinds stay in sync (implementation note)', () => {
    // 3-way closed-enum parity for `import.notebook_warnings_surfaced.dominantKind`:
    //   1. canonical const tuple `NOTEBOOK_WARNING_KINDS` in
    //      `src/shared/importers/types.ts`,
    //   2. duplicated Set `NOTEBOOK_WARNING_KINDS_SET` in
    //      `src/shared/telemetry/valueCatalog.ts`,
    //   3. duplicated Set `NOTEBOOK_WARNING_KINDS_SET` in
    //      `update-server/src/telemetry.ts`.
    // Drift between any pair would let either side accept a kind the
    // others reject. Mirrors the implementation 3-way parity precedent.
    expect([...WORKER_NOTEBOOK_WARNING_KINDS_SET].sort()).toEqual(
      [...RENDERER_NOTEBOOK_WARNING_KINDS].sort()
    );
    expect([...WORKER_NOTEBOOK_WARNING_KINDS_SET].sort()).toEqual(
      [...RENDERER_NOTEBOOK_WARNING_KINDS_SET].sort()
    );
    expect([...WORKER_NOTEBOOK_WARNING_KINDS_SET].sort()).toEqual([
      'execute-result-stripped',
      'raw-cell-dropped',
      'rich-output-dropped',
      'unknown-language',
    ]);
  });

  it('template project ids stay in sync with the renderer source of truth (implementation note)', () => {
    // Closed-enum parity for the `template_project_applied.templateId`
    // field. The renderer-side catalog
    // (`src/renderer/data/projectTemplates/index.ts`) is the design
    // source of truth; the shared mirror and the update-server mirror
    // both duplicate the literal list. Drift here means the closed
    // enum on one side accepts a value the other rejects — exactly
    // the surface the parity guard exists to prevent.
    expect([...WORKER_TEMPLATE_PROJECT_IDS].sort()).toEqual(
      [...RENDERER_TEMPLATE_PROJECT_IDS].sort()
    );
    expect([...WORKER_TEMPLATE_PROJECT_IDS].sort()).toEqual([
      'deno-http-val',
      'express-api-hello',
      'fastapi-hello',
      'node-cli-argparse',
      'python-data-explorer',
      'react-component-sandbox',
    ]);
  });

  it('DENY_SUBSTRINGS stays a byte-for-byte mirror of the renderer source of truth (implementation reviewer pass)', () => {
    // The worker is defense-in-depth: if the renderer redactor
    // regresses and a sneaky key reaches the wire, the worker's
    // DENY pass strips it. That guarantee fails the moment the
    // worker list is a SUBSET of the renderer list — drift
    // observed in this change's initial pass when the renderer
    // added apikey/secret/credential/authorization/privatekey/
    // accesskey/licensekey patterns without updating the mirror.
    // Cross-import asserts byte-for-byte equality so the slot
    // CANNOT silently regress again.
    expect([...DENY_SUBSTRINGS].sort()).toEqual(
      [...RENDERER_DENY_SUBSTRINGS].sort()
    );
  });

  it('privacy dashboard telemetry accepts closed payloads and drops unknown values ', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const settingsOk = await postTelemetry(
      {
        event: 'privacy.dashboard_opened',
        properties: { surface: 'settings' },
      },
      {},
      '203.0.113.4'
    );
    expect(settingsOk.status).toBe(204);
    const paletteOk = await postTelemetry(
      {
        event: 'privacy.dashboard_opened',
        properties: { surface: 'palette' },
      },
      {},
      '203.0.113.5'
    );
    expect(paletteOk.status).toBe(204);
    const unknown = await postTelemetry(
      {
        event: 'privacy.dashboard_opened',
        properties: { surface: 'background_poll' },
      },
      {},
      '203.0.113.6'
    );
    expect(unknown.status).toBe(204);

    const eventLines = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .filter((line) => line.includes('"privacy.dashboard_opened"'));
    expect(
      eventLines.some((line) => line.includes('"surface":"settings"'))
    ).toBe(true);
    expect(
      eventLines.some((line) => line.includes('"surface":"palette"'))
    ).toBe(true);
    expect(eventLines.some((line) => line.includes('background_poll'))).toBe(
      false
    );
    consoleSpy.mockRestore();
  });

  it('output origin telemetry accepts badge surface and drops unknown values ', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const okResponse = await postTelemetry(
      {
        event: 'runtime.output_origin_clicked',
        properties: { language: 'javascript', surface: 'badge' },
      },
      {},
      '203.0.113.7'
    );
    expect(okResponse.status).toBe(204);

    const unknownResponse = await postTelemetry(
      {
        event: 'runtime.output_origin_clicked',
        properties: { language: 'javascript', surface: 'hover' },
      },
      {},
      '203.0.113.8'
    );
    expect(unknownResponse.status).toBe(204);

    const eventLines = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .filter((line) => line.includes('"runtime.output_origin_clicked"'));
    expect(
      eventLines.some(
        (line) =>
          line.includes('"language":"javascript"') &&
          line.includes('"surface":"badge"')
      )
    ).toBe(true);
    expect(eventLines.some((line) => line.includes('"hover"'))).toBe(false);
    consoleSpy.mockRestore();
  });

  it('RICH_MEDIA_REJECTED_KINDS stays in sync with the renderer enum ', async () => {
    // Closed-enum parity for the rich-media rejection / adoption surface.
    // Both `runtime.rich_media_payload_rejected` and the new
    // `runtime.python_rich_media_used` (implementation-β-β-α implementation note)
    // validate `kind` against this set. Drift here would silently let
    // a worker-emitted unknown kind through one validator and not the
    // other.
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const workerPath = path.resolve(process.cwd(), 'src/telemetry.ts');
    const sharedPath = path.resolve(process.cwd(), '..', 'src/shared/telemetry/valueCatalog.ts');
    const workerSource = await fs.readFile(workerPath, 'utf-8');
    const sharedSource = await fs.readFile(sharedPath, 'utf-8');
    const literalRe = /RICH_MEDIA_REJECTED_KINDS\s*=\s*new\s+Set\(\s*\[([^\]]+)\]\s*\)/u;
    const workerMatch = workerSource.match(literalRe);
    const sharedMatch = sharedSource.match(literalRe);
    expect(workerMatch).not.toBeNull();
    expect(sharedMatch).not.toBeNull();
    const workerValues = [...(workerMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    const sharedValues = [...(sharedMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    expect(workerValues).toEqual(sharedValues);
    expect(workerValues).toEqual(['chart', 'html', 'image']);
  });

  it('RICH_MEDIA_REJECTED_REASONS stays in sync with the renderer enum ', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const workerPath = path.resolve(process.cwd(), 'src/telemetry.ts');
    const sharedPath = path.resolve(process.cwd(), '..', 'src/shared/telemetry/valueCatalog.ts');
    const workerSource = await fs.readFile(workerPath, 'utf-8');
    const sharedSource = await fs.readFile(sharedPath, 'utf-8');
    const literalRe = /RICH_MEDIA_REJECTED_REASONS\s*=\s*new\s+Set\(\s*\[([^\]]+)\]\s*\)/u;
    const workerMatch = workerSource.match(literalRe);
    const sharedMatch = sharedSource.match(literalRe);
    expect(workerMatch).not.toBeNull();
    expect(sharedMatch).not.toBeNull();
    const workerValues = [...(workerMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    const sharedValues = [...(sharedMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    expect(workerValues).toEqual(sharedValues);
    expect(workerValues).toEqual([
      'invalid-src',
      'size-limit',
      'validation-failed',
    ]);
  });

  it('AUTO_RUN_GATE_REASONS stays in sync with the renderer enum ', async () => {
    // Mirror of the RUNTIME_MODE parity check: closed-enum lists for
    // `runtime.auto_run_gated` live in two places (renderer + worker)
    // and must stay aligned. A heuristic expansion that adds a new
    // reason has to amend both Sets in the same commit.
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const workerPath = path.resolve(process.cwd(), 'src/telemetry.ts');
    const sharedPath = path.resolve(process.cwd(), '..', 'src/shared/telemetry/valueCatalog.ts');
    const workerSource = await fs.readFile(workerPath, 'utf-8');
    const sharedSource = await fs.readFile(sharedPath, 'utf-8');
    const literalRe = /const\s+AUTO_RUN_GATE_REASONS\s*=\s*new\s+Set\(\s*\[([^\]]+)\]\s*\)/u;
    const workerMatch = workerSource.match(literalRe);
    const sharedMatch = sharedSource.match(literalRe);
    expect(workerMatch).not.toBeNull();
    expect(sharedMatch).not.toBeNull();
    const workerValues = [...(workerMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    const sharedValues = [...(sharedMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    expect(workerValues).toEqual(sharedValues);
    // implementation lock — only `'incomplete'` ships. If this assertion
    // ever loosens, the comment in `useAutoRun.ts` must be updated
    // and the renderer surface widened too.
    expect(workerValues).toEqual(['incomplete']);
  });

  it('runtime.auto_run_gated accepts incomplete, drops unknown reasons (worker validator)', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    // Accept the closed enum.
    const okResponse = await postTelemetry({
      event: 'runtime.auto_run_gated',
      properties: { language: 'javascript', reason: 'incomplete' },
    });
    expect(okResponse.status).toBe(204);
    // Drop a future-shaped reason without surfacing a 400.
    const futureResponse = await postTelemetry({
      event: 'runtime.auto_run_gated',
      properties: { language: 'typescript', reason: 'future-shape' },
    });
    expect(futureResponse.status).toBe(204);
    const eventLines = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .filter((line) => line.includes('"runtime.auto_run_gated"'));
    expect(eventLines.length).toBeGreaterThanOrEqual(2);
    const future = eventLines
      .map((line) => JSON.parse(line))
      .find((parsed) => parsed.properties.language === 'typescript');
    expect(future).toBeDefined();
    expect(future.properties).not.toHaveProperty('reason');
  });

  it('runtime.browser_preview_auto_refresh accepts only 300/1000 (worker validator)', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    for (const intervalMs of [300, 1_000, 0, 750]) {
      const response = await postTelemetry({
        event: 'runtime.browser_preview_auto_refresh',
        properties: { language: 'javascript', intervalMs },
      });
      expect(response.status).toBe(204);
    }

    const events = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .filter((line) =>
        line.includes('"runtime.browser_preview_auto_refresh"')
      )
      .map((line) => JSON.parse(line));
    expect(events.map((event) => event.properties.intervalMs)).toEqual([
      300,
      1_000,
      undefined,
      undefined,
    ]);
  });

  it('WORKFLOW_MODE_VALUES stays in sync with the renderer enum ', async () => {
    // Parity guard for the closed `WorkflowMode` enum used by
    // `runtime.workflow_mode_changed`. Adding a new mode (e.g. a
    // future `notebook` workflow) has to amend BOTH the worker
    // mirror in `update-server/src/telemetry.ts` and the renderer
    // copy in `src/shared/telemetry/valueCatalog.ts` in the same commit.
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const workerPath = path.resolve(process.cwd(), 'src/telemetry.ts');
    const sharedPath = path.resolve(process.cwd(), '..', 'src/shared/telemetry/valueCatalog.ts');
    const workerSource = await fs.readFile(workerPath, 'utf-8');
    const sharedSource = await fs.readFile(sharedPath, 'utf-8');
    const literalRe = /const\s+WORKFLOW_MODE_VALUES\s*=\s*new\s+Set\(\s*\[([^\]]+)\]\s*\)/u;
    const workerMatch = workerSource.match(literalRe);
    const sharedMatch = sharedSource.match(literalRe);
    expect(workerMatch).not.toBeNull();
    expect(sharedMatch).not.toBeNull();
    const workerValues = [...(workerMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    const sharedValues = [...(sharedMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    expect(workerValues).toEqual(sharedValues);
    // implementation lock — three workflow modes ship. If this loosens,
    // the renderer surface (segmented control + Settings rows)
    // must widen too.
    expect(workerValues).toEqual(['debug', 'run', 'scratchpad']);
  });

  it('WORKFLOW_MODE_CHANGE_TRIGGERS stays in sync with the renderer enum ', async () => {
    // Parity guard for the `trigger` closed enum. Adding a new
    // trigger (e.g. `'command_palette'`, `'settings_default'`)
    // requires updating both mirrors AND the comment in the
    // allowlist in the same commit.
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const workerPath = path.resolve(process.cwd(), 'src/telemetry.ts');
    const sharedPath = path.resolve(process.cwd(), '..', 'src/shared/telemetry/valueCatalog.ts');
    const workerSource = await fs.readFile(workerPath, 'utf-8');
    const sharedSource = await fs.readFile(sharedPath, 'utf-8');
    const literalRe = /const\s+WORKFLOW_MODE_CHANGE_TRIGGERS\s*=\s*new\s+Set\(\s*\[([\s\S]+?)\]\s*\)/u;
    const workerMatch = workerSource.match(literalRe);
    const sharedMatch = sharedSource.match(literalRe);
    expect(workerMatch).not.toBeNull();
    expect(sharedMatch).not.toBeNull();
    const workerValues = [...(workerMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    const sharedValues = [...(sharedMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    expect(workerValues).toEqual(sharedValues);
    expect(workerValues).toEqual(['language_change', 'toolbar']);
  });

  it('HISTORY_REPLAY_SURFACES stays in sync with the renderer enum ', async () => {
    // Parity guard for the closed `surface` enum used by
    // `runtime.history_replay`. Adding a new replay surface (e.g.
    // `'sidebar'`) requires updating BOTH the worker mirror and the
    // renderer copy in the same commit.
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const workerPath = path.resolve(process.cwd(), 'src/telemetry.ts');
    const sharedPath = path.resolve(process.cwd(), '..', 'src/shared/telemetry/valueCatalog.ts');
    const workerSource = await fs.readFile(workerPath, 'utf-8');
    const sharedSource = await fs.readFile(sharedPath, 'utf-8');
    const literalRe = /const\s+HISTORY_REPLAY_SURFACES\s*=\s*new\s+Set\(\s*\[([\s\S]+?)\]\s*\)/u;
    const workerMatch = workerSource.match(literalRe);
    const sharedMatch = sharedSource.match(literalRe);
    expect(workerMatch).not.toBeNull();
    expect(sharedMatch).not.toBeNull();
    const workerValues = [...(workerMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    const sharedValues = [...(sharedMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    expect(workerValues).toEqual(sharedValues);
    expect(workerValues).toEqual(['palette', 'popover', 'tab_pill']);
  });

  it('runtime.history_replay accepts the closed enum, drops unknown surface ', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const okResponse = await postTelemetry({
      event: 'runtime.history_replay',
      properties: { language: 'javascript', status: 'ok', surface: 'tab_pill' },
    });
    expect(okResponse.status).toBe(204);
    const futureResponse = await postTelemetry({
      event: 'runtime.history_replay',
      properties: { language: 'python', status: 'ok', surface: 'sidebar' },
    });
    expect(futureResponse.status).toBe(204);
    const eventLines = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .filter((line) => line.includes('"runtime.history_replay"'));
    expect(eventLines.length).toBeGreaterThanOrEqual(2);
    const future = eventLines
      .map((line) => JSON.parse(line))
      .find((parsed) => parsed.properties.language === 'python');
    expect(future).toBeDefined();
    expect(future.properties).not.toHaveProperty('surface');
  });

  it('AUTO_LOG_COUNT_BUCKETS stays in sync with the renderer enum ', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const workerPath = path.resolve(process.cwd(), 'src/telemetry.ts');
    const sharedPath = path.resolve(process.cwd(), '..', 'src/shared/telemetry/valueCatalog.ts');
    const workerSource = await fs.readFile(workerPath, 'utf-8');
    const sharedSource = await fs.readFile(sharedPath, 'utf-8');
    const literalRe = /const\s+AUTO_LOG_COUNT_BUCKETS\s*=\s*new\s+Set\(\s*\[([^\]]+)\]\s*\)/u;
    const workerMatch = workerSource.match(literalRe);
    const sharedMatch = sharedSource.match(literalRe);
    expect(workerMatch).not.toBeNull();
    expect(sharedMatch).not.toBeNull();
    const workerValues = [...(workerMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    const sharedValues = [...(sharedMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    expect(workerValues).toEqual(sharedValues);
    expect(workerValues).toEqual(['1', '2-5', '20-plus', '6-20']);
  });

  it('CONSOLE_RICH_KIND_BUCKETS stays in sync with the renderer ', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const workerPath = path.resolve(process.cwd(), 'src/telemetry.ts');
    const sharedPath = path.resolve(process.cwd(), '..', 'src/shared/telemetry/valueCatalog.ts');
    const workerSource = await fs.readFile(workerPath, 'utf-8');
    const sharedSource = await fs.readFile(sharedPath, 'utf-8');
    const literalRe =
      /(?:export\s+)?const\s+CONSOLE_RICH_KIND_BUCKETS\s*=\s*new\s+Set\(\s*\[([^\]]+)\]\s*\)/u;
    const workerMatch = workerSource.match(literalRe);
    const sharedMatch = sharedSource.match(literalRe);
    expect(workerMatch).not.toBeNull();
    expect(sharedMatch).not.toBeNull();
    const workerValues = [...(workerMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    const sharedValues = [...(sharedMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    expect(workerValues).toEqual(sharedValues);
    // Lock the kind enum so any future widening must amend both Sets
    // explicitly. text / rawText are catch-all buckets — the renderer
    // renders them through the text path. `html` lands in implementation.
    expect(workerValues).toEqual([
      'array',
      'chart',
      'date',
      'error',
      'html',
      'image',
      'mapSet',
      'object',
      'promise',
      'rawText',
      'table',
      'text',
    ]);
  });

  it('runtime.console_rich_rendered accepts closed-enum kind, drops unknown ', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const okResponse = await postTelemetry({
      event: 'runtime.console_rich_rendered',
      properties: { kind: 'table' },
    });
    expect(okResponse.status).toBe(204);
    const unknownResponse = await postTelemetry({
      event: 'runtime.console_rich_rendered',
      properties: { kind: 'pivot-table' },
    });
    expect(unknownResponse.status).toBe(204);
    const eventLines = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .filter(
        (line) =>
          line.includes('"telemetry.event"') &&
          line.includes('"runtime.console_rich_rendered"')
      );
    expect(eventLines.length).toBeGreaterThanOrEqual(2);
    const okLine = eventLines.find((line) => line.includes('"kind":"table"'));
    expect(okLine).toBeDefined();
    // The unknown value should be dropped, so the second event line
    // never carries `"pivot-table"` in any field.
    const unknownLine = eventLines.find((line) =>
      line.includes('pivot-table')
    );
    expect(unknownLine).toBeUndefined();
    consoleSpy.mockRestore();
  });

  it('runtime.console_table_called accepts safe-token language (implementation note)', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const okResponse = await postTelemetry({
      event: 'runtime.console_table_called',
      properties: { language: 'typescript' },
    });
    expect(okResponse.status).toBe(204);
    const eventLine = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .find(
        (line) =>
          line.includes('"telemetry.event"') &&
          line.includes('"runtime.console_table_called"')
      );
    expect(eventLine).toBeDefined();
    const parsed = JSON.parse(eventLine!);
    expect(parsed.properties).toEqual({ language: 'typescript' });
    consoleSpy.mockRestore();
  });

  it('runtime.cursor_pulse_emitted accepts safe-token language, drops unsafe ', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const okResponse = await postTelemetry({
      event: 'runtime.cursor_pulse_emitted',
      properties: { language: 'javascript' },
    });
    expect(okResponse.status).toBe(204);
    const unsafeResponse = await postTelemetry({
      event: 'runtime.cursor_pulse_emitted',
      properties: { language: '/etc/passwd' },
    });
    expect(unsafeResponse.status).toBe(204);
    const eventLines = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .filter((line) => line.includes('"runtime.cursor_pulse_emitted"'));
    expect(eventLines.length).toBeGreaterThanOrEqual(2);
    const okLine = eventLines.find((line) =>
      line.includes('"language":"javascript"')
    );
    expect(okLine).toBeDefined();
    const unsafeLine = eventLines.find((line) => line.includes('/etc/passwd'));
    expect(unsafeLine).toBeUndefined();
    consoleSpy.mockRestore();
  });

  it('RUBY_DISPATCHED_MODE_VALUES + RUBY_SPAWN_BUCKETS stay in sync with the renderer ', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const workerPath = path.resolve(process.cwd(), 'src/telemetry.ts');
    const sharedPath = path.resolve(process.cwd(), '..', 'src/shared/telemetry/valueCatalog.ts');
    const workerSource = await fs.readFile(workerPath, 'utf-8');
    const sharedSource = await fs.readFile(sharedPath, 'utf-8');
    const modeRe =
      /(?:export\s+)?const\s+RUBY_DISPATCHED_MODE_VALUES\s*=\s*new\s+Set\(\s*\[([^\]]+)\]\s*\)/u;
    const spawnRe =
      /(?:export\s+)?const\s+RUBY_SPAWN_BUCKETS\s*=\s*new\s+Set\(\s*\[([^\]]+)\]\s*\)/u;
    const prefRe =
      /(?:export\s+)?const\s+RUBY_RUNTIME_PREFERENCE_VALUES\s*=\s*new\s+Set\(\s*\[([^\]]+)\]\s*\)/u;
    for (const [label, re] of [
      ['mode', modeRe],
      ['spawn', spawnRe],
      ['preference', prefRe],
    ] as const) {
      const workerMatch = workerSource.match(re);
      const sharedMatch = sharedSource.match(re);
      expect(workerMatch, `worker ${label}`).not.toBeNull();
      expect(sharedMatch, `shared ${label}`).not.toBeNull();
      const workerValues = [...(workerMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
        .map((match) => match[1]!)
        .sort();
      const sharedValues = [...(sharedMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
        .map((match) => match[1]!)
        .sort();
      expect(workerValues, `${label} parity`).toEqual(sharedValues);
    }
  });

  it('runtime.ruby_runner_dispatched accepts closed-enum mode + bucket, drops unknown ', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const okResponse = await postTelemetry({
      event: 'runtime.ruby_runner_dispatched',
      properties: { mode: 'system', bucketedSpawnMs: '<300ms' },
    });
    expect(okResponse.status).toBe(204);
    const unknownResponse = await postTelemetry({
      event: 'runtime.ruby_runner_dispatched',
      properties: { mode: 'jruby', bucketedSpawnMs: '15m' },
    });
    expect(unknownResponse.status).toBe(204);
    const eventLines = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .filter(
        (line) =>
          line.includes('"telemetry.event"') &&
          line.includes('"runtime.ruby_runner_dispatched"')
      );
    expect(eventLines.length).toBeGreaterThanOrEqual(2);
    const okLine = eventLines.find((line) =>
      line.includes('"mode":"system"')
    );
    expect(okLine).toBeDefined();
    const unknownLine = eventLines.find((line) => line.includes('"jruby"'));
    expect(unknownLine).toBeUndefined();
    consoleSpy.mockRestore();
  });

  it('runtime.python_console_payload_emitted accepts closed-enum kind, drops unknown (implementation note)', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const okResponse = await postTelemetry({
      event: 'runtime.python_console_payload_emitted',
      properties: { kind: 'object' },
    });
    expect(okResponse.status).toBe(204);
    const unknownResponse = await postTelemetry({
      event: 'runtime.python_console_payload_emitted',
      properties: { kind: 'dataframe' },
    });
    expect(unknownResponse.status).toBe(204);
    const eventLines = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .filter(
        (line) =>
          line.includes('"telemetry.event"') &&
          line.includes('"runtime.python_console_payload_emitted"')
      );
    expect(eventLines.length).toBeGreaterThanOrEqual(2);
    const okLine = eventLines.find((line) => line.includes('"kind":"object"'));
    expect(okLine).toBeDefined();
    const unknownLine = eventLines.find((line) => line.includes('dataframe'));
    expect(unknownLine).toBeUndefined();
    consoleSpy.mockRestore();
  });

  it('runtime.console_rich_rendered accepts the html bucket ', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const okResponse = await postTelemetry({
      event: 'runtime.console_rich_rendered',
      properties: { kind: 'html' },
    });
    expect(okResponse.status).toBe(204);
    const eventLines = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .filter((line) => line.includes('"runtime.console_rich_rendered"'));
    const okLine = eventLines.find((line) => line.includes('"kind":"html"'));
    expect(okLine).toBeDefined();
    consoleSpy.mockRestore();
  });

  it('runtime.error_stack_frame_clicked accepts closed-enum language, drops unsafe ', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const okResponse = await postTelemetry({
      event: 'runtime.error_stack_frame_clicked',
      properties: { language: 'javascript' },
    });
    expect(okResponse.status).toBe(204);
    const unsafeResponse = await postTelemetry({
      event: 'runtime.error_stack_frame_clicked',
      properties: { language: '/etc/passwd' },
    });
    expect(unsafeResponse.status).toBe(204);
    const eventLines = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .filter((line) => line.includes('"runtime.error_stack_frame_clicked"'));
    expect(eventLines.length).toBeGreaterThanOrEqual(2);
    const okLine = eventLines.find((line) =>
      line.includes('"language":"javascript"')
    );
    expect(okLine).toBeDefined();
    const unsafeLine = eventLines.find((line) =>
      line.includes('/etc/passwd')
    );
    expect(unsafeLine).toBeUndefined();
    consoleSpy.mockRestore();
  });

  it('runtime.rich_media_payload_rejected accepts closed-enum kind+reason, drops unknown ', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const okResponse = await postTelemetry({
      event: 'runtime.rich_media_payload_rejected',
      properties: { kind: 'image', reason: 'invalid-src' },
    });
    expect(okResponse.status).toBe(204);
    const unknownKind = await postTelemetry({
      event: 'runtime.rich_media_payload_rejected',
      properties: { kind: 'video', reason: 'invalid-src' },
    });
    expect(unknownKind.status).toBe(204);
    const unknownReason = await postTelemetry({
      event: 'runtime.rich_media_payload_rejected',
      properties: { kind: 'html', reason: 'too-spicy' },
    });
    expect(unknownReason.status).toBe(204);
    const eventLines = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .filter((line) => line.includes('"runtime.rich_media_payload_rejected"'));
    expect(eventLines.length).toBeGreaterThanOrEqual(3);
    const okLine = eventLines.find(
      (line) =>
        line.includes('"kind":"image"') && line.includes('"reason":"invalid-src"')
    );
    expect(okLine).toBeDefined();
    const videoLine = eventLines.find((line) => line.includes('"video"'));
    expect(videoLine).toBeUndefined();
    const spicyLine = eventLines.find((line) => line.includes('too-spicy'));
    expect(spicyLine).toBeUndefined();

    // implementation — chart added to RICH_MEDIA_REJECTED_KINDS.
    const chartResponse = await postTelemetry({
      event: 'runtime.rich_media_payload_rejected',
      properties: { kind: 'chart', reason: 'validation-failed' },
    });
    expect(chartResponse.status).toBe(204);
    const chartLine = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .find(
        (line) =>
          line.includes('"runtime.rich_media_payload_rejected"') &&
          line.includes('"kind":"chart"')
      );
    expect(chartLine).toBeDefined();
    consoleSpy.mockRestore();
  });

  it('runtime.python_rich_media_used accepts closed-enum kind, drops unknown (implementation-β-β-α implementation note)', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    for (const kind of ['chart', 'image', 'html'] as const) {
      const okResponse = await postTelemetry({
        event: 'runtime.python_rich_media_used',
        properties: { kind },
      });
      expect(okResponse.status).toBe(204);
    }
    const unknownResponse = await postTelemetry({
      event: 'runtime.python_rich_media_used',
      properties: { kind: 'video' },
    });
    expect(unknownResponse.status).toBe(204);
    const eventLines = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .filter((line) => line.includes('"runtime.python_rich_media_used"'));
    expect(eventLines.length).toBeGreaterThanOrEqual(4);
    const okLine = eventLines.find((line) => line.includes('"kind":"chart"'));
    expect(okLine).toBeDefined();
    const videoLine = eventLines.find((line) => line.includes('"video"'));
    expect(videoLine).toBeUndefined();
    consoleSpy.mockRestore();
  });

  it('runtime.auto_log_enabled accepts boolean enabled, drops non-boolean ', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const okResponse = await postTelemetry({
      event: 'runtime.auto_log_enabled',
      properties: { language: 'javascript', enabled: true },
    });
    expect(okResponse.status).toBe(204);
    const futureResponse = await postTelemetry({
      event: 'runtime.auto_log_enabled',
      properties: { language: 'typescript', enabled: 'yes' },
    });
    expect(futureResponse.status).toBe(204);
    const eventLines = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .filter((line) => line.includes('"runtime.auto_log_enabled"'));
    expect(eventLines.length).toBeGreaterThanOrEqual(2);
    const future = eventLines
      .map((line) => JSON.parse(line))
      .find((parsed) => parsed.properties.language === 'typescript');
    expect(future).toBeDefined();
    expect(future.properties).not.toHaveProperty('enabled');
  });

  it('runtime.auto_log_emitted accepts the closed bucket enum, drops unknown values ', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const okResponse = await postTelemetry({
      event: 'runtime.auto_log_emitted',
      properties: { language: 'javascript', countBucket: '2-5' },
    });
    expect(okResponse.status).toBe(204);
    const futureResponse = await postTelemetry({
      event: 'runtime.auto_log_emitted',
      properties: { language: 'typescript', countBucket: 'too-many' },
    });
    expect(futureResponse.status).toBe(204);
    const eventLines = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .filter((line) => line.includes('"runtime.auto_log_emitted"'));
    expect(eventLines.length).toBeGreaterThanOrEqual(2);
    const future = eventLines
      .map((line) => JSON.parse(line))
      .find((parsed) => parsed.properties.language === 'typescript');
    expect(future).toBeDefined();
    expect(future.properties).not.toHaveProperty('countBucket');
  });

  it('runtime.stdin_used accepts the closed payload, drops unknown keys ', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const okResponse = await postTelemetry({
      event: 'runtime.stdin_used',
      properties: { language: 'python' },
    });
    expect(okResponse.status).toBe(204);
    // Future / drift payload: an extra `linesRead` integer would be
    // a privacy regression. Validator drops it silently with 204.
    const futureResponse = await postTelemetry({
      event: 'runtime.stdin_used',
      properties: { language: 'javascript', linesRead: 7 },
    });
    expect(futureResponse.status).toBe(204);
    const eventLines = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .filter((line) => line.includes('"runtime.stdin_used"'));
    expect(eventLines.length).toBeGreaterThanOrEqual(2);
    const future = eventLines
      .map((line) => JSON.parse(line))
      .find((parsed) => parsed.properties.language === 'javascript');
    expect(future).toBeDefined();
    expect(future.properties).not.toHaveProperty('linesRead');
  });

  it('runtime.magic_comment_emitted accepts boolean flags, drops non-boolean ', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const okResponse = await postTelemetry({
      event: 'runtime.magic_comment_emitted',
      properties: { language: 'javascript', hasArrow: true, hasWatch: true },
    });
    expect(okResponse.status).toBe(204);
    const futureResponse = await postTelemetry({
      event: 'runtime.magic_comment_emitted',
      properties: { language: 'python', hasArrow: 'yes', hasWatch: 1 },
    });
    expect(futureResponse.status).toBe(204);
    const eventLines = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .filter((line) => line.includes('"runtime.magic_comment_emitted"'));
    expect(eventLines.length).toBeGreaterThanOrEqual(2);
    const future = eventLines
      .map((line) => JSON.parse(line))
      .find((parsed) => parsed.properties.language === 'python');
    expect(future).toBeDefined();
    expect(future.properties).not.toHaveProperty('hasArrow');
    expect(future.properties).not.toHaveProperty('hasWatch');
  });

  it('runtime.workflow_mode_changed accepts the closed enum, drops unknown trigger values', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const okResponse = await postTelemetry({
      event: 'runtime.workflow_mode_changed',
      properties: {
        language: 'javascript',
        from: 'scratchpad',
        to: 'debug',
        trigger: 'toolbar',
      },
    });
    expect(okResponse.status).toBe(204);
    // Drop a future-shaped source without surfacing a 400.
    const futureResponse = await postTelemetry({
      event: 'runtime.workflow_mode_changed',
      properties: {
        language: 'typescript',
        from: 'scratchpad',
        to: 'run',
        trigger: 'spyware',
      },
    });
    expect(futureResponse.status).toBe(204);
    const eventLines = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .filter((line) => line.includes('"runtime.workflow_mode_changed"'));
    expect(eventLines.length).toBeGreaterThanOrEqual(2);
    const future = eventLines
      .map((line) => JSON.parse(line))
      .find((parsed) => parsed.properties.language === 'typescript');
    expect(future).toBeDefined();
    expect(future.properties).not.toHaveProperty('trigger');
  });

  it('RUNNER_STATUS_VALUES stays in sync with the renderer enum ', async () => {
    // implementation widened the renderer status enum from {ok, error} to
    // {ok, error, timeout, stopped}. The worker mirror must keep
    // pace so the dashboard distinguishes operator-stop from
    // organic timeout from real errors.
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const workerPath = path.resolve(process.cwd(), 'src/telemetry.ts');
    const sharedPath = path.resolve(process.cwd(), '..', 'src/shared/telemetry/valueCatalog.ts');
    const workerSource = await fs.readFile(workerPath, 'utf-8');
    const sharedSource = await fs.readFile(sharedPath, 'utf-8');
    const literalRe =
      /const\s+RUNNER_STATUS_VALUES\s*=\s*new\s+Set\(\s*\[([^\]]+)\]\s*\)/u;
    const workerMatch = workerSource.match(literalRe);
    const sharedMatch = sharedSource.match(literalRe);
    expect(workerMatch).not.toBeNull();
    expect(sharedMatch).not.toBeNull();
    const workerValues = [...(workerMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    const sharedValues = [...(sharedMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    expect(workerValues).toEqual(sharedValues);
    expect(workerValues).toEqual(['error', 'ok', 'stopped', 'timeout']);
  });

  it('RUNTIME_TIMEOUT_PRESET_VALUES stays in sync with the renderer ', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const workerPath = path.resolve(process.cwd(), 'src/telemetry.ts');
    const sharedPath = path.resolve(process.cwd(), '..', 'src/shared/telemetry/valueCatalog.ts');
    const workerSource = await fs.readFile(workerPath, 'utf-8');
    const sharedSource = await fs.readFile(sharedPath, 'utf-8');
    const literalRe =
      /const\s+RUNTIME_TIMEOUT_PRESET_VALUES\s*=\s*new\s+Set\(\s*\[([^\]]+)\]\s*\)/u;
    const workerMatch = workerSource.match(literalRe);
    const sharedMatch = sharedSource.match(literalRe);
    expect(workerMatch).not.toBeNull();
    expect(sharedMatch).not.toBeNull();
    const workerValues = [...(workerMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    const sharedValues = [...(sharedMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    expect(workerValues).toEqual(sharedValues);
    expect(workerValues).toEqual(['extended', 'long', 'normal', 'quick']);
  });

  it('runtime.timeout_preset_changed accepts the closed payload (worker validator)', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const okResponse = await postTelemetry({
      event: 'runtime.timeout_preset_changed',
      properties: { language: 'python', preset: 'long' },
    });
    expect(okResponse.status).toBe(204);
    // Tampered preset is silently dropped (no 400).
    const droppedResponse = await postTelemetry({
      event: 'runtime.timeout_preset_changed',
      properties: { language: 'python', preset: 'pizza' },
    });
    expect(droppedResponse.status).toBe(204);
    const eventLines = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .filter((line) => line.includes('"runtime.timeout_preset_changed"'));
    expect(eventLines.length).toBeGreaterThanOrEqual(2);
    const dropped = eventLines
      .map((line) => JSON.parse(line))
      .find((parsed) => parsed.properties.preset === undefined);
    expect(dropped).toBeDefined();
  });

  it('RUNTIME_MODE_VALUES stays in sync with the renderer enum ', async () => {
    // Both the worker (`update-server/src/telemetry.ts`) and the
    // renderer (`src/shared/telemetry/valueCatalog.ts`) maintain a private Set of
    // the closed `RuntimeMode` values for the `runtime.mode_changed`
    // event. The Set is duplicated by design (no import cycle); this
    // parity test guards against drift so a implementation addition of
    // `'node'` lights up both sides together.
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    // update-server vitest runs from `update-server/` cwd; the
    // shared telemetry module sits two levels up at the repo root.
    const workerPath = path.resolve(process.cwd(), 'src/telemetry.ts');
    const sharedPath = path.resolve(process.cwd(), '..', 'src/shared/telemetry/valueCatalog.ts');
    const workerSource = await fs.readFile(workerPath, 'utf-8');
    const sharedSource = await fs.readFile(sharedPath, 'utf-8');
    const literalRe = /const\s+RUNTIME_MODE_VALUES\s*=\s*new\s+Set\(\s*\[([^\]]+)\]\s*\)/u;
    const workerMatch = workerSource.match(literalRe);
    const sharedMatch = sharedSource.match(literalRe);
    expect(workerMatch).not.toBeNull();
    expect(sharedMatch).not.toBeNull();
    const workerValues = [...(workerMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    const sharedValues = [...(sharedMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    expect(workerValues).toEqual(sharedValues);
  });

  it('FS_DIRECTORY_PICKER_UA_BUCKETS stays in sync between worker and renderer ', async () => {
    // Mirror discipline for the new browser bucket enum behind
    // `runtime.fs_directory_picker_unsupported`. Adding `'chromium-old'`
    // (for example) without updating the renderer would let the worker
    // silently accept events the renderer never produces.
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const workerPath = path.resolve(process.cwd(), 'src/telemetry.ts');
    const sharedPath = path.resolve(process.cwd(), '..', 'src/shared/telemetry/valueCatalog.ts');
    const workerSource = await fs.readFile(workerPath, 'utf-8');
    const sharedSource = await fs.readFile(sharedPath, 'utf-8');
    const literalRe =
      /(?:export\s+)?const\s+FS_DIRECTORY_PICKER_UA_BUCKETS\s*=\s*new\s+Set\(\s*\[([^\]]+)\]\s*\)/u;
    const workerMatch = workerSource.match(literalRe);
    const sharedMatch = sharedSource.match(literalRe);
    expect(workerMatch).not.toBeNull();
    expect(sharedMatch).not.toBeNull();
    const workerValues = [...(workerMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    const sharedValues = [...(sharedMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
      .map((match) => match[1]!)
      .sort();
    expect(workerValues).toEqual(sharedValues);
  });

  it('runtime.fs_directory_picker_unsupported accepts closed-enum bucket, drops unknown ', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const okResponse = await postTelemetry({
      event: 'runtime.fs_directory_picker_unsupported',
      properties: { userAgentBucket: 'safari' },
    });
    expect(okResponse.status).toBe(204);
    const unknownResponse = await postTelemetry({
      event: 'runtime.fs_directory_picker_unsupported',
      properties: { userAgentBucket: 'netscape' },
    });
    expect(unknownResponse.status).toBe(204);
    const eventLines = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .filter((line) =>
        line.includes('"runtime.fs_directory_picker_unsupported"')
      );
    expect(eventLines.length).toBeGreaterThanOrEqual(2);
    const okLine = eventLines.find((line) =>
      line.includes('"userAgentBucket":"safari"')
    );
    expect(okLine).toBeDefined();
    const unknownLine = eventLines.find((line) =>
      line.includes('"netscape"')
    );
    expect(unknownLine).toBeUndefined();
    consoleSpy.mockRestore();
  });
});

describe('implementation — dependency install lifecycle events', () => {
  it('DEPENDENCY_INSTALL_OUTCOMES + DEPENDENCY_INSTALL_FAILURE_REASONS stay in sync with the renderer', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const workerPath = path.resolve(process.cwd(), 'src/telemetry.ts');
    const sharedPath = path.resolve(
      process.cwd(),
      '..',
      'src/shared/dependencies/types.ts'
    );
    const workerSource = await fs.readFile(workerPath, 'utf-8');
    const sharedSource = await fs.readFile(sharedPath, 'utf-8');
    // Worker copies live as `new Set([...])`; shared source uses a
    // `const ... = [...] as const` tuple. Both regexes extract the
    // single-quoted entries between brackets.
    const outcomesWorkerRe =
      /DEPENDENCY_INSTALL_OUTCOMES\s*=\s*new\s+Set\(\s*\[([^\]]+)\]\s*\)/u;
    const outcomesSharedRe =
      /DEPENDENCY_INSTALL_OUTCOMES\s*=\s*\[([^\]]+)\]\s*as\s+const/u;
    const reasonsWorkerRe =
      /DEPENDENCY_INSTALL_FAILURE_REASONS\s*=\s*new\s+Set\(\s*\[([^\]]+)\]\s*\)/u;
    const reasonsSharedRe =
      /DEPENDENCY_INSTALL_FAILURE_REASONS\s*=\s*\[([^\]]+)\]\s*as\s+const/u;
    for (const [label, workerRe, sharedRe] of [
      ['outcomes', outcomesWorkerRe, outcomesSharedRe],
      ['reasons', reasonsWorkerRe, reasonsSharedRe],
    ] as const) {
      const workerMatch = workerSource.match(workerRe);
      const sharedMatch = sharedSource.match(sharedRe);
      expect(workerMatch, `worker ${label}`).not.toBeNull();
      expect(sharedMatch, `shared ${label}`).not.toBeNull();
      const workerValues = [...(workerMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
        .map((match) => match[1]!)
        .sort();
      const sharedValues = [...(sharedMatch![1] ?? '').matchAll(/'([^']+)'/gu)]
        .map((match) => match[1]!)
        .sort();
      expect(workerValues, `${label} parity`).toEqual(sharedValues);
    }
  });

  it('dependency.install_started accepts closed-enum countBucket, drops unknown', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const okResponse = await postTelemetry({
      event: 'dependency.install_started',
      properties: { language: 'javascript', countBucket: '2-5' },
    });
    expect(okResponse.status).toBe(204);
    const unknownResponse = await postTelemetry({
      event: 'dependency.install_started',
      properties: { language: 'javascript', countBucket: 'lots' },
    });
    expect(unknownResponse.status).toBe(204);
    const eventLines = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .filter((line) => line.includes('"dependency.install_started"'));
    expect(eventLines.length).toBeGreaterThanOrEqual(2);
    expect(
      eventLines.find((line) => line.includes('"countBucket":"2-5"'))
    ).toBeDefined();
    expect(eventLines.find((line) => line.includes('"lots"'))).toBeUndefined();
    consoleSpy.mockRestore();
  });

  it('dependency.install_completed accepts closed-enum outcome, drops unknown', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const okResponse = await postTelemetry({
      event: 'dependency.install_completed',
      properties: { language: 'typescript', outcome: 'partial' },
    });
    expect(okResponse.status).toBe(204);
    const unknownResponse = await postTelemetry({
      event: 'dependency.install_completed',
      properties: { language: 'typescript', outcome: 'whoknows' },
    });
    expect(unknownResponse.status).toBe(204);
    const eventLines = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .filter((line) => line.includes('"dependency.install_completed"'));
    expect(eventLines.length).toBeGreaterThanOrEqual(2);
    expect(
      eventLines.find((line) => line.includes('"outcome":"partial"'))
    ).toBeDefined();
    expect(
      eventLines.find((line) => line.includes('"whoknows"'))
    ).toBeUndefined();
    consoleSpy.mockRestore();
  });

  it('dependency.install_failed_reason accepts closed-enum reason, drops unknown', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const okResponse = await postTelemetry({
      event: 'dependency.install_failed_reason',
      properties: { language: 'javascript', reason: 'exit-nonzero' },
    });
    expect(okResponse.status).toBe(204);
    const unknownResponse = await postTelemetry({
      event: 'dependency.install_failed_reason',
      properties: { language: 'javascript', reason: 'gremlins' },
    });
    expect(unknownResponse.status).toBe(204);
    const eventLines = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .filter((line) => line.includes('"dependency.install_failed_reason"'));
    expect(eventLines.length).toBeGreaterThanOrEqual(2);
    expect(
      eventLines.find((line) => line.includes('"reason":"exit-nonzero"'))
    ).toBeDefined();
    expect(
      eventLines.find((line) => line.includes('"gremlins"'))
    ).toBeUndefined();
    consoleSpy.mockRestore();
  });

  it('dependency.install_failed_reason accepts the unsupported-wheel reason ', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const okResponse = await postTelemetry({
      event: 'dependency.install_failed_reason',
      properties: { language: 'python', reason: 'unsupported-wheel' },
    });
    expect(okResponse.status).toBe(204);
    const eventLines = consoleSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .filter((line) => line.includes('"dependency.install_failed_reason"'));
    const line = eventLines.find((entry) =>
      entry.includes('"reason":"unsupported-wheel"')
    );
    expect(line).toBeDefined();
    // Reviewer fix — parse the structured log line and assert both
    // `language` and `reason` round-trip through the redactor, not
    // just that the substring `"reason":"unsupported-wheel"` is
    // present. A future regression that silently strips the
    // `language` property would slip past a substring check.
    expect(JSON.parse(line!)).toMatchObject({
      event: 'telemetry.event',
      eventName: 'dependency.install_failed_reason',
      properties: {
        language: 'python',
        reason: 'unsupported-wheel',
      },
    });
    consoleSpy.mockRestore();
  });
});

describe('ipBucket — privacy guard', () => {
  it('truncates the last IPv4 octet', () => {
    expect(ipBucket('203.0.113.42')).toBe('203.0.113.*');
  });

  it('truncates IPv6 to the first three hextets', () => {
    expect(ipBucket('2001:db8:abcd:0012:0:0:0:1')).toBe('2001:db8:abcd::*');
  });

  it('returns `unknown` for malformed input', () => {
    expect(ipBucket('garbage')).toBe('unknown');
    expect(ipBucket('')).toBe('unknown');
    expect(ipBucket('unknown')).toBe('unknown');
  });
});
