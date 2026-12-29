/**
 * Dep-modernization-sweep guard — fails CI if any direct devDep is
 * more than ONE major behind the latest published version on npm.
 * Catches the "outdated pile-up" that prompted the 2026-05-17 sweep.
 *
 * Gated behind LINGUA_CHECK_FRESHNESS=1 because:
 *   - npm view is a network call (flake-prone in CI on cold runners)
 *   - the guard is intended for periodic maintenance checks, not
 *     every PR. Run via:
 *       LINGUA_CHECK_FRESHNESS=1 pnpm test -- --run tests/build/depFreshness.test.ts
 *
 * Hold-back exemptions live in HELD_BACK below — packages with a
 * documented reason to stay on a previous major (record the
 * justification in the entry).
 */

import { execFile, execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';

interface PackageJson {
  devDependencies?: Record<string, string>;
  dependencies?: Record<string, string>;
  overrides?: Record<string, unknown>;
}

const execFileAsync = promisify(execFile);
const ROOT = resolve(__dirname, '../..');
const PACKAGE_JSON_PATH = resolve(ROOT, 'package.json');
const PNPM_LOCK_PATH = resolve(ROOT, 'pnpm-lock.yaml');
const PNPM_WORKSPACE_PATH = resolve(ROOT, 'pnpm-workspace.yaml');
const WEBSITE_PACKAGE_JSON_PATH = resolve(ROOT, 'website/package.json');
const WEBSITE_PACKAGE_LOCK_PATH = resolve(ROOT, 'website/package-lock.json');

// Documented hold-backs: package -> reason. When you add an entry,
// make the reason specific
// enough that the next sweep reviewer sees the why.
const HELD_BACK: Record<string, string> = {
  pyodide:
    'npm latest jumped from 0.29.x to the 314.x line; Lingua self-hosts the 0.29 runtime files and the worker bootstrap targets them, so moving is a runtime migration, not a version bump.',
};

function caretMajor(spec: string | undefined): number | null {
  if (!spec) return null;
  // Strip leading caret/tilde/range modifiers, take the major.
  const match = spec.match(/(\d+)\./);
  return match ? Number.parseInt(match[1]!, 10) : null;
}

async function latestMajor(pkg: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync('npm', ['view', pkg, 'version'], { encoding: 'utf-8' });
    return caretMajor(stdout.trim());
  } catch {
    // Network blip → don't fail the test; just skip the pin.
    return null;
  }
}

