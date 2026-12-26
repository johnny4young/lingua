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
        GOOD_ENV: 'secret1',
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

  it('emits granular desktop Deno permission warnings without false positives from comments, strings, or member calls', () => {
    const netPayload = JSON.stringify({
      id: 'v_net',
      name: 'fetcher',
      type: 'script',
      author: { username: 'alice' },
      code: `const res = await globalThis.fetch("https://example.com");
const ws = new WebSocket("wss://example.com");
const conn = await Deno.connect({ hostname: "example.com", port: 443 });
console.log(res, ws, conn);`,
    });
    const netOutcome = valTownImporterAdapter.preview(netPayload);
    expect(netOutcome.ok).toBe(true);
    if (!netOutcome.ok) return;
    expect(netOutcome.warnings).toContain('val-town-deno-net');
    expect(netOutcome.warnings).not.toContain('val-town-deno-env');
    expect(netOutcome.warnings).not.toContain('val-town-deno-serve');

    const cleanPayload = JSON.stringify({
      id: 'v_clean',
      name: 'pureHelper',
      type: 'script',
      author: { username: 'alice' },
      code: `// fetch("https://example.com") Deno.env.get("A") Deno.serve(() => new Response("ok"))
/* new WebSocket("wss://example.com") process.env.SECRET */
const docs = "fetch() Deno.env.get('A') Deno.serve()";
const client = { fetch: (u: string) => u };
export default function format(x: number) { return client.fetch(String(x) + docs); }`,
    });
    const cleanOutcome = valTownImporterAdapter.preview(cleanPayload);
    expect(cleanOutcome.ok).toBe(true);
    if (!cleanOutcome.ok) return;
    expect(cleanOutcome.preview.vals[0]!.kind).toBe('script');
    expect(cleanOutcome.preview.envPlaceholders).toEqual([]);
    expect(cleanOutcome.warnings).not.toContain('val-town-env-placeholders');
    expect(cleanOutcome.warnings).not.toContain('val-town-deno-net');
    expect(cleanOutcome.warnings).not.toContain('val-town-deno-env');
    expect(cleanOutcome.warnings).not.toContain('val-town-deno-serve');
    expect(cleanOutcome.warnings).not.toContain('val-town-esm-town-imports');
  });

  it('emits val-town-deno-env for Deno.env (including PORT and toObject) and process.env', () => {
    for (const code of [
      'console.log(Deno.env.get("PORT"));',
      'console.log(Deno.env.toObject());',
      'console.log(process.env.FOO);',
    ]) {
      const outcome = valTownImporterAdapter.preview(
        JSON.stringify({
          id: 'v_env',
          name: 'envReader',
          type: 'script',
          author: { username: 'alice' },
          code,
        })
      );
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.warnings).toContain('val-town-deno-env');
    }
  });

  it('detects HTTP handler variants and Deno.serve/listen while rejecting ordinary default exports', () => {
    const httpCases = [
      'Deno.serve(() => new Response("ok"));',
      'const l = Deno.listen({ port: 8000 }); console.log(l);',
      'export default async function handle(req: Request) { return new Response(req.url); }',
      'export default async (req: Request) => new Response(req.url);',
      'export default { fetch(req: Request) { return new Response(req.url); } };',
      'const app = { fetch: (r: Request) => new Response(r.url) }; export default app.fetch;',
    ];
    for (const code of httpCases) {
      const outcome = valTownImporterAdapter.preview(
        JSON.stringify({
          id: 'v_http',
          name: 'endpoint',
          privacy: 'public',
          author: { username: 'alice' },
          code,
        })
      );
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.preview.vals[0]!.kind).toBe('http');
      expect(outcome.warnings).toContain('val-town-deno-serve');
      // `{ fetch(req) {} }` method definition alone must not false-positive as outbound fetch()
      expect(outcome.warnings).not.toContain('val-town-deno-net');
    }
  });

  it('extracts sanitized esm.town imports across static, side-effect, re-export, and dynamic forms and emits both warnings for std/sqlite', () => {
    const payload = JSON.stringify({
      id: 'v_esm',
      name: 'esmVal',
      type: 'script',
      author: { username: 'alice' },
      code: `// import { ignored } from "https://esm.town/v/alice/commented"
import { sqlite } from "https://esm.town/v/std/sqlite";
import "https://www.esm.town/v/alice/sideEffect?v=2#top";
export { helper } from "https://user:pass@esm.town/v/alice/helper?token=secret#frag";
export async function run() {
  const dyn = await import("https://esm.town/v/alice/helper?dup=1");
  const str = "import x from 'https://esm.town/v/alice/inString'";
  await sqlite.execute("SELECT 1");
  return { dyn, str };
}`,
    });
    const outcome = valTownImporterAdapter.preview(payload);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.warnings).toContain('val-town-esm-town-imports');
    expect(outcome.warnings).toContain('val-town-cloud-binding');
    expect(outcome.preview.esmTownImports).toEqual([
      'https://esm.town/v/alice/helper',
      'https://esm.town/v/std/sqlite',
      'https://www.esm.town/v/alice/sideEffect',
    ]);
  });

  it('scans accurately past template literal expressions, regex literals, and JSX apostrophes', () => {
    const payload = JSON.stringify({
      id: 'v_scan',
      name: 'scannerEdge',
      type: 'http',
      author: { username: 'alice' },
      code: `/** @jsxImportSource https://esm.sh/react */
import { h } from "https://esm.town/v/alice/ui";
const urlRe = /https?:\\/\\//;
const quoteRe = /["']/g;
export default async function (req: Request) {
  const html = <p>Don't break scanning</p>;
  const info = \`status=\${await fetch("https://example.com")}\`;
  const key = Deno.env.get("API_KEY");
  return Response.json({ html, info, key, ok: urlRe.test(req.url), q: quoteRe.source, h });
}`,
    });
    const outcome = valTownImporterAdapter.preview(payload);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.warnings).toContain('val-town-deno-net');
    expect(outcome.warnings).toContain('val-town-deno-env');
    expect(outcome.warnings).toContain('val-town-deno-serve');
    expect(outcome.warnings).toContain('val-town-esm-town-imports');
    expect(outcome.preview.esmTownImports).toEqual(['https://esm.town/v/alice/ui']);
    expect(outcome.preview.vals[0]!.relativePath).toBe('scannerEdge.tsx');
  });

  it('preserves multi-file relativePath, rawCode, sourceRecordIndex, and omittedFilesByRecord', () => {
    const payload = JSON.stringify({
      id: 'val_multi_meta',
      name: 'appVal',
      type: 'http',
      privacy: 'public',
      links: { self: 'https://api.val.town/v2/vals/val_multi_meta' },
      env: { API_KEY: 'live-secret' },
      files: [
        {
          path: 'api/index.tsx',
          type: 'http',
          content: 'export default (req: Request) => new Response(Deno.env.get("API_KEY") ?? "");',
        },
        { path: 'lib/db.ts', content: 'export const x = 1;' },
        { path: 'README.md', content: '# docs' },
      ],
    });
    const outcome = valTownImporterAdapter.preview(payload);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.preview.vals.map((v) => v.relativePath)).toEqual(['api/index.tsx', 'lib/db.ts']);
    expect(outcome.preview.vals[0]!.rawCode).not.toContain('Val Town env placeholders');
    expect(outcome.preview.vals[0]!.code).toContain('Val Town env placeholders');
    expect(outcome.preview.vals[0]!.sourceRecordIndex).toBe(0);
    expect(outcome.preview.vals[0]!.hasExplicitFileHttpType).toBe(true);
    expect(outcome.preview.vals[1]!.hasExplicitFileHttpType).toBe(false);
    expect(outcome.preview.omittedFilesByRecord[0]).toEqual(['README.md']);
  });

  it('does not enter regex mode on same-line JSX closing tags or fragments', () => {
    const jsxOutcome = valTownImporterAdapter.preview(
      JSON.stringify({
        id: 'v_jsx_close',
        name: 'jsxClose',
        type: 'script',
        author: { username: 'alice' },
        code: `export async function render() {
  return <div><span>Hi</span>{Deno.env.get("API_KEY")}{await fetch("https://example.com")}</div>;
}`,
      })
    );
    expect(jsxOutcome.ok).toBe(true);
    if (!jsxOutcome.ok) return;
    expect(jsxOutcome.warnings).toContain('val-town-deno-env');
    expect(jsxOutcome.warnings).toContain('val-town-deno-net');
    expect(jsxOutcome.preview.envPlaceholders).toEqual(['API_KEY']);

    const serveAfterJsx = valTownImporterAdapter.preview(
      JSON.stringify({
        id: 'v_jsx_serve',
        name: 'jsxServe',
        privacy: 'public',
        author: { username: 'alice' },
        code: `const page = <div>Hello</div>; Deno.serve(() => new Response(String(page)));`,
      })
    );
    expect(serveAfterJsx.ok).toBe(true);
    if (!serveAfterJsx.ok) return;
    expect(serveAfterJsx.preview.vals[0]!.kind).toBe('http');
    expect(serveAfterJsx.preview.vals[0]!.usesDirectServe).toBe(true);
    expect(serveAfterJsx.warnings).toContain('val-town-deno-serve');

    const fragmentOutcome = valTownImporterAdapter.preview(
      JSON.stringify({
        id: 'v_jsx_frag',
        name: 'jsxFrag',
        type: 'script',
        author: { username: 'alice' },
        code: `const frag = <>Hi</>; console.log(Deno.env.get("FRAG_KEY"));`,
      })
    );
    expect(fragmentOutcome.ok).toBe(true);
    if (!fragmentOutcome.ok) return;
    expect(fragmentOutcome.warnings).toContain('val-town-deno-env');
    expect(fragmentOutcome.preview.envPlaceholders).toEqual(['FRAG_KEY']);

    const selfClosingOutcome = valTownImporterAdapter.preview(
      JSON.stringify({
        id: 'v_jsx_self_close',
        name: 'jsxSelfClose',
        author: { username: 'alice' },
        code: `const view = <div><Icon size={16} />{Deno.env.get("SELF_CLOSE_KEY")}{await fetch("https://example.com")}</div>;
const page = <Badge count={n} />; Deno.serve(() => new Response(String(page)));`,
      })
    );
    expect(selfClosingOutcome.ok).toBe(true);
    if (!selfClosingOutcome.ok) return;
    expect(selfClosingOutcome.warnings).toContain('val-town-deno-env');
    expect(selfClosingOutcome.warnings).toContain('val-town-deno-net');
    expect(selfClosingOutcome.warnings).toContain('val-town-deno-serve');
    expect(selfClosingOutcome.preview.envPlaceholders).toEqual(['SELF_CLOSE_KEY']);
    expect(selfClosingOutcome.preview.vals[0]?.kind).toBe('http');

    const spacedCloseOutcome = valTownImporterAdapter.preview(
      JSON.stringify({
        id: 'v_jsx_spaced_close',
        name: 'jsxSpacedClose',
        type: 'script',
        author: { username: 'alice' },
        code: `const el = <div>Hi< /div>; console.log(Deno.env.get("WS_CLOSE_KEY"));`,
      })
    );
    expect(spacedCloseOutcome.ok).toBe(true);
    if (!spacedCloseOutcome.ok) return;
    expect(spacedCloseOutcome.warnings).toContain('val-town-deno-env');
    expect(spacedCloseOutcome.preview.envPlaceholders).toEqual(['WS_CLOSE_KEY']);

    const regexAndCommentOutcome = valTownImporterAdapter.preview(
      JSON.stringify({
        id: 'v_jsx_regex_edges',
        name: 'jsxRegexEdges',
        type: 'script',
        author: { username: 'alice' },
        code: `html.replace(/>\\s+/g, ">"); const k1 = Deno.env.get("AFTER_GT_REGEX"); const u1 = "https://a.test";
const a = <Icon size={16} />// Deno.env.get("FAKE_COMMENT")
const b = <Icon size={16} />/* comment */ Deno.env.get("AFTER_BLOCK_COMMENT"); const u2 = "https://b.test";
if (n < /\\s+/.exec(s)!.index) { Deno.env.get("AFTER_LT_REGEX"); const u3 = "https://c.test"; }`,
      })
    );
    expect(regexAndCommentOutcome.ok).toBe(true);
    if (!regexAndCommentOutcome.ok) return;
    expect(regexAndCommentOutcome.warnings).toContain('val-town-deno-env');
    expect(regexAndCommentOutcome.preview.envPlaceholders).toEqual([
      'AFTER_BLOCK_COMMENT',
      'AFTER_GT_REGEX',
      'AFTER_LT_REGEX',
    ]);
  });

  it('ignores env references inside string, template, and regex literals while collecting real code refs', () => {
    const outcome = valTownImporterAdapter.preview(
      JSON.stringify({
        id: 'v_env_strings',
        name: 'envStrings',
        type: 'script',
        author: { username: 'alice' },
        code: `const help = "Deno.env.get('AWS_SECRET_ACCESS_KEY')";
const tmpl = \`process.env.FAKE_TMPL and \${Deno.env.get("INTERP_KEY")}\`;
const bracket = "process.env['FAKE_BRACKET']";
const re = /process.env.FAKE_REGEX/;
const real = Deno.env.get("REAL_KEY") ?? process.env.PROC_KEY ?? process.env["BRACKET_KEY"];
console.log(help, tmpl, bracket, re, real);`,
      })
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.preview.envPlaceholders).toEqual([
      'BRACKET_KEY',
      'INTERP_KEY',
      'PROC_KEY',
      'REAL_KEY',
    ]);
  });

  it('neutralizes Windows reserved device names and strips trailing dots/spaces before deduplication', () => {
    const outcome = valTownImporterAdapter.preview(
      JSON.stringify({
        source: 'val-town',
        name: 'winSafe',
        type: 'script',
        files: [
          { path: 'CON.ts', content: 'export const a = 1;' },
          { path: 'dir./helper.ts', content: 'export const b = 2;' },
          { path: 'dir/helper.ts', content: 'export const c = 3;' },
          { path: 'aux/NUL.js', content: 'export const d = 4;' },
        ],
      })
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const relPaths = outcome.preview.vals.map((v) => v.relativePath);
    expect(relPaths).toEqual(['_CON.ts', 'dir/helper.ts', 'dir/helper-2.ts', '_aux/_NUL.js']);
    const reservedPattern = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
    for (const val of outcome.preview.vals) {
      for (const seg of val.relativePath.split('/')) {
        expect(seg).not.toMatch(/[. ]$/u);
        expect(seg).not.toMatch(reservedPattern);
      }
      expect(val.filename).not.toMatch(/[. ]$/u);
      expect(val.filename).not.toMatch(reservedPattern);
    }
  });
});
