import { EventEmitter } from 'node:events';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ handle: vi.fn(), spawn: vi.fn(), write: vi.fn(), rm: vi.fn(), stat: vi.fn(), read: vi.fn() }));
vi.mock('electron', () => ({ ipcMain: { handle: mocks.handle } }));
vi.mock('../../src/main/runners/spawnNativeRun', () => ({ spawnNativeRun: mocks.spawn }));
vi.mock('node:fs/promises', () => { const fs = { writeFile: mocks.write, rm: mocks.rm, stat: mocks.stat, readFile: mocks.read }; return { ...fs, default: fs }; });
// Only the bare command: fallback folders on the host must not leak into the probe sequence.
vi.mock('../../src/main/runners/toolchainBinary', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/main/runners/toolchainBinary')>()),
  toolchainCandidates: async (id: 'go' | 'rust') => [id === 'go' ? 'go' : 'rustc'],
}));
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const execFile = Object.assign(vi.fn(), { [Symbol.for('nodejs.util.promisify.custom')]: vi.fn().mockResolvedValue({ stdout: 'goc fixture', stderr: '' }) });
  return { ...actual, default: { ...actual, execFile }, execFile };
});

const ok = { stdout: '/fixture/go', stderr: '', exitCode: 0, executionTime: 1, timedOut: false, killed: false };
function owner() { return Object.assign(new EventEmitter(), { isDestroyed: () => false }); }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }
// Exercise the actual IPC boundary; malformed payloads are deliberately unknown.
function handler(channel: string) { return mocks.handle.mock.calls.find(c => c[0] === channel)?.[1]; }

afterEach(() => {
  for (const [dir] of mocks.rm.mock.calls) rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.spawn.mockReset().mockResolvedValue(ok);
  mocks.write.mockReset().mockResolvedValue(undefined);
  mocks.rm.mockReset().mockResolvedValue(undefined);
  mocks.stat.mockReset().mockResolvedValue({ size: 8 });
  mocks.read.mockReset().mockImplementation(async (_path, encoding) => encoding ? 'wasm runtime' : Buffer.from([0, 97, 115, 109]));
  const { registerGoHandlers } = await import('../../src/main/go-compiler');
  registerGoHandlers();
});