describe('dependency override hygiene', () => {
  it('explicitly denies the unused Squirrel installer script on clean CI installs', () => {
    const workspace = load(readFileSync(PNPM_WORKSPACE_PATH, 'utf-8')) as {
      allowBuilds: Record<string, boolean>;
    };
    expect(workspace.allowBuilds['electron-winstaller']).toBe(false);
  });

  it.each(['js-yaml/package.json', 'electron-updater/package.json'])(
    'counts empty merge sources against the YAML budget through %s', owner => {
      const rootRequire = createRequire(PACKAGE_JSON_PATH);
      const ownerRequire = createRequire(rootRequire.resolve(owner));
      const yaml = ownerRequire('js-yaml') as {
        load: (source: string, options: { maxTotalMergeKeys: number }) => unknown;
      };
      // A tiny deterministic budget avoids a timing-sensitive denial-of-service
      // fixture: three empty mappings must consume three units, not zero.
      expect(() => yaml.load(
        'base: &base {}\nresult: { <<: [*base, *base, *base] }',
        { maxTotalMergeKeys: 2 }
      )).toThrow(/maxTotalMergeKeys/);
      // Ordinary updater-style YAML and an in-budget merge remain compatible.
      expect(yaml.load(
        'base: &base { version: 1.4.1 }\nresult: { <<: *base }',
        { maxTotalMergeKeys: 2 }
      )).toEqual({ base: { version: '1.4.1' }, result: { version: '1.4.1' } });
    }
  );

  it('keeps any YAML parser in the independently locked website patched', () => {
    const websiteLock = JSON.parse(readFileSync(WEBSITE_PACKAGE_LOCK_PATH, 'utf-8')) as {
      packages: Record<string, { version?: string }>;
    };
    expect(websiteLock.packages['node_modules/astro']).toBeDefined();
    const versions = Object.entries(websiteLock.packages)
      .filter(([name]) => name.endsWith('node_modules/js-yaml'))
      .map(([, pkg]) => pkg.version);
    for (const version of versions) {
      const match = /^4\.(\d+)\.(\d+)$/u.exec(version ?? '');
      expect(match, `Unexpected js-yaml version: ${version}`).not.toBeNull();
      const minor = Number(match![1]);
      const patch = Number(match![2]);
      expect(minor > 3 || (minor === 3 && patch >= 2), `Unpatched js-yaml: ${version}`).toBe(true);
    }
  });

  it('does not decode nested host escapes into a live destination in packaging tooling', () => {
    const rootRequire = createRequire(PACKAGE_JSON_PATH);
    const builderRequire = createRequire(rootRequire.resolve('app-builder-lib/package.json'));
    const ajvRequire = createRequire(builderRequire.resolve('ajv/package.json'));
    const uri = ajvRequire('fast-uri') as { normalize: (value: string) => string };
    const encoded = 'http://%256c%256f%2563%2561%256c%2568%256f%2573%2574/';
    expect(uri.normalize(encoded)).not.toBe('http://localhost/');
    expect(uri.normalize('https://example.com/path')).toBe('https://example.com/path');
  });

  it('keeps shared npm overrides aligned with pnpm and direct dependency specs', () => {
    const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, 'utf-8')) as PackageJson;
    const direct = { ...pkg.devDependencies, ...pkg.dependencies };
    const workspace = load(readFileSync(PNPM_WORKSPACE_PATH, 'utf-8')) as {
      overrides: Record<string, string>;
    };
    for (const [name, spec] of Object.entries(pkg.overrides ?? {})) {
      expect(typeof spec, name).toBe('string');
      const resolved = String(spec).startsWith('$') ? direct[String(spec).slice(1)] : spec;
      const selector = name === 'dompurify' ? 'monaco-editor>dompurify' : name;
      expect(resolved, name).toBe(workspace.overrides[selector]);
      if (direct[name]) expect(resolved, `npm direct override: ${name}`).toBe(direct[name]);
    }
  });

  it('lets npm load the declared undici override without EOVERRIDE', () => {
    const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, 'utf-8')) as PackageJson;
    const lock = load(readFileSync(PNPM_LOCK_PATH, 'utf-8')) as {
      snapshots?: Record<string, unknown>;
    };
    // The override is a per-major selector, so the probe has to declare a
    // matching 7.x dependency: npm applies `undici@7` only to a spec inside
    // that major. Reading the bare `undici` key here would serialize to
    // `undefined`, drop out of the JSON, and leave the probe asserting
    // nothing about the selector this repo actually ships.
    const selector = 'undici@7';
    const overrideSpec = pkg.overrides?.[selector];
    expect(typeof overrideSpec, `${selector} override`).toBe('string');
    const installedVersion = Object.keys(lock.snapshots ?? {})
      .map(key => /^undici@(7\.[\d.]+)$/u.exec(key)?.[1])
      .find((version): version is string => version !== undefined);
    expect(installedVersion, 'lockfile carries no undici 7.x').toBeDefined();
    const cwd = mkdtempSync(resolve(tmpdir(), 'lingua-npm-override-'));
    try {
      // A minimal installed tree exercises npm's real override resolver offline.
      // No registry access, lifecycle scripts, or global npm configuration writes.
      writeFileSync(
        resolve(cwd, 'package.json'),
        JSON.stringify({
          name: 'override-probe',
          version: '1.0.0',
          private: true,
          devDependencies: { undici: overrideSpec },
          overrides: { [selector]: overrideSpec },
        })
      );
      mkdirSync(resolve(cwd, 'node_modules/undici'), { recursive: true });
      writeFileSync(
        resolve(cwd, 'node_modules/undici/package.json'),
        JSON.stringify({ name: 'undici', version: installedVersion })
      );
      const output = execFileSync(
        process.platform === 'win32' ? 'npm.cmd' : 'npm',
        ['ls', '--depth=0', '--json', '--offline'],
        {
          cwd,
          env: { ...process.env, npm_config_cache: resolve(cwd, '.npm-cache') },
          encoding: 'utf-8',
          timeout: 15_000,
          shell: process.platform === 'win32',
        }
      );
      expect(JSON.parse(output).dependencies.undici.version).toBe(installedVersion);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 20_000);

  it('dedupes Monaco to the patched root DOMPurify install', () => {
    const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, 'utf-8')) as PackageJson;

    // npm-style override kept for npm-compat + to document the intent.
    expect(pkg.overrides?.dompurify).toBe('$dompurify');
    // pnpm ignores npm's top-level `overrides` field AND its `$name`
    // self-reference, so the dompurify patch is restated as an explicit
    // parent>child override in pnpm-workspace.yaml. Without it Monaco
    // resolves its declared (older) dompurify — a security regression.
    const workspace = readFileSync(PNPM_WORKSPACE_PATH, 'utf-8');
    const rootSpec = pkg.dependencies?.dompurify ?? pkg.devDependencies?.dompurify;
    expect(rootSpec).toBeDefined();
    const pinned = /["']?monaco-editor>dompurify["']?:\s*["']([^"']+)["']/u.exec(workspace)?.[1];
    // Lockstep with the root range, so a bump cannot leave Monaco on an older line.
    expect(pinned).toBe(rootSpec);
    // The installed root dompurify is on the patched 3.4.x line.
    const rootDompurify = JSON.parse(
      readFileSync(resolve(ROOT, 'node_modules/dompurify/package.json'), 'utf-8')
    ) as { version?: string };
    expect(rootDompurify.version).toMatch(/^3\.(?:[4-9]|\d{2,})\./u);
    // Monaco still DECLARES an older 3.4.17 pin (proves the override is
    // load-bearing) …
    const monaco = JSON.parse(
      readFileSync(resolve(ROOT, 'node_modules/monaco-editor/package.json'), 'utf-8')
    ) as { dependencies?: Record<string, string> };
    expect(monaco.dependencies?.dompurify).toBe('3.4.17');
    // … but pnpm's override deduped it: no nested copy survives under
    // the hoisted node_modules tree, and Monaco's ESM domSanitize imports
    // the root dompurify package instead of its vendored copy.
    expect(
      existsSync(resolve(ROOT, 'node_modules/monaco-editor/node_modules/dompurify'))
    ).toBe(false);
    const domSanitize = readFileSync(
      resolve(ROOT, 'node_modules/monaco-editor/esm/vs/base/browser/domSanitize.js'),
      'utf-8'
    );
    expect(domSanitize).toContain("from 'dompurify'");
    expect(domSanitize).not.toContain('./dompurify/dompurify.js');
  });

  it('keeps the root graph free of the unused vulnerable Forge archive toolchain', () => {
    const lock = load(readFileSync(PNPM_LOCK_PATH, 'utf-8')) as {
      packages: Record<string, unknown>;
      snapshots: Record<string, unknown>;
    };
    for (const section of [lock.packages, lock.snapshots]) {
      const names = Object.keys(section);
      expect(names.some(name => name.startsWith('@electron-forge/'))).toBe(false);
      expect(names.some(name => name.startsWith('extract-zip@'))).toBe(false);
      expect(names.some(name => name.startsWith('yauzl@'))).toBe(false);
      expect(names.some(name => name.startsWith('@electron-internal/extract-zip@'))).toBe(true);
      const tar = names.filter(name => name.startsWith('tar@'));
      expect(tar.length).toBeGreaterThan(0);
      for (const name of tar) {
        const match = /^tar@8\.(\d+)\.(\d+)$/u.exec(name);
        expect(match, name).not.toBeNull();
        const [minor, patch] = [Number(match![1]), Number(match![2])];
        expect(minor > 1 || (minor === 1 && patch >= 7), name).toBe(true);
      }
      // Every glob 7 release is vulnerable; asar 4 and the optional Squirrel
      // peer keep the old line out of the packaging graph.
      for (const name of names.filter(n => n.startsWith('glob@'))) {
        expect(name, name).not.toMatch(/^glob@[1-7]\./u);
      }
      expect(
        names.some(name => name.startsWith('electron-winstaller@')),
        'electron-winstaller'
      ).toBe(false);
      for (const name of names.filter(n => n.startsWith('cross-spawn@'))) {
        expect(name, name).toMatch(/^cross-spawn@7\.(?:[1-9]|\d{2,})\./u);
      }
    }
  });

  it.each(['license-server', 'update-server'])(
    'keeps every sharp resolution patched in the independent %s lockfile', project => {
      const lock = load(readFileSync(resolve(ROOT, project, 'pnpm-lock.yaml'), 'utf-8')) as {
        packages: Record<string, unknown>;
        snapshots: Record<string, unknown>;
      };
      for (const section of [lock.packages, lock.snapshots]) {
        const sharp = Object.keys(section).filter(name => name.startsWith('sharp@'));
        expect(sharp.length).toBeGreaterThan(0);
        for (const name of sharp) {
          const match = /^sharp@0\.35\.(\d+)(?:\(|$)/u.exec(name);
          expect(match, name).not.toBeNull();
          expect(Number(match![1]), name).toBeGreaterThanOrEqual(4);
        }
      }
    }
  );

  it('keeps Astro icon tooling off vulnerable extract-zip', () => {
    const websitePackage = JSON.parse(
      readFileSync(WEBSITE_PACKAGE_JSON_PATH, 'utf-8')
    ) as PackageJson;
    expect(websitePackage.overrides?.['@iconify/tools']).toBe('^5.0.12');

    // astro-icon 1.x still declares @iconify/tools 4.x. The 5.x override is
    // load-bearing because 4.2.0 pulls extract-zip 2.0.1, which has no patched
    // release for GHSA-jmr9-qjv8-65gv. Keep the standalone npm lock aligned.
    const websiteLock = readFileSync(WEBSITE_PACKAGE_LOCK_PATH, 'utf-8');
    expect(websiteLock).toContain('node_modules/@iconify/tools');
    expect(websiteLock).toContain('tools-5.0.12.tgz');
    expect(websiteLock).not.toContain('node_modules/extract-zip');
  });
});

