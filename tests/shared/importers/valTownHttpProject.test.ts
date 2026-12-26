import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseProjectTemplate } from '../../../src/shared/projectTemplate';
import { buildValTownHttpProjectPlan } from '../../../src/shared/importers/valTownHttpProject';
import {
  VAL_TOWN_MAX_VALS,
  valTownImporterAdapter,
  type ValTownImporterPreview,
} from '../../../src/shared/importers/valTownImporter';

function previewValTown(payload: unknown): ValTownImporterPreview {
  const outcome = valTownImporterAdapter.preview(JSON.stringify(payload));
  if (!outcome.ok) {
    throw new Error(`Expected valid Val Town preview, got ${outcome.reason}`);
  }
  return outcome.preview;
}

const hasDeno = (() => {
  try {
    execFileSync('deno', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

async function allocateFreeLoopbackPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string' || address.port < 1024) {
        server.close(() => reject(new Error('Failed to allocate loopback port >= 1024')));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

async function runLiveDenoTaskTest(
  preview: ValTownImporterPreview,
  expectedBodySubstring: string
): Promise<void> {
  const plan = buildValTownHttpProjectPlan(preview);
  expect(plan).not.toBeNull();
  expect(plan!.needsLoopbackHostEdit).toBe(false);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lingua-val-town-deno-'));
  const port = await allocateFreeLoopbackPort();
  let child: ReturnType<typeof spawn> | null = null;
  const stderrChunks: string[] = [];

  try {
    for (const file of plan!.template.files) {
      const target = path.join(tmpDir, file.relPath);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, file.content, 'utf8');
    }

    child = spawn('deno', ['task', 'start'], {
      cwd: tmpDir,
      env: { ...process.env, PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk.toString('utf8'));
    });

    const deadline = Date.now() + 15_000;
    let lastError: unknown = null;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(
          `deno task start exited early with code ${child.exitCode}: ${stderrChunks.join('')}`
        );
      }
      try {
        const response = await fetch(`http://127.0.0.1:${port}/`);
        const body = await response.text();
        expect(response.status).toBe(200);
        expect(body).toContain(expectedBodySubstring);
        return;
      } catch (err) {
        lastError = err;
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    }
    throw new Error(
      `Timed out waiting for Deno server on 127.0.0.1:${port}: ${String(lastError)} | stderr=${stderrChunks.join('')}`
    );
  } finally {
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child?.kill('SIGKILL');
          resolve();
        }, 2_000);
        child?.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

describe('buildValTownHttpProjectPlan', () => {
  it('returns null for non-HTTP vals and helper-only files inheriting http without default export or Deno.serve', () => {
    const scriptPreview = previewValTown({
      id: 'v_script',
      name: 'plainScript',
      type: 'script',
      author: { username: 'alice' },
      code: 'console.log(1 + 1);',
    });
    expect(buildValTownHttpProjectPlan(scriptPreview)).toBeNull();

    const helperOnlyPreview = previewValTown({
      id: 'v_helpers',
      name: 'helperPack',
      type: 'http',
      privacy: 'public',
      links: { self: 'https://api.val.town/v2/vals/v_helpers' },
      files: [
        { path: 'lib/math.ts', content: 'export const add = (a: number, b: number) => a + b;' },
        { path: 'lib/text.ts', content: 'export const upper = (s: string) => s.toUpperCase();' },
      ],
    });
    expect(buildValTownHttpProjectPlan(helperOnlyPreview)).toBeNull();
  });

  it('prefers explicit HTTP handler signatures over untyped default-export helpers in multi-file vals', () => {
    const preview = previewValTown({
      id: 'v_tie',
      name: 'apiApp',
      type: 'http',
      privacy: 'public',
      links: { self: 'https://api.val.town/v2/vals/v_tie' },
      files: [
        { path: 'lib/db.ts', content: 'const db = { ok: true }; export default db;' },
        {
          path: 'index.ts',
          content:
            'import db from "./lib/db.ts"; export default function(req: Request) { return Response.json({ url: req.url, db }); }',
        },
      ],
    });

    const plan = buildValTownHttpProjectPlan(preview);
    expect(plan).not.toBeNull();
    const wrapper = plan!.template.files.find((f) => f.relPath === 'src/main.ts');
    expect(wrapper?.content).toContain('import valModule from "./index.ts";');
    expect(plan!.template.files.map((f) => f.relPath)).toContain('src/lib/db.ts');
    expect(plan!.template.files.map((f) => f.relPath)).toContain('src/index.ts');
    expect(plan!.skippedHttpValCount).toBe(1);
  });

  it('builds valid least-privilege plans for TS, plain JS (zero TS syntax), and TSX vals without SPDX on user code', () => {
    const jsPreview = previewValTown({
      source: 'val-town',
      name: 'jsApp',
      type: 'http',
      env: { API_KEY: 'live-secret' },
      files: [
        {
          path: 'handler.js',
          type: 'http',
          content:
            'export default function (req) { return Response.json({ key: Boolean(Deno.env.get("API_KEY")), path: new URL(req.url).pathname }); }',
        },
      ],
    });
    const jsPlan = buildValTownHttpProjectPlan(jsPreview);
    expect(jsPlan).not.toBeNull();
    expect(parseProjectTemplate(jsPlan!.template).ok).toBe(true);
    expect(jsPlan!.template.language).toBe('javascript');
    expect(jsPlan!.template.entryFile).toBe('src/main.js');
    const jsWrapper = jsPlan!.template.files.find((f) => f.relPath === 'src/main.js')!.content;
    expect(jsWrapper).not.toMatch(
      /:\s*(?:Request|Response|unknown|string|number|FetchHandler)\b|type\s+FetchHandler\b|\bas\s+FetchHandler\b/u
    );
    const userJs = jsPlan!.template.files.find((f) => f.relPath === 'src/handler.js')!.content;
    expect(userJs).not.toContain('SPDX-License-Identifier');
    expect(userJs).not.toContain('Val Town env placeholders');
    const denoJsonc = jsPlan!.template.files.find((f) => f.relPath === 'deno.jsonc')!.content;
    expect(denoJsonc).toContain(
      '"start": "deno run --allow-net=127.0.0.1 --allow-env=PORT,API_KEY src/main.js"'
    );

    const tsxPreview = previewValTown({
      id: 'v_tsx',
      name: 'jsxApp',
      type: 'http',
      privacy: 'public',
      links: { self: 'https://api.val.town/v2/vals/v_tsx' },
      files: [
        {
          path: 'api/index.tsx',
          type: 'http',
          content:
            'import { msg } from "./lib/x.ts"; export default (req: Request) => new Response(msg + req.url);',
        },
        { path: 'api/lib/x.ts', content: 'export const msg = "hi ";' },
      ],
    });
    const tsxPlan = buildValTownHttpProjectPlan(tsxPreview);
    expect(tsxPlan).not.toBeNull();
    expect(tsxPlan!.template.files.map((f) => f.relPath)).toContain('src/api/index.tsx');
    expect(tsxPlan!.template.files.map((f) => f.relPath)).toContain('src/api/lib/x.ts');
    const tsxWrapper = tsxPlan!.template.files.find((f) => f.relPath === 'src/main.ts')!.content;
    expect(tsxWrapper).toContain('import valModule from "./api/index.tsx";');

    const pragmaPreview = previewValTown({
      id: 'v_pragma',
      name: 'widget',
      type: 'http',
      author: { username: 'alice' },
      code: '/** @jsxImportSource https://esm.sh/react */\nexport default (req: Request) => new Response(req.url);',
    });
    const pragmaPlan = buildValTownHttpProjectPlan(pragmaPreview);
    expect(pragmaPlan).not.toBeNull();
    expect(pragmaPlan!.template.files.map((f) => f.relPath)).toContain('src/widget.tsx');
  });

  it('falls back to src/lingua-main.ts on case-insensitive src/main.ts collision', () => {
    const preview = previewValTown({
      source: 'val-town',
      name: 'collision',
      type: 'http',
      files: [
        {
          path: 'Main.ts',
          type: 'http',
          content: 'export default (req: Request) => new Response(req.url);',
        },
      ],
    });
    const plan = buildValTownHttpProjectPlan(preview);
    expect(plan).not.toBeNull();
    expect(plan!.template.entryFile).toBe('src/lingua-main.ts');
    expect(plan!.template.files.map((f) => f.relPath)).toContain('src/Main.ts');
    expect(plan!.template.files.map((f) => f.relPath)).toContain('src/lingua-main.ts');
  });

  it('scopes files and --allow-env to one sourceRecordIndex and reports skipped HTTP vals and omitted files', () => {
    const manyFiles = Array.from({ length: VAL_TOWN_MAX_VALS + 2 }, (_, idx) => ({
      path: idx === 0 ? 'index.ts' : `mod_${idx}.ts`,
      content:
        idx === 0
          ? 'export default (req: Request) => new Response(Deno.env.get("PRIMARY_KEY") ?? req.url);'
          : `export const n${idx} = ${idx};`,
    }));

    const preview = previewValTown({
      data: [
        {
          id: 'v_1',
          name: 'firstApi',
          type: 'http',
          author: { username: 'alice' },
          env: { PRIMARY_KEY: 'secret-1' },
          files: [...manyFiles.slice(0, 2), { path: 'notes.md', content: '# omitted markdown' }],
        },
        {
          id: 'v_2',
          name: 'secondApi',
          type: 'http',
          author: { username: 'alice' },
          env: { OTHER_RECORD_KEY: 'secret-2' },
          code: 'export default (req: Request) => new Response(Deno.env.get("OTHER_RECORD_KEY") ?? req.url);',
        },
      ],
    });

    const plan = buildValTownHttpProjectPlan(preview);
    expect(plan).not.toBeNull();
    expect(plan!.skippedHttpValCount).toBe(1);
    expect(plan!.omittedFileCount).toBe(1);
    const denoJsonc = plan!.template.files.find((f) => f.relPath === 'deno.jsonc')!.content;
    expect(denoJsonc).toContain('--allow-env=PORT,PRIMARY_KEY');
    expect(denoJsonc).not.toContain('OTHER_RECORD_KEY');
    expect(plan!.template.files.map((f) => f.relPath)).not.toContain('src/secondApi.ts');
    const readme = plan!.template.files.find((f) => f.relPath === 'README.md')!.content;
    expect(readme).toContain('notes.md');
    expect(readme).toContain('1 additional HTTP candidate');
  });

  it('requires an explicit hostname: 127.0.0.1 in Deno.serve options before clearing needsLoopbackHostEdit', () => {
    const needsEditCases = [
      'Deno.serve(() => new Response("ok"));',
      'Deno.serve({ hostname: "localhost", port: 8000 }, () => new Response("ok"));',
      'const u = fetch("http://127.0.0.1:3000"); Deno.serve(() => new Response(String(u)));',
      '// Deno.serve({ hostname: "127.0.0.1" }, () => new Response("ok"))\nDeno.serve(() => new Response("ok"));',
    ];
    for (const code of needsEditCases) {
      const plan = buildValTownHttpProjectPlan(
        previewValTown({
          id: 'v_self',
          name: 'server',
          type: 'http',
          author: { username: 'alice' },
          code,
        })
      );
      expect(plan).not.toBeNull();
      expect(plan!.needsLoopbackHostEdit, code).toBe(true);
      expect(plan!.template.entryFile).toBe('src/server.ts');
      const readme = plan!.template.files.find((f) => f.relPath === 'README.md')!.content;
      expect(readme).toContain("hostname: '127.0.0.1'");
    }

    const explicitLoopbackPlan = buildValTownHttpProjectPlan(
      previewValTown({
        id: 'v_loopback',
        name: 'server',
        type: 'http',
        author: { username: 'alice' },
        code: 'Deno.serve({ hostname: "127.0.0.1", port: 8000 }, () => new Response("ok"));',
      })
    );
    expect(explicitLoopbackPlan).not.toBeNull();
    expect(explicitLoopbackPlan!.needsLoopbackHostEdit).toBe(false);
  });

  it('excludes string-literal env references from deno.jsonc --allow-env', () => {
    const plan = buildValTownHttpProjectPlan(
      previewValTown({
        id: 'v_str_env',
        name: 'docsServer',
        type: 'http',
        author: { username: 'alice' },
        code: `const help = "Set Deno.env.get('AWS_SECRET_ACCESS_KEY') or process.env.SECRET_B";
export default (req: Request) => new Response(help + req.url);`,
      })
    );
    expect(plan).not.toBeNull();
    const denoJsonc = plan!.template.files.find((f) => f.relPath === 'deno.jsonc')!.content;
    expect(denoJsonc).toContain('--allow-env=PORT ');
    expect(denoJsonc).not.toContain('AWS_SECRET_ACCESS_KEY');
    expect(denoJsonc).not.toContain('SECRET_B');
  });

  it('prevents file-vs-directory path collisions for wrappers and user files', () => {
    const assertNoAncestorCollisions = (relPaths: ReadonlyArray<string>): void => {
      const lowerPaths = relPaths.map((p) => p.toLowerCase());
      for (let i = 0; i < lowerPaths.length; i += 1) {
        for (let j = 0; j < lowerPaths.length; j += 1) {
          if (i === j) continue;
          expect(lowerPaths[j]).not.toBe(lowerPaths[i]);
          expect(lowerPaths[j]!.startsWith(`${lowerPaths[i]!}/`)).toBe(false);
        }
      }
    };

    // Wrapper src/main.ts collides with directory src/main.ts/sub.ts
    const wrapperDirPlan = buildValTownHttpProjectPlan(
      previewValTown({
        source: 'val-town',
        name: 'wrapperDirCollision',
        type: 'http',
        files: [
          {
            path: 'handler.ts',
            type: 'http',
            content: 'export default (req: Request) => new Response(req.url);',
          },
          { path: 'main.ts/sub.ts', content: 'export const sub = 1;' },
        ],
      })
    );
    expect(wrapperDirPlan).not.toBeNull();
    expect(parseProjectTemplate(wrapperDirPlan!.template).ok).toBe(true);
    expect(wrapperDirPlan!.template.entryFile).toBe('src/lingua-main.ts');
    const wrapperDirPaths = wrapperDirPlan!.template.files.map((f) => f.relPath);
    expect(wrapperDirPaths).toContain('src/lingua-main.ts');
    expect(wrapperDirPaths).toContain('src/handler.ts');
    expect(wrapperDirPaths).toContain('src/main.ts/sub.ts');
    assertNoAncestorCollisions(wrapperDirPaths);

    // User file index.ts collides with directory index.ts/sub.ts (both orders)
    for (const files of [
      [
        {
          path: 'index.ts',
          type: 'http',
          content: 'export default (req: Request) => new Response(req.url);',
        },
        { path: 'index.ts/sub.ts', content: 'export const sub = 1;' },
      ],
      [
        { path: 'index.ts/sub.ts', content: 'export const sub = 1;' },
        {
          path: 'index.ts',
          type: 'http',
          content: 'export default (req: Request) => new Response(req.url);',
        },
      ],
    ]) {
      const userDirPlan = buildValTownHttpProjectPlan(
        previewValTown({
          source: 'val-town',
          name: 'userDirCollision',
          type: 'http',
          files,
        })
      );
      expect(userDirPlan).not.toBeNull();
      expect(parseProjectTemplate(userDirPlan!.template).ok).toBe(true);
      const userDirPaths = userDirPlan!.template.files.map((f) => f.relPath);
      expect(userDirPaths).toContain('src/index.ts');
      expect(userDirPaths).not.toContain('src/index.ts/sub.ts');
      expect(userDirPlan!.omittedFileCount).toBe(1);
      const readme = userDirPlan!.template.files.find((f) => f.relPath === 'README.md')!.content;
      expect(readme).toContain('index.ts/sub.ts');
      assertNoAncestorCollisions(userDirPaths);
    }
  });

  it('produces Windows-safe, non-overwriting scaffold paths for reserved device names and trailing dots', () => {
    const plan = buildValTownHttpProjectPlan(
      previewValTown({
        source: 'val-town',
        name: 'winScaffold',
        type: 'http',
        files: [
          {
            path: 'CON.ts',
            type: 'http',
            content: 'export default (req: Request) => new Response(req.url);',
          },
          { path: 'dir./helper.ts', content: 'export const a = 1;' },
          { path: 'dir/helper.ts', content: 'export const b = 2;' },
          { path: 'aux/NUL.js', content: 'export const c = 3;' },
        ],
      })
    );
    expect(plan).not.toBeNull();
    expect(parseProjectTemplate(plan!.template).ok).toBe(true);
    const relPaths = plan!.template.files.map((f) => f.relPath);
    expect(relPaths).toContain('src/_CON.ts');
    expect(relPaths).toContain('src/dir/helper.ts');
    expect(relPaths).toContain('src/dir/helper-2.ts');
    expect(relPaths).toContain('src/_aux/_NUL.js');
    const reservedPattern = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
    for (const relPath of relPaths) {
      for (const seg of relPath.split('/')) {
        expect(seg).not.toMatch(/[. ]$/u);
        expect(seg).not.toMatch(reservedPattern);
      }
    }
    const lowerSet = new Set(relPaths.map((p) => p.toLowerCase()));
    expect(lowerSet.size).toBe(relPaths.length);
  });

  it.skipIf(!hasDeno)(
    'serves live HTTP 200 via deno task start for TS default export, JS default export, { fetch } object, and loopback self-serving val',
    async () => {
      // (a) TS default-export function val
      await runLiveDenoTaskTest(
        previewValTown({
          id: 'v_live_ts',
          name: 'helloTs',
          type: 'http',
          author: { username: 'alice' },
          code: 'export default function (req: Request): Response { return Response.json({ kind: "ts-fn", path: new URL(req.url).pathname }); }',
        }),
        '"kind":"ts-fn"'
      );

      // (b) JS default-export function val (src/main.js with zero TS annotations)
      await runLiveDenoTaskTest(
        previewValTown({
          source: 'val-town',
          name: 'helloJs',
          type: 'http',
          files: [
            {
              path: 'hello.js',
              type: 'http',
              content:
                'export default function (req) { return Response.json({ kind: "js-fn", path: new URL(req.url).pathname }); }',
            },
          ],
        }),
        '"kind":"js-fn"'
      );

      // (c) { fetch } object default-export val
      await runLiveDenoTaskTest(
        previewValTown({
          id: 'v_live_obj',
          name: 'honoLike',
          type: 'http',
          author: { username: 'alice' },
          code: 'export default { label: "fetch-obj", fetch(req: Request) { return Response.json({ kind: this.label, path: new URL(req.url).pathname }); } };',
        }),
        '"kind":"fetch-obj"'
      );

      // (d) self-serving val with explicit loopback hostname + PORT
      await runLiveDenoTaskTest(
        previewValTown({
          id: 'v_live_self',
          name: 'selfServe',
          type: 'http',
          author: { username: 'alice' },
          code: 'Deno.serve({ hostname: "127.0.0.1", port: Number(Deno.env.get("PORT") ?? "8000") }, () => Response.json({ kind: "self-serve" }));',
        }),
        '"kind":"self-serve"'
      );
    },
    45_000
  );
});
