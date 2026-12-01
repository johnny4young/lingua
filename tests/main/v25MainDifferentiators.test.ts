import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGlobalQuickLauncherController } from '../../src/main/globalQuickLauncher';
import {
  buildScratchpadEsmImportArg,
  clearScratchpadPackagesCache,
  ensureScratchpadManifest,
  hasInstalledScratchpadPackage,
  installScratchpadPackages,
  listScratchpadPackages,
  resolveScratchpadPackagesDir,
} from '../../src/main/scratchpadPackages';

vi.mock('electron', () => ({
  app: {
    getPath: () => '/tmp/lingua-v25-test',
  },
}));

describe('createGlobalQuickLauncherController', () => {
  it('registers, triggers, handles OS conflicts, and unregisters cleanly on disable/dispose', () => {
    const registered = new Map<string, () => void>();
    let allowRegister = true;
    const backend = {
      register: vi.fn((acc: string, cb: () => void) => {
        if (!allowRegister) return false;
        registered.set(acc, cb);
        return true;
      }),
      unregister: vi.fn((acc: string) => {
        registered.delete(acc);
      }),
    };

    const controller = createGlobalQuickLauncherController(backend);
    expect(controller.getState()).toEqual({ ok: true, enabled: false, shortcut: null });

    const onTrigger = vi.fn();
    const enabled = controller.apply(
      { enabled: true, shortcut: 'CommandOrControl+Shift+Space' },
      onTrigger
    );
    expect(enabled).toEqual({
      ok: true,
      enabled: true,
      shortcut: 'CommandOrControl+Shift+Space',
    });

    registered.get('CommandOrControl+Shift+Space')?.();
    expect(onTrigger).toHaveBeenCalledTimes(1);

    const invalid = controller.apply({ enabled: true, shortcut: 'CommandOrControl+Q' }, onTrigger);
    expect(invalid.ok).toBe(false);
    expect(invalid.reason).toBe('invalid-shortcut');
    expect(registered.size).toBe(0);

    allowRegister = false;
    const conflict = controller.apply(
      { enabled: true, shortcut: 'CommandOrControl+Alt+L' },
      onTrigger
    );
    expect(conflict.ok).toBe(false);
    expect(conflict.reason).toBe('shortcut-conflict');

    allowRegister = true;
    controller.apply({ enabled: true, shortcut: 'CommandOrControl+Alt+L' }, onTrigger);
    expect(registered.has('CommandOrControl+Alt+L')).toBe(true);
    controller.dispose();
    expect(registered.size).toBe(0);
    expect(controller.getState().enabled).toBe(false);
  });
});

