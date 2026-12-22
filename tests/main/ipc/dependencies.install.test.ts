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
      expect(result, badPath).toEqual({
        statuses: {},
        cwd: null,
        hasPackageJson: null,
        installAllowed: false,
      });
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
      expect(jsRes, `js:${badPath}`).toMatchObject({
        outcome: 'failed',
        failureReason: 'unknown',
        cwd: null,
      });

      const nativeRes = await installNative({}, 'go', ['github.com/pkg/errors'], badPath);
      expect(nativeRes, `native:${badPath}`).toMatchObject({
        status: 'error',
        error: 'Path not permitted.',
      });
    }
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

  it.runIf(process.platform !== 'win32')(
    'blocks symlinks escaping to denylisted or unapproved paths, broken symlinks, and blocked manifests or lockfiles',
    async () => {
    const { resolveJs, installJs, installNative, approvals } = await setupHandlers();
    await approvals.rememberApprovedRoot(workdir);

    // 1. Subdirectory symlink escaping approved root to /etc
    const escapeDir = path.join(workdir, 'escape-dir');
    await symlink('/etc', escapeDir);
    const escapeFile = path.join(escapeDir, 'app.js');
    expect(await resolveJs({}, ['lodash'], escapeFile)).toEqual({
      statuses: {},
      cwd: null,
      hasPackageJson: null,
      installAllowed: false,
    });
    expect(await installJs({ sender: makeSender() }, 'r-esc', ['lodash'], escapeFile)).toMatchObject({
      outcome: 'failed',
      failureReason: 'unknown',
      cwd: null,
    });
    expect(await installNative({}, 'go', ['github.com/pkg/errors'], escapeFile)).toMatchObject({
      status: 'error',
      error: 'Path not permitted.',
    });

    // 2. Approved standalone file symlink pointing to /etc/hosts
    const linkedFile = path.join(workdir, 'linked-hosts.js');
    await symlink('/etc/hosts', linkedFile);
    await approvals.rememberApprovedFile(linkedFile);
    expect(await resolveJs({}, ['lodash'], linkedFile)).toEqual({
      statuses: {},
      cwd: null,
      hasPackageJson: null,
      installAllowed: false,
    });

    // 3. Symlinked node_modules -> /etc and dangling node_modules
    const nmBlockedProj = path.join(workdir, 'nm-blocked');
    await mkdir(nmBlockedProj, { recursive: true });
    await writeFile(path.join(nmBlockedProj, 'package.json'), '{}');
    await symlink('/etc', path.join(nmBlockedProj, 'node_modules'));
    expect(await resolveJs({}, ['lodash'], path.join(nmBlockedProj, 'app.js'))).toEqual({
      statuses: {},
      cwd: null,
      hasPackageJson: null,
      installAllowed: false,
    });
    expect(
      await installJs({ sender: makeSender() }, 'r-nm', ['lodash'], path.join(nmBlockedProj, 'app.js'))
    ).toMatchObject({ outcome: 'failed', failureReason: 'unknown', cwd: null });

    const nmDanglingProj = path.join(workdir, 'nm-dangling');
    await mkdir(nmDanglingProj, { recursive: true });
    await writeFile(path.join(nmDanglingProj, 'package.json'), '{}');
    await symlink(path.join(workdir, 'does-not-exist-target'), path.join(nmDanglingProj, 'node_modules'));
    expect(
      await installJs({ sender: makeSender() }, 'r-dang', ['lodash'], path.join(nmDanglingProj, 'app.js'))
    ).toMatchObject({ outcome: 'failed', failureReason: 'unknown', cwd: null });

    // 4. Symlinked package.json -> /etc/hosts
    const pkgBlockedProj = path.join(workdir, 'pkg-blocked');
    await mkdir(pkgBlockedProj, { recursive: true });
    await symlink('/etc/hosts', path.join(pkgBlockedProj, 'package.json'));
    expect(
      await installJs({ sender: makeSender() }, 'r-pkg', ['lodash'], path.join(pkgBlockedProj, 'app.js'))
    ).toMatchObject({ outcome: 'failed', failureReason: 'unknown', cwd: null });

    // 5. Symlinked native manifest go.mod -> /etc/hosts
    const goBlockedProj = path.join(workdir, 'go-blocked');
    await mkdir(goBlockedProj, { recursive: true });
    await writeFile(path.join(goBlockedProj, 'main.go'), 'package main\n');
    await symlink('/etc/hosts', path.join(goBlockedProj, 'go.mod'));
    expect(
      await installNative({}, 'go', ['github.com/pkg/errors'], path.join(goBlockedProj, 'main.go'))
    ).toMatchObject({ status: 'error', error: 'Path not permitted.' });

    // 6. Symlinks escaping to a non-denylisted unapproved sibling directory (leaf file, manifest, node_modules, lockfiles)
    const outsideDir = await mkdtemp(path.join(os.tmpdir(), 'lingua-unapproved-sibling-'));
    try {
      await mkdir(path.join(outsideDir, 'node_modules', 'lodash'), { recursive: true });
      await writeFile(path.join(outsideDir, 'app.js'), 'import "lodash";\n');
      await writeFile(path.join(outsideDir, 'package.json'), '{"name":"outside"}');
      await writeFile(path.join(outsideDir, 'package-lock.json'), '{}');
      await writeFile(path.join(outsideDir, 'go.mod'), 'module example.com/outside\n');
      await writeFile(path.join(outsideDir, 'go.sum'), '');

      const leafEscape = path.join(workdir, 'leaf-escape.js');
      await symlink(path.join(outsideDir, 'app.js'), leafEscape);
      expect(await resolveJs({}, ['lodash'], leafEscape)).toEqual({
        statuses: {},
        cwd: null,
        hasPackageJson: null,
        installAllowed: false,
      });

      const nmOutside = path.join(workdir, 'nm-outside');
      await mkdir(nmOutside, { recursive: true });
      await writeFile(path.join(nmOutside, 'package.json'), '{}');
      await symlink(path.join(outsideDir, 'node_modules'), path.join(nmOutside, 'node_modules'));
      expect(await resolveJs({}, ['lodash'], path.join(nmOutside, 'app.js'))).toEqual({
        statuses: {},
        cwd: null,
        hasPackageJson: null,
        installAllowed: false,
      });

      const pkgOutside = path.join(workdir, 'pkg-outside');
      await mkdir(pkgOutside, { recursive: true });
      await symlink(path.join(outsideDir, 'package.json'), path.join(pkgOutside, 'package.json'));
      expect(
        await installJs({ sender: makeSender() }, 'r-pkg-out', ['lodash'], path.join(pkgOutside, 'app.js'))
      ).toMatchObject({ outcome: 'failed', failureReason: 'unknown', cwd: null });

      const lockOutside = path.join(workdir, 'lock-outside');
      await mkdir(lockOutside, { recursive: true });
      await writeFile(path.join(lockOutside, 'package.json'), '{}');
      await symlink(
        path.join(outsideDir, 'package-lock.json'),
        path.join(lockOutside, 'package-lock.json')
      );
      expect(
        await installJs({ sender: makeSender() }, 'r-lock-out', ['lodash'], path.join(lockOutside, 'app.js'))
      ).toMatchObject({ outcome: 'failed', failureReason: 'unknown', cwd: null });

      const goLockOutside = path.join(workdir, 'go-lock-outside');
      await mkdir(goLockOutside, { recursive: true });
      await writeFile(path.join(goLockOutside, 'main.go'), 'package main\n');
      await writeFile(path.join(goLockOutside, 'go.mod'), 'module example.com/local\n');
      await symlink(path.join(outsideDir, 'go.sum'), path.join(goLockOutside, 'go.sum'));
      expect(
        await installNative({}, 'go', ['github.com/pkg/errors'], path.join(goLockOutside, 'main.go'))
      ).toMatchObject({ status: 'error', error: 'Path not permitted.' });
    } finally {
      await rm(outsideDir, { recursive: true, force: true });
    }

    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it.runIf(process.platform !== 'win32')(
    'preserves macOS temp paths and symlinked roots while blocking project symlinks to /private/tmp and runtime-blocked paths',
    async () => {
    const { resolveJs, approvals, permissions } = await setupHandlers();
    const realProj = path.join(workdir, 'real-proj');
    const aliasProj = path.join(workdir, 'alias-proj');
    await mkdir(path.join(realProj, 'node_modules', 'lodash'), { recursive: true });
    await writeFile(path.join(realProj, 'package.json'), '{}');
    await writeFile(path.join(realProj, 'app.js'), 'import "lodash";\n');
    await symlink(realProj, aliasProj);
    await approvals.rememberApprovedRoot(aliasProj);

    // Works through symlinked root under os.tmpdir()
    const ok = await resolveJs({}, ['lodash'], path.join(aliasProj, 'app.js'));
    expect(ok).toMatchObject({
      statuses: { lodash: 'installed' },
      hasPackageJson: true,
      installAllowed: true,
    });

    // Passing the canonical target directory of a symlinked approved root is still rejected
    expect(await resolveJs({}, ['lodash'], realProj)).toEqual({
      statuses: {},
      cwd: null,
      hasPackageJson: null,
      installAllowed: false,
    });

    // Runtime-registered blocked path inside os.tmpdir() stays blocked even after macOS /private stripping
    const blockedSub = path.join(realProj, 'secret-data');
    await mkdir(blockedSub, { recursive: true });
    await writeFile(path.join(blockedSub, 'app.js'), '');
    permissions.registerBlockedPaths([blockedSub], 'lingua-data');
    expect(await resolveJs({}, ['lodash'], path.join(blockedSub, 'app.js'))).toEqual({
      statuses: {},
      cwd: null,
      hasPackageJson: null,
      installAllowed: false,
    });

    if (process.platform === 'darwin') {
      // A symlink inside a project under /var/folders pointing to /private/tmp or /tmp must stay blocked
      const tmpEscape = path.join(realProj, 'tmp-escape');
      await symlink('/private/tmp', tmpEscape);
      expect(await resolveJs({}, ['lodash'], path.join(tmpEscape, 'app.js'))).toEqual({
        statuses: {},
        cwd: null,
        hasPackageJson: null,
        installAllowed: false,
      });
    }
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
      expect(installed, file).toMatchObject({
        outcome: 'failed',
        failureReason: 'unknown',
        cwd: null,
      });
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