describe.skipIf(process.env.LINGUA_CHECK_FRESHNESS !== '1')(
  'dep freshness (LINGUA_CHECK_FRESHNESS=1)',
  () => {
    const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, 'utf-8')) as PackageJson;
    const direct = { ...(pkg.devDependencies ?? {}), ...(pkg.dependencies ?? {}) };

    it(
      'keeps every direct dep at most one major behind latest',
      { timeout: 120_000 },
      async () => {
        const stale: string[] = [];
        const queue = Object.entries(direct).filter(([name]) => !HELD_BACK[name]);
        // One registry call per dependency: eight at a time instead of ~120 in a row.
        const worker = async () => {
          for (let next = queue.shift(); next; next = queue.shift()) {
            const [name, spec] = next;
            const current = caretMajor(spec);
            const latest = await latestMajor(name);
            if (current === null || latest === null) continue;
            if (latest - current > 1) {
              stale.push(`${name}: ^${current}.x (latest ^${latest}.x)`);
            }
          }
        };
        await Promise.all(Array.from({ length: 8 }, worker));

        expect(
          stale.sort(),
          `Stale direct deps (>1 major behind):\n  ${stale.join('\n  ')}`
        ).toEqual([]);
      }
    );

    it('every held-back package has a documented reason', () => {
      for (const [name, reason] of Object.entries(HELD_BACK)) {
        expect(reason.length, `${name} hold-back reason is too short`).toBeGreaterThan(40);
      }
    });
  }
);

