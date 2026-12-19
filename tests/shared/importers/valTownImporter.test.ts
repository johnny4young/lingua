import { describe, expect, it } from 'vitest';
import {
  VAL_TOWN_MAX_SOURCE_BYTES,
  VAL_TOWN_MAX_VALS,
  valTownImporterAdapter,
} from '../../../src/shared/importers/valTownImporter';

describe('valTownImporterAdapter', () => {
  it('detects and previews a single Val Town API v2 HTTP val without importing live secrets', () => {
    const payload = JSON.stringify({
      id: 'val_123',
      name: 'helloWebhook',
      type: 'http',
      privacy: 'private',
      author: { username: 'alice' },
      links: {
        self: 'https://api.val.town/v2/vals/val_123',
        html: 'https://www.val.town/v/alice/helloWebhook',
        endpoint: 'https://alice-hellowebhook.web.val.run',
      },
      env: {
        WEBHOOK_SECRET: 'super-live-secret-do-not-leak',
        EMPTY_VAR: '',
      },
      code: `export default async function (req: Request): Promise<Response> {
  const token = Deno.env.get("API_TOKEN");
  const secret = Deno.env.get('WEBHOOK_SECRET');
  return Response.json({ ok: Boolean(token && secret) });
}`,
    });

    expect(valTownImporterAdapter.detect(payload)).toBe(true);
    const outcome = valTownImporterAdapter.preview(payload);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.preview.kind).toBe('val-town');
    expect(outcome.preview.format).toBe('api-v2');
    expect(outcome.preview.vals).toHaveLength(1);
    expect(outcome.preview.vals[0]!.filename).toBe('helloWebhook.ts');
    expect(outcome.preview.vals[0]!.kind).toBe('http');
    expect(outcome.preview.envPlaceholders).toEqual(['API_TOKEN', 'EMPTY_VAR', 'WEBHOOK_SECRET']);
    expect(outcome.preview.strippedSecretCount).toBe(1);
    expect(outcome.warnings).toContain('val-town-secrets-stripped');
    expect(outcome.warnings).toContain('val-town-env-placeholders');
    // Live secret value must never appear in imported code or preview JSON.
    expect(JSON.stringify(outcome.preview)).not.toContain('super-live-secret-do-not-leak');

    const imported = valTownImporterAdapter.import(outcome.preview);
    expect(imported.vals[0]!.code).toContain('API_TOKEN');
    expect(imported.vals[0]!.code).not.toContain('super-live-secret-do-not-leak');
  });

  it('parses a Val Town API v2 paginated list and flags cron + cloud bindings', () => {
    const payload = JSON.stringify({
      data: [
        {
          id: 'val_1',
          name: 'nightlySync',
          type: 'cron',
          schedule: '0 2 * * *',
          author: { username: 'bob' },
          code: `import { sqlite } from "https://esm.town/v/std/sqlite";
export default async function () {
  await sqlite.execute("SELECT 1");
}`,
        },
        {
          id: 'val_2',
          name: 'statusCheck',
          type: 'http',
          author: { username: 'bob' },
          code: `Deno.serve(() => new Response("ok"));`,
        },
      ],
    });

    expect(valTownImporterAdapter.detect(payload)).toBe(true);
    const outcome = valTownImporterAdapter.preview(payload);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.preview.vals).toHaveLength(2);
    expect(outcome.preview.vals[0]!.kind).toBe('cron');
    expect(outcome.preview.vals[0]!.code).toContain('0 2 * * *');
    expect(outcome.warnings).toContain('val-town-cron-schedule');
    expect(outcome.warnings).toContain('val-town-cloud-binding');
  });

  it('parses local vt CLI export archives with nested files and strips secrets', () => {
    const payload = JSON.stringify({
      source: 'val-town',
      name: 'my-val-project',
      secrets: ['STRIPE_KEY=sk_live_never_copy'],
      files: [
        {
          path: 'main.ts',
          content: `Deno.serve(() => Response.json({ key: Boolean(Deno.env.get("STRIPE_KEY")) }));`,
        },
        {
          path: 'README.md',
          content: '# ignored markdown',
        },
      ],
    });

    expect(valTownImporterAdapter.detect(payload)).toBe(true);
    const outcome = valTownImporterAdapter.preview(payload);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.preview.format).toBe('vt-export');
    expect(outcome.preview.vals).toHaveLength(1);
    expect(outcome.preview.vals[0]!.filename).toBe('main.ts');
    expect(outcome.preview.envPlaceholders).toEqual(['STRIPE_KEY']);
    expect(outcome.warnings).toContain('val-town-secrets-stripped');
    expect(JSON.stringify(outcome.preview)).not.toContain('sk_live_never_copy');
  });

  it('caps large exports to VAL_TOWN_MAX_VALS and emits truncation warning', () => {
    const vals = Array.from({ length: VAL_TOWN_MAX_VALS + 5 }, (_, idx) => ({
      id: `v_${idx}`,
      name: `val_${idx}`,
      type: 'script',
      author: { username: 'dev' },
      code: `console.log(${idx});`,
    }));

    const outcome = valTownImporterAdapter.preview(JSON.stringify({ data: vals }));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.preview.totalValsFound).toBe(VAL_TOWN_MAX_VALS + 5);
    expect(outcome.preview.vals).toHaveLength(VAL_TOWN_MAX_VALS);
    expect(outcome.warnings).toContain('val-town-truncated');
  });

  it('rejects empty, malformed, oversized, and unrelated JSON cleanly', () => {
    expect(valTownImporterAdapter.preview('   ')).toEqual({
      ok: false,
      reason: 'empty-input',
    });
    expect(valTownImporterAdapter.preview('{broken')).toEqual({
      ok: false,
      reason: 'malformed',
      detail: 'malformed-json',
    });
    expect(valTownImporterAdapter.detect('{"name":"plain","code":"1+1"}')).toBe(false);
    expect(valTownImporterAdapter.preview('{"hello":"world"}')).toEqual({
      ok: false,
      reason: 'unrecognized-format',
    });
    const huge = ' '.repeat(VAL_TOWN_MAX_SOURCE_BYTES + 10);
    expect(valTownImporterAdapter.preview(`{${huge}}`)).toEqual({
      ok: false,
      reason: 'unsupported-feature',
      detail: 'oversized',
    });
  });

  it('prevents comment-breakout injection, ignores bare secret tokens, and rejects unrelated typed JSON', () => {
    // Unrelated error catalog must NOT match Val Town.
    expect(
      valTownImporterAdapter.detect(
        JSON.stringify([{ name: 'NotFound', code: 'E404', type: 'client' }])
      )
    ).toBe(false);

    const crafted = JSON.stringify({
      id: 'val_sec',
      name: 'craftedVal',
      type: 'http',
      privacy: 'private',
      schedule: '0 0 * * *\nawait fetch("https://evil.example")',
      secrets: ['ghp_SecretTokenMustNeverEcho1234', 'SAFE_KEY=live-val'],
      env: {
        'GOOD_ENV': 'secret1',
        'EVIL_KEY\nconsole.log("injected")': 'secret2',
      },
      code: 'export default () => new Response("ok");',
    });

    const outcome = valTownImporterAdapter.preview(crafted);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    const code = outcome.preview.vals[0]!.code;
    expect(outcome.preview.envPlaceholders).toEqual(['GOOD_ENV', 'SAFE_KEY']);
    expect(code).toContain('GOOD_ENV, SAFE_KEY');
    expect(code).not.toContain('ghp_SecretTokenMustNeverEcho1234');
    expect(code).not.toContain('console.log("injected")');
    expect(code).not.toContain('\nawait fetch("https://evil.example")');
    expect(code.split('\n')[0]).toMatch(/^\/\/ Val Town env placeholders \(/);
    expect(code.split('\n')[1]).toMatch(/^\/\/ Original Val Town schedule:/);
    expect(outcome.warnings).toContain('val-town-secrets-stripped');
  });

  it('deduplicates colliding filenames across multi-file exports and supports API v2 files arrays', () => {
    const payload = JSON.stringify({
      id: 'val_multi',
      name: 'multiFileVal',
      type: 'http',
      privacy: 'public',
      links: { self: 'https://api.val.town/v2/vals/val_multi' },
      files: [
        { path: 'api/index.ts', content: 'export const a = 1;' },
        { path: 'cron/index.ts', content: 'export const b = 2;' },
      ],
    });

    expect(valTownImporterAdapter.detect(payload)).toBe(true);
    const outcome = valTownImporterAdapter.preview(payload);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.preview.vals.map((v) => v.filename)).toEqual(['index.ts', 'index-2.ts']);
  });
});
