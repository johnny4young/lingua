/**
 * IPC handler registration + log streaming.
 *
 * Pins:
 *   - `dependencies:js:install` and `dependencies:js:install:cancel`
 *     channels register.
 *   - The install handler forwards onLog payloads via
 *     `event.sender.send('dependencies:js:install:log', …)`.
 *   - Malformed payloads short-circuit with a deterministic failure
 *     shape (no spawn, no log).
 */

import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const handlers = new Map<string, unknown>();
  const execFileAsync = vi.fn();
  const execFile = Object.assign(vi.fn(), {
    [Symbol.for('nodejs.util.promisify.custom')]: execFileAsync,
  });
  let userDataDir = '/tmp/lingua-ipc-test';
  return {
    handlers,
    setUserDataDir: (dir: string) => {
      userDataDir = dir;
    },
    getPath: vi.fn((name: string) => (name === 'userData' ? userDataDir : os.tmpdir())),
    spawn: vi.fn(),
    execFile,
    execFileAsync,
  };
});

vi.mock('electron', () => ({
  app: { getPath: mocks.getPath },
  ipcMain: {
    handle: (channel: string, handler: unknown) => {
      mocks.handlers.set(channel, handler);
    },
  },
}));

vi.mock('node:child_process', () => ({
  spawn: mocks.spawn,
  execFile: mocks.execFile,
  default: { spawn: mocks.spawn, execFile: mocks.execFile },
}));

interface FakeChild extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
}

function createChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn();
  return child;
}

function makeSender() {
  return {
    send: vi.fn(),
    isDestroyed: vi.fn(() => false),
  };
}

const JS_RESOLVE_REFUSED = {
  statuses: {},
  cwd: null,
  hasPackageJson: null,
  installAllowed: false,
};
const JS_INSTALL_REFUSED = { outcome: 'failed', failureReason: 'unknown', cwd: null };
const NATIVE_INSTALL_REFUSED = { status: 'error', error: 'Path not permitted.' };

