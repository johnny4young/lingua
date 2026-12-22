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
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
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
  installBlockedBy: expect.any(String),
};
const JS_INSTALL_REFUSED = { outcome: 'failed', failureReason: 'unknown', cwd: null };
const NATIVE_INSTALL_REFUSED = { status: 'error', installBlockedBy: expect.any(String) };

describe('dependencies IPC — install lifecycle', () => {
  let workdir = '';
  let userDataDir = '';

  beforeEach(async () => {
    vi.resetModules();
    mocks.handlers.clear();
    mocks.spawn.mockReset();
    // Cargo is asked for its workspace root; by default it is not installed.
    mocks.execFileAsync.mockReset().mockRejectedValue({ code: 'ENOENT' });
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
        installBlockedBy?: string | null;
      }>,
      installJs: mocks.handlers.get('dependencies:js:install') as (
        event: { sender: ReturnType<typeof makeSender> },
        ...rest: unknown[]
      ) => Promise<{
        statuses: Record<string, string>;
        outcome: string;
        failureReason: string | null;
        cwd: string | null;
      }>,
      installNative: mocks.handlers.get('dependencies:native:install') as (
        event: unknown,
        ...rest: unknown[]
      ) => Promise<{ status: string; error?: string; installBlockedBy?: string }>,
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
      expect(await resolveJs({}, ['lodash'], file)).toEqual({
        ...JS_RESOLVE_REFUSED,
        installBlockedBy: 'outside-link',
      });
      expect(
        await installJs({ sender: makeSender() }, 'run-entry', ['lodash'], file)
      ).toMatchObject(JS_INSTALL_REFUSED);
      expect(mocks.spawn).not.toHaveBeenCalled();
    });

    it.each([
      'package-lock.json',
      'npm-shrinkwrap.json',
      'yarn.lock',
      'node_modules/.package-lock.json',
    ])('blocks a JS install that would write through a linked %s', async (lockfile) => {
      const { resolveJs, installJs, approvals } = await setupHandlers();
      await approvals.rememberApprovedRoot(workdir);
      await writeFile(path.join(workdir, 'package.json'), '{}');
      await mkdir(path.join(workdir, 'node_modules', 'zod'), { recursive: true });
      await symlink(path.join(outside, 'package.json'), path.join(workdir, lockfile));

      const file = path.join(workdir, 'app.js');
      expect(await resolveJs({}, ['zod', 'lodash'], file)).toEqual({
        statuses: { zod: 'installed', lodash: 'detected' },
        cwd: workdir,
        hasPackageJson: true,
        installBlockedBy: 'outside-link',
      });
      expect(await installJs({ sender: makeSender() }, 'run-lock', ['lodash'], file)).toMatchObject({
        ...JS_INSTALL_REFUSED,
        statuses: { lodash: 'failed' },
      });
      expect(mocks.spawn).not.toHaveBeenCalled();
    });

    it.each([
      ['go', 'main.go', 'go.mod', 'go.sum', 'github.com/pkg/errors'],
      ['rust', 'main.rs', 'Cargo.toml', 'Cargo.lock', 'serde'],
      ['ruby', 'main.rb', 'Gemfile', 'Gemfile.lock', 'rack'],
    ])('blocks a %s install through a linked manifest or lockfile', async (...row) => {
      const [language, source, manifest, lockfile, specifier] = row;
      const { installNative, approvals } = await setupHandlers();
      await approvals.rememberApprovedRoot(workdir);
      const install = () =>
        installNative({}, language, [specifier], path.join(workdir, source));

      await symlink(path.join(outside, 'package.json'), path.join(workdir, manifest));
      expect(await install()).toMatchObject(NATIVE_INSTALL_REFUSED);
      await rm(path.join(workdir, manifest));
      await writeFile(path.join(workdir, manifest), '');
      await symlink(path.join(outside, 'package.json'), path.join(workdir, lockfile));
      expect(await install()).toMatchObject(NATIVE_INSTALL_REFUSED);
      expect(mocks.spawn).not.toHaveBeenCalled();
    });

    it.each([
      ['a member', ['packages/*'], 'packages/foo', '.'],
      ["a member's node_modules", ['packages/*'], 'packages/foo/node_modules', 'node_modules'],
      ['a folder between the root and the member', ['packages/*/*'], 'packages/group', '.'],
      ['the folder a recursive pattern starts in', ['packages/**'], 'packages', '.'],
      ['a folder reached through braces', ['{packages,x}/*'], 'packages', '.'],
      // macOS and Windows also accept `Package.json` as the manifest.
      ['node_modules without an exact package.json', ['packages/*'], 'packages/foo/node_modules', '.'],
    ])('refuses an npm install at a root where %s links outside', async (...row) => {
      const [, workspaces, link, target] = row;
      const { installJs, approvals } = await setupHandlers();
      await approvals.rememberApprovedRoot(workdir);
      await writeFile(path.join(workdir, 'package.json'), JSON.stringify({ workspaces }));
      await mkdir(path.join(workdir, path.dirname(link)), { recursive: true });
      if (target !== '.') await writeFile(path.join(workdir, 'packages/foo/package.json'), '{}');
      await symlink(path.join(outside, target), path.join(workdir, link));

      const file = path.join(workdir, 'app.js');
      expect(
        await installJs({ sender: makeSender() }, 'run-members', ['zod'], file)
      ).toMatchObject({ ...JS_INSTALL_REFUSED, installBlockedBy: 'outside-link' });
      expect(mocks.spawn).not.toHaveBeenCalled();
    });

    it('installs at a root whose patterns climb out or whose links loop, reading only inside', async () => {
      const { installJs, approvals } = await setupHandlers();
      const repo = path.join(workdir, 'repo');
      await mkdir(path.join(repo, 'packages', 'a'), { recursive: true });
      await writeFile(
        path.join(repo, 'package.json'),
        '{"workspaces":["../../../**","packages/../../*",".{x,.}/*","packages/**"]}'
      );
      await symlink('..', path.join(repo, 'packages', 'a', 'loop'));
      // Would be refused if the walk ever left the root.
      await symlink(outside, path.join(workdir, 'outside-link'));
      await approvals.rememberApprovedRoot(repo);

      const child = createChild();
      mocks.spawn.mockReturnValue(child);
      const promise = installJs(
        { sender: makeSender() },
        'run-climb',
        ['zod'],
        path.join(repo, 'app.js')
      );
      await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
      child.emit('close', 0);
      expect(await promise).toMatchObject({ outcome: 'success' });
    });

    it('ignores a broken node_modules link above the project folder', async () => {
      const { resolveJs, approvals } = await setupHandlers();
      const web = path.join(workdir, 'packages', 'web');
      await mkdir(web, { recursive: true });
      await writeFile(path.join(web, 'package.json'), '{}');
      await symlink('missing-target', path.join(workdir, 'node_modules'));
      await approvals.rememberApprovedRoot(web);

      expect(await resolveJs({}, ['lodash'], path.join(web, 'app.js'))).toEqual({
        statuses: { lodash: 'detected' },
        cwd: web,
        hasPackageJson: true,
        installBlockedBy: null,
      });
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
        installBlockedBy: null,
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
        installBlockedBy: null,
      });
      // The real folder behind an approved alias is still a root, not a file in it.
      expect(await resolveJs({}, ['lodash'], realRoot)).toEqual(JS_RESOLVE_REFUSED);
      expect(await resolveJs({}, ['lodash'], path.join(alias, 'secret', 'app.js'))).toEqual(
        JS_RESOLVE_REFUSED
      );
    });
  });

  it('allows read-only resolve in hoisted monorepos but blocks the install and refuses ancestor js:install', async () => {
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
        installBlockedBy: 'unopened-folder',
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
      installBlockedBy: null,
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

  it('reads the project above an approved single file but blocks the install', async () => {
    const { resolveJs, installJs, approvals } = await setupHandlers();
    const file = path.join(workdir, 'src', 'index.js');
    await mkdir(path.dirname(file));
    await mkdir(path.join(workdir, 'node_modules', 'lodash'), { recursive: true });
    await writeFile(path.join(workdir, 'package.json'), '{}');
    await writeFile(file, '');
    await approvals.rememberApprovedFile(file);

    expect(await resolveJs({}, ['lodash'], file)).toEqual({
      statuses: { lodash: 'installed' },
      cwd: workdir,
      hasPackageJson: true,
      installBlockedBy: 'unopened-folder',
    });
    expect(
      await installJs({ sender: makeSender() }, 'run-above', ['zod'], file)
    ).toMatchObject(JS_INSTALL_REFUSED);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it.each([
    [['packages/*'], 'unopened-folder'],
    [{ packages: ['./packages/**/'] }, 'unopened-folder'],
    [['apps/*'], null],
  ])('checks the npm workspace root that claims the folder: %j', async (workspaces, blocked) => {
    const { resolveJs, installJs, approvals } = await setupHandlers();
    const web = path.join(workdir, 'packages', 'web');
    const file = path.join(web, 'index.js');
    await mkdir(web, { recursive: true });
    await writeFile(path.join(workdir, 'package.json'), JSON.stringify({ workspaces }));
    await writeFile(path.join(web, 'package.json'), '{}');
    await approvals.rememberApprovedRoot(web);

    expect(await resolveJs({}, ['zod'], file)).toMatchObject({
      cwd: web,
      installBlockedBy: blocked,
    });
    if (blocked === null) return;
    expect(
      await installJs({ sender: makeSender() }, 'run-member', ['zod'], file)
    ).toMatchObject(JS_INSTALL_REFUSED);
    expect(mocks.spawn).not.toHaveBeenCalled();

    await approvals.rememberApprovedRoot(workdir);
    expect(await resolveJs({}, ['zod'], file)).toMatchObject({ installBlockedBy: null });
  });

  it.skipIf(process.platform === 'win32')('blocks a cargo install unless the workspace root cargo reports is open', async () => {
    const { installNative, approvals } = await setupHandlers();
    const member = path.join(workdir, 'crates', 'app');
    const install = () => installNative({}, 'rust', ['serde'], path.join(member, 'main.rs'));
    const reportRoot = (dir: string) =>
      mocks.execFileAsync.mockResolvedValue({ stdout: `${path.join(dir, 'Cargo.toml')}\n` });
    // The user opened the crate through a link, while cargo reports physical paths.
    await mkdir(path.join(workdir, 'crates'));
    await mkdir(path.join(workdir, 'real-app'));
    await symlink('../real-app', member);
    await writeFile(path.join(member, 'Cargo.toml'), '');
    await approvals.rememberApprovedFile(path.join(member, 'main.rs'));

    reportRoot(workdir);
    expect(await install()).toMatchObject({ installBlockedBy: 'unopened-folder' });
    mocks.execFileAsync.mockRejectedValue({ code: 101, stderr: 'error: invalid manifest\n' });
    expect(await install()).toMatchObject({ status: 'error', error: 'error: invalid manifest' });
    expect(mocks.spawn).not.toHaveBeenCalled();

    // The crate is its own root.
    reportRoot(await realpath(member));
    const child = createChild();
    mocks.spawn.mockReturnValue(child);
    const promise = install();
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    child.emit('close', 0);
    expect(await promise).toMatchObject({ status: 'success' });
  });

  it('asks cargo for the root without letting Windows run a cargo the project ships', async () => {
    const { findCargoWorkspaceRoot } = await import('../../../src/main/installWorkspaceRoot');
    const bin = path.join(workdir, 'bin');
    const project = path.join(workdir, 'project');
    await mkdir(bin);
    await mkdir(project);
    await writeFile(path.join(bin, 'cargo.exe'), '');
    await writeFile(path.join(project, 'cargo.exe'), '');
    vi.stubEnv('PATH', bin);
    vi.stubEnv('PATHEXT', '.EXE');
    mocks.execFileAsync.mockResolvedValue({ stdout: path.join(project, 'Cargo.toml') });
    try {
      expect(await findCargoWorkspaceRoot(project, 'win32')).toBe(project);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(mocks.execFileAsync).toHaveBeenCalledWith(
      path.join(bin, 'cargo.exe'),
      expect.arrayContaining(['locate-project', '--workspace']),
      expect.objectContaining({
        cwd: project,
        env: expect.objectContaining({ NoDefaultCurrentDirectoryInExePath: '1' }),
      })
    );
  });
});