describe('Go cancellation owns every preparation phase', () => {
  it.each([0, 1, 2])('stops phase %i and never starts the next subprocess', async phase => {
    const held = deferred<typeof ok>();
    for (let i = 0; i < phase; i++) mocks.spawn.mockResolvedValueOnce(ok);
    mocks.spawn.mockImplementationOnce(() => held.promise);
    const sender = owner();
    const run = handler('go:compile')({ sender }, 'package main\nfunc main() {}', {}, undefined, 'a');
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(phase + 1));
    const signal = mocks.spawn.mock.calls[phase]![0].signal as AbortSignal;
    expect(await handler('go:stop')({ sender }, 'a')).toEqual({ stopped: true });
    expect(signal.aborted).toBe(true);
    held.resolve(ok); // Even a late success cannot escape cancellation.
    expect(await run).toMatchObject({ success: false, kind: 'stopped' });
    expect(mocks.spawn).toHaveBeenCalledTimes(phase + 1);
    if (phase === 2) expect(mocks.rm).toHaveBeenCalledWith(expect.stringMatching(/lingua-go-[^/\\]+$/), { recursive: true, force: true });
  });

  it('reports a compiler that cannot start without the binary path', async () => {
    mocks.spawn
      .mockResolvedValueOnce(ok)
      .mockResolvedValueOnce(ok)
      .mockResolvedValueOnce({ ...ok, exitCode: -1, spawnError: Object.assign(new Error('spawn /Users/dev/sdk/go/bin/go ENOENT'), { code: 'ENOENT' }) });
    const result = await handler('go:compile')({ sender: owner() }, 'package main\nfunc main() {}', {}, undefined, 'a');
    expect(result).toMatchObject({ success: false, kind: 'error', error: 'Go compiler could not start (ENOENT).' });
    expect(JSON.stringify(result)).not.toContain('/Users/dev');
  });

  it('detects again when go was switched to an older one while the app is open', async () => {
    const out = (stdout: string) => ({ ...ok, stdout });
    mocks.spawn
      .mockResolvedValueOnce(out('go version go1.27.1 test/test'))
      .mockResolvedValueOnce(out('/sdk/go1.27'))
      .mockResolvedValueOnce({ ...ok, exitCode: 1, stderr: 'go: go.mod requires go >= 1.27 (running go 1.24.0; GOTOOLCHAIN=local)' })
      .mockResolvedValueOnce(out('go version go1.24.0 test/test'))
      .mockResolvedValueOnce(out('/sdk/go1.24'))
      .mockResolvedValueOnce(ok);
    const result = await handler('go:compile')({ sender: owner() }, 'package main\nfunc main() {}', undefined, undefined, 'a');
    expect(result).toMatchObject({ success: true, goVersion: 'go version go1.24.0 test/test' });
    const mods = mocks.write.mock.calls.filter(([file]) => String(file).endsWith('go.mod')).map(([, text]) => text);
    expect(mods).toEqual([expect.stringContaining('go 1.27'), expect.stringContaining('go 1.24')]);
    expect(mocks.read).toHaveBeenCalledWith(expect.stringMatching(/go1\.24/), 'utf-8');
  });

  it('runs every go command on the toolchain the user chose, with time to download it', async () => {
    const out = (stdout: string) => ({ ...ok, stdout });
    mocks.spawn
      .mockResolvedValueOnce(out('go version go1.24.5 test/test'))
      .mockResolvedValueOnce(out('/mod/go1.24.5'))
      .mockResolvedValueOnce(ok);
    await handler('go:compile')({ sender: owner() }, 'package main\nfunc main() {}', { GOTOOLCHAIN: 'go1.24.5' }, undefined, 'a');
    const calls = mocks.spawn.mock.calls.map(([options]) => options);
    expect(calls.map((options) => options.env.GOTOOLCHAIN)).toEqual(['go1.24.5', 'go1.24.5', 'go1.24.5']);
    expect(calls.map((options) => options.timeoutMs)).toEqual([120_000, 120_000, 30_000]);
    expect(mocks.write.mock.calls.find(([file]) => String(file).endsWith('go.mod'))?.[1]).toContain('go 1.24');
  });

  it('checks availability on the installed Go, so only a cancellable compile can download', async () => {
    await handler('go:detect')({ sender: owner() }, { GOTOOLCHAIN: 'go1.24.5', GOFLAGS: '-v' });
    const { env, timeoutMs } = mocks.spawn.mock.calls[0]![0];
    expect(env).toMatchObject({ GOTOOLCHAIN: 'local', GOFLAGS: '-v' });
    expect(timeoutMs).toBe(5_000);
  });

  it('says which versions work when a downloaded toolchain has no wasm_exec.js', async () => {
    mocks.read.mockImplementation(async (file: string) => {
      if (String(file).endsWith('wasm_exec.js')) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return Buffer.from([0]);
    });
    const result = await handler('go:compile')({ sender: owner() }, 'package main', { GOTOOLCHAIN: 'go1.22.5' }, undefined, 'a');
    expect(result).toMatchObject({ kind: 'error', error: expect.stringContaining('go1.24 or newer') });
  });

  it('names the chosen toolchain when go cannot use it', async () => {
    mocks.spawn.mockResolvedValue({ ...ok, exitCode: 1, stderr: 'go: download go1.99.99: toolchain not available' });
    const result = await handler('go:compile')({ sender: owner() }, 'package main', { GOTOOLCHAIN: 'go1.99.99' }, undefined, 'a');
    expect(result).toMatchObject({ kind: 'error', error: expect.stringContaining('GOTOOLCHAIN=go1.99.99') });
  });

  it('rejects duplicate IDs and a foreign sender cannot stop the owner', async () => {
    const held = deferred<typeof ok>();
    mocks.spawn.mockReturnValueOnce(held.promise);
    const sender = owner();
    const run = handler('go:compile')({ sender }, 'package main\nfunc main() {}', {}, undefined, 'same');
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    expect(await handler('go:compile')({ sender }, 'package main\nfunc main() {}', {}, undefined, 'same')).toMatchObject({ success: false, kind: 'error' });
    expect(await handler('go:stop')({ sender: owner() }, 'same')).toEqual({ stopped: false });
    expect(mocks.spawn.mock.calls[0]![0].signal.aborted).toBe(false);
    sender.emit('destroyed');
    held.resolve(ok);
    expect(await run).toMatchObject({ kind: 'stopped' });
    expect(mocks.spawn).toHaveBeenCalledOnce();
  });

  it('stops while staging source and removes its private directory', async () => {
    const held = deferred<void>();
    mocks.write.mockReturnValueOnce(held.promise);
    const sender = owner();
    const run = handler('go:compile')({ sender }, 'package main\nfunc main() {}', {}, undefined, 'a');
    await vi.waitFor(() => expect(mocks.write).toHaveBeenCalledOnce());
    await handler('go:stop')({ sender }, 'a');
    held.resolve();
    expect(await run).toMatchObject({ kind: 'stopped' });
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    expect(mocks.rm).toHaveBeenCalledOnce();
  });

  it('stops before staging when toolchain detection resolves late', async () => {
    const held = deferred<typeof ok>();
    mocks.spawn.mockReturnValueOnce(held.promise);
    const sender = owner();
    const run = handler('go:compile')({ sender }, 'package main\nfunc main() {}', {}, undefined, 'a');
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    await handler('go:stop')({ sender }, 'a');
    held.resolve(ok);
    expect(await run).toMatchObject({ kind: 'stopped' });
    expect(mocks.write).not.toHaveBeenCalled();
    expect(mocks.rm).not.toHaveBeenCalled();
  });

  it.each([
    [{ SECRET: 42 }, undefined, 'run'],
    [[], undefined, 'run'],
    [{}, { stdoutTruncated: false }, 'run'],
    [{}, undefined, ''],
    [{}, undefined, {}],
  ])('rejects malformed options before effects: %j', async (env, messages, runId) => {
    expect(await handler('go:compile')({ sender: owner() }, 'package main\nfunc main() {}', env, messages, runId))
      .toMatchObject({ kind: 'error' });
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it('owner loss aborts a standalone settings detector as well', async () => {
    const held = deferred<typeof ok>();
    mocks.spawn.mockReturnValueOnce(held.promise);
    const sender = owner();
    const probe = handler('go:detect')({ sender }, {});
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    sender.emit('destroyed');
    expect(mocks.spawn.mock.calls[0]![0].signal.aborted).toBe(true);
    held.resolve(ok);
    expect(await probe).toMatchObject({ installed: false });
  });

  it.each(['stat', 'wasm', 'runtime'] as const)('does not return an executable artifact after Stop during %s read', async phase => {
    const held = deferred<unknown>();
    if (phase === 'stat') mocks.stat.mockReturnValueOnce(held.promise);
    else {
      if (phase === 'runtime') mocks.read.mockResolvedValueOnce(Buffer.from([0, 97, 115, 109]));
      mocks.read.mockReturnValueOnce(held.promise);
    }
    const sender = owner();
    const run = handler('go:compile')({ sender }, 'package main', {}, undefined, 'a');
    if (phase === 'stat') await vi.waitFor(() => expect(mocks.stat).toHaveBeenCalledOnce());
    else await vi.waitFor(() => expect(mocks.read).toHaveBeenCalledTimes(phase === 'runtime' ? 2 : 1));
    await handler('go:stop')({ sender }, 'a');
    held.resolve(phase === 'stat' ? { size: 8 } : phase === 'runtime' ? 'runtime' : Buffer.from([0]));
    const result = await run;
    expect(result).toMatchObject({ kind: 'stopped' });
    expect(result.wasmBytes).toBeUndefined();
    expect(mocks.read).toHaveBeenCalledTimes(phase === 'stat' ? 0 : phase === 'runtime' ? 2 : 1);
    expect(mocks.rm).toHaveBeenCalledOnce();
  });

  it('retains a typed WASM payload and runner-owned build target on success', async () => {
    const result = await handler('go:compile')({ sender: owner() }, 'package main', { GOOS: 'linux', GOARCH: 'amd64' });
    expect(result).toMatchObject({ success: true, kind: 'success', wasmExecJs: 'wasm runtime' });
    expect(result.wasmBytes).toBeInstanceOf(Uint8Array);
    expect([...result.wasmBytes]).toEqual([0, 97, 115, 109]);
    const build = mocks.spawn.mock.calls[2]![0];
    expect(build).toMatchObject({ command: 'go', args: ['build', '-o', path.join(build.cwd, 'main.wasm'), '.'], env: { GOOS: 'js', GOARCH: 'wasm' } });
  });

  it('rejects oversized WASM before reading its bytes', async () => {
    mocks.stat.mockResolvedValueOnce({ size: 10 * 1024 * 1024 + 1 });
    expect(await handler('go:compile')({ sender: owner() }, 'package main', {})).toMatchObject({ kind: 'error' });
    expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.rm).toHaveBeenCalledOnce();
  });

  it.each([null, {}, 123])('rejects malformed source %j before effects', async source => {
    expect(await handler('go:compile')({ sender: owner() }, source)).toMatchObject({ success: false, kind: 'error' });
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it.each([0, 1, 2])('reports timeout in phase %i instead of ordinary exit failure', async phase => {
    for (let i = 0; i < phase; i++) mocks.spawn.mockResolvedValueOnce(ok);
    mocks.spawn.mockResolvedValueOnce({ ...ok, timedOut: true, exitCode: -1 });
    const result = await handler('go:compile')({ sender: owner() }, 'package main\nfunc main() {}', {});
    expect(result).toMatchObject({ kind: 'timeout', success: false, timeoutMs: [5000, 5000, 30000][phase] });
    expect(mocks.spawn).toHaveBeenCalledTimes(phase + 1);
  });
});

describe('Go compile error budget', () => {
  it('bounds a multibyte failure message to the UTF-8 compile budget with its marker', async () => {
    // 300k pairs of a BMP and an astral character: 2.1 MB of UTF-8 but only
    // 900k UTF-16 code units, which a code-unit cap would have let through.
    mocks.write.mockRejectedValueOnce(new Error('漢😀'.repeat(300_000)));
    const result = await handler('go:compile')(
      { sender: owner() },
      'package main\nfunc main() {}',
      {},
      { compileOutputTruncated: '[Kompilierausgabe gekürzt]' },
      'budget'
    );
    expect(result).toMatchObject({ success: false, kind: 'error' });
    const error = (result as { error: string }).error;
    expect(Buffer.byteLength(error, 'utf8')).toBeLessThanOrEqual(1024 * 1024);
    expect(error.endsWith('\n[Kompilierausgabe gekürzt]')).toBe(true);
    expect(error.includes('�')).toBe(false);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(error)).toBe(false);
  });

  it('keeps a short failure message unchanged', async () => {
    mocks.write.mockRejectedValueOnce(new Error('disk full é漢😀'));
    expect(
      await handler('go:compile')({ sender: owner() }, 'package main\nfunc main() {}', {}, undefined, 'short')
    ).toMatchObject({ success: false, kind: 'error', error: 'disk full é漢😀' });
  });
});