describe('scratchpad npm package cache', () => {
  const tempRoots: string[] = [];

  afterEach(async () => {
    for (const root of tempRoots.splice(0)) {
      await clearScratchpadPackagesCache(root);
    }
  });

  it('creates isolated package.json, installs with --ignore-scripts, lists, and clears cache', async () => {
    const userDataDir = mkdtempSync(path.join(tmpdir(), 'lingua-scratchpad-'));
    tempRoots.push(userDataDir);

    const cacheDir = resolveScratchpadPackagesDir(userDataDir)!;
    await ensureScratchpadManifest(cacheDir);
    const manifest = JSON.parse(await readFile(path.join(cacheDir, 'package.json'), 'utf-8'));
    expect(manifest.private).toBe(true);

    const spawnedCalls: Array<{ cmd: string; args: readonly string[] }> = [];
    const fakeSpawn = ((cmd: string, args: readonly string[]) => {
      spawnedCalls.push({ cmd, args });
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        kill: () => void;
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = vi.fn();

      // Simulate npm updating package.json and node_modules/dayjs.
      void (async () => {
        await mkdir(path.join(cacheDir, 'node_modules', 'dayjs'), { recursive: true });
        await writeFile(
          path.join(cacheDir, 'package.json'),
          JSON.stringify({ name: 'lingua-scratchpad-cache', private: true, dependencies: { dayjs: '^1.11.0' } }),
          'utf-8'
        );
        child.emit('close', 0);
      })();

      return child;
    }) as unknown as typeof import('node:child_process').spawn;

    const bad = await installScratchpadPackages(['--evil-flag'], { userDataDir, spawnImpl: fakeSpawn });
    expect(bad.ok).toBe(false);
    expect(spawnedCalls).toHaveLength(0);

    // One bad name rejects the batch, so the panel never marks it installed.
    const mixed = await installScratchpadPackages(['dayjs', 'bad;name'], { userDataDir, spawnImpl: fakeSpawn });
    expect(mixed).toMatchObject({ ok: false, reason: 'invalid-spec' });
    expect(spawnedCalls).toHaveLength(0);

    const installed = await installScratchpadPackages(['dayjs@1.11.0'], {
      userDataDir,
      spawnImpl: fakeSpawn,
    });
    expect(installed.ok).toBe(true);
    expect(installed.installed).toEqual(['dayjs']);
    expect(installed.packages).toEqual([{ name: 'dayjs', version: '^1.11.0' }]);
    expect(spawnedCalls[0]?.args).toContain('--ignore-scripts');
    expect(spawnedCalls[0]?.args).toContain('--no-audit');
    expect(spawnedCalls[0]?.args).toContain('--no-fund');

    expect(await hasInstalledScratchpadPackage('dayjs', userDataDir)).toBe(true);
    const listed = await listScratchpadPackages(userDataDir);
    expect(listed.packages).toEqual([{ name: 'dayjs', version: '^1.11.0' }]);

    await clearScratchpadPackagesCache(userDataDir);
    expect(await hasInstalledScratchpadPackage('dayjs', userDataDir)).toBe(false);
    expect((await listScratchpadPackages(userDataDir)).packages).toEqual([]);
  });

  it('serializes concurrent cache mutations so a second install waits for the first to finish', async () => {
    const userDataDir = mkdtempSync(path.join(tmpdir(), 'lingua-scratchpad-queue-'));
    tempRoots.push(userDataDir);
    const events: string[] = [];

    const makeDelayedSpawn = (label: string, delayMs: number) =>
      (() => {
        events.push(`start:${label}`);
        const child = new EventEmitter() as EventEmitter & {
          stdout: EventEmitter;
          stderr: EventEmitter;
          kill: () => void;
        };
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = vi.fn();
        setTimeout(() => {
          events.push(`end:${label}`);
          child.emit('close', 0);
        }, delayMs);
        return child;
      }) as unknown as typeof import('node:child_process').spawn;

    const first = installScratchpadPackages(['pkg-a'], {
      userDataDir,
      spawnImpl: makeDelayedSpawn('a', 40),
    });
    const second = installScratchpadPackages(['pkg-b'], {
      userDataDir,
      spawnImpl: makeDelayedSpawn('b', 10),
    });

    await Promise.all([first, second]);
    expect(events).toEqual(['start:a', 'end:a', 'start:b', 'end:b']);
  });

  it('resolves bare ESM imports from the isolated cache without changing process cwd', async () => {
    const userDataDir = mkdtempSync(path.join(tmpdir(), 'lingua-scratchpad-esm-'));
    const workDir = mkdtempSync(path.join(tmpdir(), 'lingua-scratchpad-cwd-'));
    tempRoots.push(userDataDir);

    const cacheDir = resolveScratchpadPackagesDir(userDataDir)!;
    await ensureScratchpadManifest(cacheDir);
    const pkgDir = path.join(cacheDir, 'node_modules', 'demo-esm-pkg');
    await mkdir(pkgDir, { recursive: true });
    await writeFile(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({ name: 'demo-esm-pkg', version: '1.0.0', type: 'module', main: 'index.js' }),
      'utf-8'
    );
    await writeFile(path.join(pkgDir, 'index.js'), 'export const answer = 42;\n', 'utf-8');

    const importArg = buildScratchpadEsmImportArg(cacheDir);
    const stdout = execFileSync(
      process.execPath,
      [
        '--import',
        importArg,
        '--input-type=module',
        '-e',
        'import { answer } from "demo-esm-pkg"; console.log(JSON.stringify({ answer, cwd: process.cwd() }));',
      ],
      { cwd: workDir, encoding: 'utf-8' }
    ).trim();

    const parsed = JSON.parse(stdout) as { answer: number; cwd: string };
    expect(parsed.answer).toBe(42);
    expect(path.basename(parsed.cwd)).toBe(path.basename(workDir));
  });

  it('falls back through the async module.register loader when registerHooks is missing', async () => {
    const userDataDir = mkdtempSync(path.join(tmpdir(), 'lingua-scratchpad-register-'));
    const workDir = mkdtempSync(path.join(tmpdir(), 'lingua-scratchpad-register-cwd-'));
    tempRoots.push(userDataDir);

    const cacheDir = resolveScratchpadPackagesDir(userDataDir)!;
    await ensureScratchpadManifest(cacheDir);
    const pkgDir = path.join(cacheDir, 'node_modules', 'demo-register-pkg');
    await mkdir(pkgDir, { recursive: true });
    await writeFile(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({ name: 'demo-register-pkg', version: '1.0.0', type: 'module', main: 'index.js' }),
      'utf-8'
    );
    await writeFile(path.join(pkgDir, 'index.js'), 'export const answer = 7;\n', 'utf-8');

    // Simulates a Node release that has module.register but not registerHooks.
    const hideRegisterHooks = `data:text/javascript,${encodeURIComponent(
      "import mod, { syncBuiltinESMExports } from 'node:module'; mod.registerHooks = undefined; syncBuiltinESMExports();"
    )}`;
    const stdout = execFileSync(
      process.execPath,
      [
        '--no-warnings',
        '--import',
        hideRegisterHooks,
        '--import',
        buildScratchpadEsmImportArg(cacheDir),
        '--input-type=module',
        '-e',
        'import { registerHooks } from "node:module"; import { answer } from "demo-register-pkg"; console.log(JSON.stringify({ answer, hooks: typeof registerHooks }));',
      ],
      { cwd: workDir, encoding: 'utf-8' }
    ).trim();

    expect(JSON.parse(stdout)).toEqual({ answer: 7, hooks: 'undefined' });
  });
});