describe('dependencies IPC — install lifecycle', () => {
  let workdir = '';
  let userDataDir = '';

  beforeEach(async () => {
    vi.resetModules();
    mocks.handlers.clear();
    mocks.spawn.mockReset();
    workdir = await mkdtemp(path.join(os.tmpdir(), 'lingua-ipc-install-'));
    userDataDir = await mkdtemp(path.join(os.tmpdir(), 'lingua-ipc-userdata-'));
    mocks.setUserDataDir(userDataDir);
  });

  afterEach(async () => {
    await rm(workdir, { recursive: true, force: true });
    await rm(userDataDir, { recursive: true, force: true });
    const [deps, approvals, permissions] = await Promise.all([
      import('../../../src/main/dependencies'),
      import('../../../src/main/ipc/fs/fsApprovals'),
      import('../../../src/main/ipc/permissions'),
    ]);
    deps.__resetActiveInstallsForTests();
    approvals._resetFilesystemApprovalsForTests();
    permissions.resetRegisteredBlockedPaths();
  });

  async function setupHandlers() {
    const { registerDependencyHandlers, INSTALL_LOG_CHANNEL } = await import(
      '../../../src/main/ipc/dependencies'
    );
    const [approvals, permissions] = await Promise.all([
      import('../../../src/main/ipc/fs/fsApprovals'),
      import('../../../src/main/ipc/permissions'),
    ]);
    registerDependencyHandlers();
    return {
      INSTALL_LOG_CHANNEL,
      approvals,
      permissions,
      resolveJs: mocks.handlers.get('dependencies:js:resolve') as (
        event: unknown,
        ...rest: unknown[]
      ) => Promise<{
        statuses: Record<string, string>;
        cwd: string | null;
        hasPackageJson: boolean | null;
        installAllowed?: boolean;
      }>,
      installJs: mocks.handlers.get('dependencies:js:install') as (
        event: { sender: ReturnType<typeof makeSender> },
        ...rest: unknown[]
      ) => Promise<{ outcome: string; failureReason: string | null; cwd: string | null }>,
      installNative: mocks.handlers.get('dependencies:native:install') as (
        event: unknown,
        ...rest: unknown[]
      ) => Promise<{ status: string; error?: string }>,
    };
  }

  it('registers install + cancel channels', async () => {
    await setupHandlers();
    expect(mocks.handlers.get('dependencies:js:resolve')).toBeTypeOf('function');
    expect(mocks.handlers.get('dependencies:js:install')).toBeTypeOf('function');
    expect(mocks.handlers.get('dependencies:js:install:cancel')).toBeTypeOf('function');
    expect(mocks.handlers.get('dependencies:native:install')).toBeTypeOf('function');
  });

  it('refuses to resolve under denylisted, traversed, relative, unapproved, or root-directory paths', async () => {
    const { resolveJs, approvals } = await setupHandlers();
    await approvals.rememberApprovedRoot(workdir);

    for (const badPath of [
      path.join(os.homedir(), '.ssh', 'app.js'),
      path.join(os.homedir(), 'tmp', '..', '.ssh', 'app.js'),
      '   ',
      '',
      'relative/app.js',
      path.join(os.tmpdir(), 'unapproved-folder', 'app.js'),
      workdir,
    ]) {
      const result = await resolveJs({}, ['lodash'], badPath);
      expect(result, badPath).toEqual(JS_RESOLVE_REFUSED);
    }
  });

  it('refuses to install JS or native deps under unapproved, relative, denylisted, or approved-root paths', async () => {
    const { installJs, installNative, approvals } = await setupHandlers();
    await writeFile(path.join(workdir, 'package.json'), '{}');
    await writeFile(path.join(workdir, 'go.mod'), 'module example.com/test\n');
    await approvals.rememberApprovedRoot(workdir);

    const badPaths = [
      path.join(os.homedir(), '.ssh', 'app.js'),
      'relative/app.js',
      '   ',
      path.join(os.tmpdir(), 'unapproved-install', 'app.js'),
      workdir,
    ];
    for (const badPath of badPaths) {
      const jsRes = await installJs({ sender: makeSender() }, 'run-bad', ['lodash'], badPath);
      expect(jsRes, `js:${badPath}`).toMatchObject(JS_INSTALL_REFUSED);

      const nativeRes = await installNative({}, 'go', ['github.com/pkg/errors'], badPath);
      expect(nativeRes, `native:${badPath}`).toMatchObject(NATIVE_INSTALL_REFUSED);
    }
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('refuses a deleted approved root passed as the file', async () => {
    const { installJs, approvals } = await setupHandlers();
    await writeFile(path.join(workdir, 'package.json'), '{}');
    const goneRoot = path.join(workdir, 'gone');
    await approvals.rememberApprovedRoot(goneRoot);

    expect(
      await installJs({ sender: makeSender() }, 'run-gone', ['lodash'], goneRoot)
    ).toMatchObject(JS_INSTALL_REFUSED);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('forwards log chunks to event.sender on the streaming channel and passes validated cwd', async () => {
    await writeFile(path.join(workdir, 'package.json'), '{}');
    const child = createChild();
    mocks.spawn.mockReturnValue(child);
    const { installJs, INSTALL_LOG_CHANNEL, approvals } = await setupHandlers();
    await approvals.rememberApprovedRoot(workdir);
    const sender = makeSender();
    const promise = installJs(
      { sender },
      'run-1',
      ['lodash'],
      path.join(workdir, 'app.js')
    );
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    expect(mocks.spawn.mock.calls[0]?.[2]).toMatchObject({ cwd: workdir });
    child.stdout.emit('data', Buffer.from('added 1\n'));
    child.emit('close', 0);
    await promise;
    expect(sender.send).toHaveBeenCalledWith(
      INSTALL_LOG_CHANNEL,
      expect.objectContaining({
        runId: 'run-1',
        stream: 'stdout',
        chunk: 'added 1\n',
      })
    );
  });

  it('rejects malformed payloads without spawning', async () => {
    const { installJs } = await setupHandlers();
    const sender = makeSender();
    const result = await installJs({ sender }, 42, 'not-an-array', null);
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(result.outcome).toBe('failed');
    expect(result.failureReason).toBe('invalid-specifier');
  });

  it('keeps unsaved Scratchpad resolve working without a filePath', async () => {
    const { resolveJs } = await setupHandlers();
    const result = await resolveJs({}, ['lodash'], undefined);
    expect(result.cwd).toBeNull();
    expect(result.hasPackageJson).toBeNull();
    expect(result.statuses.lodash).toBe('detected');
  });

  describe.skipIf(process.platform === 'win32')('symlinks', () => {
    let outside = '';

    beforeEach(async () => {
      outside = await mkdtemp(path.join(os.tmpdir(), 'lingua-ipc-outside-'));
      await mkdir(path.join(outside, 'node_modules', 'lodash'), { recursive: true });
      await writeFile(path.join(outside, 'package.json'), '{"name":"outside"}');
    });

    afterEach(async () => {
      await rm(outside, { recursive: true, force: true });
    });

    async function expectAllRefused(
      handlers: Awaited<ReturnType<typeof setupHandlers>>,
      filePath: string
    ) {
      const { resolveJs, installJs, installNative } = handlers;
      expect(await resolveJs({}, ['lodash'], filePath)).toEqual(JS_RESOLVE_REFUSED);
      expect(
        await installJs({ sender: makeSender() }, 'run-link', ['lodash'], filePath)
      ).toMatchObject(JS_INSTALL_REFUSED);
      expect(await installNative({}, 'go', ['github.com/pkg/errors'], filePath)).toMatchObject(
        NATIVE_INSTALL_REFUSED
      );
      expect(mocks.spawn).not.toHaveBeenCalled();
    }

    it('refuses a parent directory or file that links out of the approved root', async () => {
      const handlers = await setupHandlers();
      await handlers.approvals.rememberApprovedRoot(workdir);
      await writeFile(path.join(outside, 'app.js'), '');
      await symlink('/etc', path.join(workdir, 'denylisted'));
      await symlink(outside, path.join(workdir, 'unapproved'));
      await symlink(path.join(outside, 'app.js'), path.join(workdir, 'leaf.js'));

      for (const file of ['denylisted/app.js', 'unapproved/app.js', 'leaf.js']) {
        await expectAllRefused(handlers, path.join(workdir, file));
      }
    });

    it.each([
      ['node_modules', '/etc'],
      ['node_modules', 'missing-target'],
      ['node_modules', 'outside'],
      ['package.json', '/etc/hosts'],
      ['package.json', 'outside'],
    ])('refuses JS work when %s links to %s', async (entry, target) => {
      const { resolveJs, installJs, approvals } = await setupHandlers();
      await approvals.rememberApprovedRoot(workdir);
      if (entry !== 'package.json') await writeFile(path.join(workdir, 'package.json'), '{}');
      await symlink(
        target === 'outside' ? path.join(outside, entry) : target,
        path.join(workdir, entry)
      );

      const file = path.join(workdir, 'app.js');
      expect(await resolveJs({}, ['lodash'], file)).toEqual(JS_RESOLVE_REFUSED);
      expect(
        await installJs({ sender: makeSender() }, 'run-entry', ['lodash'], file)
      ).toMatchObject(JS_INSTALL_REFUSED);
      expect(mocks.spawn).not.toHaveBeenCalled();
    });

    it('refuses installs when a lockfile or native manifest links out of the approved root', async () => {
      const { installJs, installNative, approvals } = await setupHandlers();
      await approvals.rememberApprovedRoot(workdir);
      await writeFile(path.join(workdir, 'package.json'), '{}');
      await symlink(path.join(outside, 'package.json'), path.join(workdir, 'package-lock.json'));
      expect(
        await installJs(
          { sender: makeSender() },
          'run-lock',
          ['lodash'],
          path.join(workdir, 'app.js')
        )
      ).toMatchObject(JS_INSTALL_REFUSED);

      const goInstall = () =>
        installNative({}, 'go', ['github.com/pkg/errors'], path.join(workdir, 'main.go'));
      await symlink('/etc/hosts', path.join(workdir, 'go.mod'));
      expect(await goInstall()).toMatchObject(NATIVE_INSTALL_REFUSED);
      await rm(path.join(workdir, 'go.mod'));
      await writeFile(path.join(workdir, 'go.mod'), 'module example.com/local\n');
      await symlink(path.join(outside, 'package.json'), path.join(workdir, 'go.sum'));
      expect(await goInstall()).toMatchObject(NATIVE_INSTALL_REFUSED);
      expect(mocks.spawn).not.toHaveBeenCalled();
    });

    it('accepts a node_modules link that stays inside the approved scope', async () => {
      const { resolveJs, approvals } = await setupHandlers();
      const app = path.join(workdir, 'worktree');
      await mkdir(app);
      await mkdir(path.join(workdir, 'main', 'node_modules', 'lodash'), { recursive: true });
      await writeFile(path.join(app, 'package.json'), '{}');
      await symlink(path.join(workdir, 'main', 'node_modules'), path.join(app, 'node_modules'));
      await approvals.rememberApprovedRoot(workdir);

      expect(await resolveJs({}, ['lodash'], path.join(app, 'app.js'))).toEqual({
        statuses: { lodash: 'installed' },
        cwd: app,
        hasPackageJson: true,
        installAllowed: true,
      });
    });

    it('refuses to install in an outside folder reached through a link that loops back in', async () => {
      const { resolveJs, installJs, approvals } = await setupHandlers();
      const inner = path.join(workdir, 'inner');
      await mkdir(inner);
      await symlink(outside, path.join(workdir, 'out'));
      await symlink(inner, path.join(outside, 'back'));
      await approvals.rememberApprovedRoot(workdir);

      const file = path.join(workdir, 'out', 'back', 'app.js');
      expect(await resolveJs({}, ['lodash'], file)).toEqual(JS_RESOLVE_REFUSED);
      expect(
        await installJs({ sender: makeSender() }, 'run-loop', ['zod'], file)
      ).toMatchObject(JS_INSTALL_REFUSED);
      expect(mocks.spawn).not.toHaveBeenCalled();
    });

    it('works through a linked root in the temp folder but keeps blocked folders there blocked', async () => {
      const { resolveJs, approvals, permissions } = await setupHandlers();
      const realRoot = path.join(workdir, 'real');
      const alias = path.join(workdir, 'alias');
      const secret = path.join(realRoot, 'secret');
      await mkdir(path.join(realRoot, 'node_modules', 'lodash'), { recursive: true });
      await mkdir(secret);
      await writeFile(path.join(realRoot, 'package.json'), '{}');
      await symlink(realRoot, alias);
      await approvals.rememberApprovedRoot(alias);
      permissions.registerBlockedPaths([secret]);

      expect(await resolveJs({}, ['lodash'], path.join(alias, 'app.js'))).toMatchObject({
        statuses: { lodash: 'installed' },
        installAllowed: true,
      });
      // The real folder behind an approved alias is still a root, not a file in it.
      expect(await resolveJs({}, ['lodash'], realRoot)).toEqual(JS_RESOLVE_REFUSED);
      expect(await resolveJs({}, ['lodash'], path.join(alias, 'secret', 'app.js'))).toEqual(
        JS_RESOLVE_REFUSED
      );
    });
  });

  it('allows read-only resolve in hoisted monorepos with installAllowed=false and refuses ancestor js:install', async () => {
    const { resolveJs, installJs, approvals } = await setupHandlers();
    const monoRoot = path.join(workdir, 'monorepo');
    const pkgNoManifest = path.join(monoRoot, 'packages', 'bare');
    const pkgWithManifest = path.join(monoRoot, 'packages', 'web');
    await mkdir(path.join(monoRoot, 'node_modules', 'lodash'), { recursive: true });
    await mkdir(pkgNoManifest, { recursive: true });
    await mkdir(pkgWithManifest, { recursive: true });
    await writeFile(path.join(monoRoot, 'package.json'), '{"name":"mono"}');
    await writeFile(path.join(pkgWithManifest, 'package.json'), '{"name":"web"}');
    await writeFile(path.join(pkgNoManifest, 'index.js'), 'import "lodash";\n');
    await writeFile(path.join(pkgWithManifest, 'index.js'), 'import "lodash";\n');

    await approvals.rememberApprovedRoot(pkgNoManifest);
    await approvals.rememberApprovedRoot(pkgWithManifest);

    for (const file of [path.join(pkgNoManifest, 'index.js'), path.join(pkgWithManifest, 'index.js')]) {
      const resolved = await resolveJs({}, ['lodash', 'zod'], file);
      expect(resolved, file).toEqual({
        statuses: { lodash: 'installed', zod: 'detected' },
        cwd: monoRoot,
        hasPackageJson: true,
        installAllowed: false,
      });

      const installed = await installJs({ sender: makeSender() }, 'r-mono', ['zod'], file);
      expect(installed, file).toMatchObject(JS_INSTALL_REFUSED);
    }
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('allows an approved standalone file with non-canonical separators to resolve and install in its own directory', async () => {
    const { resolveJs, installJs, approvals } = await setupHandlers();
    const soloDir = path.join(workdir, 'solo');
    await mkdir(soloDir, { recursive: true });
    await writeFile(path.join(soloDir, 'package.json'), '{"name":"solo"}');
    const soloFile = path.join(soloDir, 'app.js');
    await writeFile(soloFile, 'import "zod";\n');
    await approvals.rememberApprovedFile(soloFile);

    const nonCanonical = `${soloDir}${path.sep}${path.sep}app.js`;
    const resolved = await resolveJs({}, ['zod'], nonCanonical);
    expect(resolved).toEqual({
      statuses: { zod: 'detected' },
      cwd: soloDir,
      hasPackageJson: true,
      installAllowed: true,
    });

    const child = createChild();
    mocks.spawn.mockReturnValue(child);
    const promise = installJs({ sender: makeSender() }, 'r-solo', ['zod'], nonCanonical);
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    expect(mocks.spawn.mock.calls[0]?.[2]).toMatchObject({ cwd: soloDir });
    child.emit('close', 0);
    const installResult = await promise;
    expect(installResult.outcome).toBe('success');
  });
});