// Current security floors: independent locks do not inherit root overrides.
describe('undici advisory floors', () => {
  it.each(['', 'license-server', 'update-server'])(
    'keeps all %s undici resolutions patched',
    project => {
      const lock = load(readFileSync(resolve(ROOT, project, 'pnpm-lock.yaml'), 'utf8')) as {
        packages: Record<string, unknown>;
      };
      const versions = Object.keys(lock.packages).filter(key => /^undici@\d+\.\d+\.\d+$/.test(key));
      expect(versions.length).toBeGreaterThan(0);
      for (const key of versions) {
        const [major, minor, patch] = /^undici@(\d+)\.(\d+)\.(\d+)$/
          .exec(key)!
          .slice(1)
          .map(Number);
        const minimum =
          major === 6 ? [29, 1] : major === 7 ? [30, 1] : major === 8 ? [12, 2] : null;
        expect(minimum, `unreviewed undici major: ${key}`).not.toBeNull();
        expect(
          minor! > minimum![0]! || (minor === minimum![0] && patch! >= minimum![1]!),
          `unpatched ${project}/${key}`
        ).toBe(true);
      }
    }
  );
});

describe('hono and ws advisory floors', () => {
  it.each(['', 'license-server'])('keeps %s hono on 4.13.28 or newer', project => {
    const lock = load(readFileSync(resolve(ROOT, project, 'pnpm-lock.yaml'), 'utf8')) as {
      packages: Record<string, unknown>;
    };
    const versions = Object.keys(lock.packages).filter(key => /^hono@\d+\.\d+\.\d+/.test(key));
    expect(versions.length).toBeGreaterThan(0);
    for (const key of versions) {
      const match = /^hono@(\d+)\.(\d+)\.(\d+)(-[^()]+)?/.exec(key)!;
      const major = Number(match[1]);
      const minor = Number(match[2]);
      const patch = Number(match[3]);
      const isPrerelease = Boolean(match[4]);
      const atOrAbove =
        major > 4 ||
        (major === 4 && (minor > 13 || (minor === 13 && (patch > 28 || (patch === 28 && !isPrerelease)))));
      expect(atOrAbove, `unpatched ${project || 'root'}/${key}`).toBe(true);
    }
  });

  it.each(['', 'license-server', 'update-server'])('keeps %s ws on 8.23.0 or newer', project => {
    const lock = load(readFileSync(resolve(ROOT, project, 'pnpm-lock.yaml'), 'utf8')) as {
      packages: Record<string, unknown>;
    };
    const versions = Object.keys(lock.packages).filter(key => /^ws@\d+\.\d+\.\d+/.test(key));
    expect(versions.length).toBeGreaterThan(0);
    for (const key of versions) {
      const match = /^ws@(\d+)\.(\d+)\.(\d+)(-[^()]+)?/.exec(key)!;
      const major = Number(match[1]);
      const minor = Number(match[2]);
      const patch = Number(match[3]);
      const isPrerelease = Boolean(match[4]);
      const atOrAbove =
        major > 8 ||
        (major === 8 && (minor > 23 || (minor === 23 && (patch > 0 || (patch === 0 && !isPrerelease)))));
      expect(atOrAbove, `unpatched ${project || 'root'}/${key}`).toBe(true);
    }
  });
});

function isAtLeastStable(version: string, min: readonly [number, number, number]): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)(-[^()]+)?(?:\(|$)/u.exec(version);
  if (!match || match[4]) return false;
  const parsed = [Number(match[1]), Number(match[2]), Number(match[3])] as const;
  if (parsed[0] !== min[0]) return parsed[0] > min[0];
  if (parsed[1] !== min[1]) return parsed[1] > min[1];
  return parsed[2] >= min[2];
}

describe('electron-updater redirect and blockmap hardening', () => {
  it('locks electron-updater >= 6.8.12 with builder-util-runtime >= 9.7.1', () => {
    const lock = load(readFileSync(PNPM_LOCK_PATH, 'utf-8')) as {
      snapshots?: Record<string, { dependencies?: Record<string, string> }>;
    };
    const entries = Object.entries(lock.snapshots ?? {}).filter(([key]) =>
      key.startsWith('electron-updater@')
    );
    expect(entries.length).toBeGreaterThan(0);
    for (const [key, snapshot] of entries) {
      const updaterVersion = key.slice('electron-updater@'.length);
      expect(isAtLeastStable(updaterVersion, [6, 8, 12]), `stale ${key}`).toBe(true);
      const runtimeVersion = snapshot.dependencies?.['builder-util-runtime'] ?? '';
      expect(
        isAtLeastStable(runtimeVersion, [9, 7, 1]),
        `stale builder-util-runtime for ${key}: ${runtimeVersion}`
      ).toBe(true);
    }
  });

  it('validates cached NSIS blockmaps against the installed file size', async () => {
    const rootRequire = createRequire(PACKAGE_JSON_PATH);
    const appUpdater = rootRequire('electron-updater/out/AppUpdater.js') as {
      isBlockMapOfFile?: (blockMap: unknown, filePath: string) => Promise<boolean>;
    };
    expect(typeof appUpdater.isBlockMapOfFile).toBe('function');

    const cwd = mkdtempSync(resolve(tmpdir(), 'lingua-blockmap-'));
    try {
      const targetFile = resolve(cwd, 'installed.exe');
      writeFileSync(targetFile, Buffer.alloc(16, 0x41));
      const matching = {
        version: '2',
        files: [{ name: 'file', offset: 0, checksums: ['a'], sizes: [16] }],
      };
      const mismatched = {
        version: '2',
        files: [{ name: 'file', offset: 0, checksums: ['a'], sizes: [32] }],
      };
      expect(await appUpdater.isBlockMapOfFile!(matching, targetFile)).toBe(true);
      expect(await appUpdater.isBlockMapOfFile!(mismatched, targetFile)).toBe(false);
      expect(await appUpdater.isBlockMapOfFile!({}, targetFile)).toBe(false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('strips host and sensitive headers on cross-origin updater redirects', () => {
    const rootRequire = createRequire(PACKAGE_JSON_PATH);
    const updaterRequire = createRequire(rootRequire.resolve('electron-updater/package.json'));
    const { HttpExecutor } = updaterRequire('builder-util-runtime/out/httpExecutor.js') as {
      HttpExecutor: {
        prepareRedirectUrlOptions: (
          redirectUrl: string,
          options: {
            protocol: string;
            hostname: string;
            host?: string;
            port: number;
            path: string;
            headers: Record<string, string>;
          }
        ) => {
          hostname?: string;
          host?: string;
          headers?: Record<string, string | undefined>;
        };
      };
    };

    const next = HttpExecutor.prepareRedirectUrlOptions(
      'https://objects.githubusercontent.com/asset',
      {
        protocol: 'https:',
        hostname: 'github.com',
        host: 'github.com',
        port: 443,
        path: '/release',
        headers: {
          authorization: 'Bearer tok',
          'private-token': 'pt',
          'x-api-key': 'key',
          cookie: 'sid=1',
          accept: '*/*',
        },
      }
    );

    expect(next.hostname).toBe('objects.githubusercontent.com');
    expect(next.host).toBeUndefined();
    expect(next.headers?.accept).toBe('*/*');
    expect(next.headers?.authorization).toBeUndefined();
    expect(next.headers?.['private-token']).toBeUndefined();
    expect(next.headers?.['x-api-key']).toBeUndefined();
    expect(next.headers?.cookie).toBeUndefined();
  });

  it('rejects non-HTTP(S) redirect protocols and enforces the redirect hop cap', () => {
    const rootRequire = createRequire(PACKAGE_JSON_PATH);
    const { ElectronHttpExecutor } = rootRequire(
      'electron-updater/out/electronHttpExecutor.js'
    ) as {
      ElectronHttpExecutor: new () => {
        addRedirectHandlers: (
          request: EventEmitter & { abort: () => void },
          options: Record<string, unknown>,
          reject: (error: Error) => void,
          redirectCount: number,
          handler: (nextOptions: unknown) => void
        ) => void;
      };
    };

    const executor = new ElectronHttpExecutor();
    const baseOptions = {
      protocol: 'https:',
      hostname: 'github.com',
      host: 'github.com',
      port: 443,
      path: '/release',
      headers: { authorization: 'Bearer tok' },
    };

    const emitRedirect = (url: string, redirectCount: number) => {
      let aborted = false;
      const req = Object.assign(new EventEmitter(), {
        abort: () => {
          aborted = true;
        },
      });
      let rejected: Error | null = null;
      let handled = false;
      executor.addRedirectHandlers(
        req,
        baseOptions,
        (err) => {
          rejected = err;
        },
        redirectCount,
        () => {
          handled = true;
        }
      );
      req.emit('redirect', 302, 'GET', url);
      return { aborted, rejected: rejected as Error | null, handled };
    };

    const nonHttp = emitRedirect('file:///etc/passwd', 0);
    expect(nonHttp.aborted).toBe(true);
    expect(nonHttp.handled).toBe(false);
    expect(nonHttp.rejected).toBeInstanceOf(Error);
    expect(nonHttp.rejected?.message).toMatch(/protocol/i);

    const hopLimit = emitRedirect('https://objects.githubusercontent.com/asset', 10);
    expect(hopLimit.aborted).toBe(true);
    expect(hopLimit.handled).toBe(false);
    expect(hopLimit.rejected).toBeInstanceOf(Error);
  });
});
