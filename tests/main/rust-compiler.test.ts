/**
 * Rust compile + run env merge under the minimal allowlist.
 *
 * Same shape as go-compiler.test.ts, minus the runner-owned keys:
 * Rust does not claim any env variables for itself, so the user env
 * is the last tier in the merge.
 */

import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const electronMocks = vi.hoisted(() => ({
  mockHandle: vi.fn(),
}));

const cpMocks = vi.hoisted(() => ({ execFile: vi.fn(), spawn: vi.fn() }));

vi.mock('electron', () => ({
  ipcMain: {
    handle: electronMocks.mockHandle,
  },
}));

vi.mock('node:child_process', () => ({
  default: { execFile: cpMocks.execFile, spawn: cpMocks.spawn },
  execFile: cpMocks.execFile,
  spawn: cpMocks.spawn,
}));

import { registerRustHandlers, resolveRustRunEnv } from '../../src/main/rust-compiler';

describe('main rust compiler env resolver (minimal allowlist)', () => {
  const SECRET = 'LINGUA_SMOKE_SECRET';
  const INJECTED = 'LINGUA_TEST_RUST_INJECT';
  const ALLOWED = 'CARGO_HOME';
  const savedAllowed = process.env[ALLOWED];

  beforeEach(() => {
    process.env[SECRET] = '__lingua_smoke_secret__';
    process.env[ALLOWED] = '/home/test/.cargo';
    delete process.env[INJECTED];
  });

  afterEach(() => {
    delete process.env[SECRET];
    delete process.env[INJECTED];
    if (savedAllowed === undefined) {
      delete process.env[ALLOWED];
    } else {
      process.env[ALLOWED] = savedAllowed;
    }
  });

  it('drops non-allowlisted host keys (the secret-leak gate)', () => {
    const resolved = resolveRustRunEnv();
    expect('LINGUA_SMOKE_SECRET' in resolved).toBe(false);
    expect(resolved[ALLOWED]).toBe('/home/test/.cargo');
  });

  it('layers user env on top of the allowlisted host env', () => {
    const resolved = resolveRustRunEnv({ [INJECTED]: 'user-value' });
    expect(resolved[INJECTED]).toBe('user-value');
    expect(resolved[ALLOWED]).toBe('/home/test/.cargo');
  });

  it('lets user env override allowlisted host keys', () => {
    const resolved = resolveRustRunEnv({ [ALLOWED]: '/override/cargo' });
    expect(resolved[ALLOWED]).toBe('/override/cargo');
  });

  it('drops non-string user values defensively', () => {
    const resolved = resolveRustRunEnv({
      [INJECTED]: 'ok',
      // @ts-expect-error — simulate a tampered IPC payload
      BAD: 42,
    });
    expect(resolved[INJECTED]).toBe('ok');
    expect('BAD' in resolved).toBe(false);
  });

  it('produces only the allowlisted host env when userEnv is undefined', () => {
    const resolved = resolveRustRunEnv();
    expect(resolved[ALLOWED]).toBe('/home/test/.cargo');
    expect('LINGUA_SMOKE_SECRET' in resolved).toBe(false);
  });

  it('lets user-set RUSTFLAGS / RUSTC_WRAPPER through (no runner-owned overrides for Rust)', () => {
    // The user explicitly opts into RUSTFLAGS via the user env
    // tier; the resolver must not strip it. Compare to Go where GOOS
    // / GOARCH are runner-owned.
    const resolved = resolveRustRunEnv({
      RUSTC_WRAPPER: '/usr/local/bin/sccache',
      RUSTFLAGS: '-C opt-level=0',
    });
    expect(resolved.RUSTC_WRAPPER).toBe('/usr/local/bin/sccache');
    expect(resolved.RUSTFLAGS).toBe('-C opt-level=0');
  });
});

describe('main rust compiler IPC registration', () => {
  beforeEach(() => {
    electronMocks.mockHandle.mockClear();
  });

  it('registers rust IPC handlers', () => {
    registerRustHandlers();

    expect(electronMocks.mockHandle).toHaveBeenCalledWith(
      'rust:detect',
      expect.any(Function)
    );
    expect(electronMocks.mockHandle).toHaveBeenCalledWith(
      'rust:run',
      expect.any(Function)
    );
  });
});

type RustRunHandler = (
  event: unknown,
  sourceCode: string,
  userEnv?: Record<string, string>,
  messages?: undefined,
  runId?: undefined,
  edition?: string
) => Promise<{ success: boolean; exitCode: number }>;

function createRunChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: ReturnType<typeof vi.fn>;
    pid?: number;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn(() => true);
  return child;
}

describe('rust:run compile + execute contract', () => {
  beforeEach(() => {
    electronMocks.mockHandle.mockClear();
    cpMocks.spawn.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function handlerFor(channel: string): RustRunHandler {
    const entry = electronMocks.mockHandle.mock.calls.find(
      (call) => call[0] === channel
    );
    if (!entry) throw new Error(`Missing handler for ${channel}`);
    return entry[1] as RustRunHandler;
  }

  it('compiles with --edition 2021 and tears the run down via SIGTERM then SIGKILL on timeout', async () => {
    vi.useFakeTimers();
    const child = createRunChild();
    const completed = () => {
      const child = createRunChild();
      queueMicrotask(() => { child.stdout.emit('data', Buffer.from('rustc 1.80.0')); child.emit('close', 0); });
      return child;
    };
    cpMocks.spawn.mockImplementationOnce(completed).mockImplementationOnce(completed).mockReturnValue(child);

    registerRustHandlers();
    const run = handlerFor('rust:run');
    const promise = run({}, 'fn main() { loop {} }');

    await vi.waitFor(() => expect(cpMocks.spawn).toHaveBeenCalledTimes(3));

    // The compile invocation must pin the edition: rustc defaults to 2015
    // without the flag while rustfmt formats as 2021 — the regression this
    // test locks (shared RUST_EDITION constant).
    const compileCall = cpMocks.spawn.mock.calls.find(
      (call) => Array.isArray(call[1]) && call[1].includes('-o')
    );
    expect(compileCall).toBeDefined();
    expect(compileCall![1].slice(0, 2)).toEqual(['--edition', '2021']);

    // POSIX: the user binary is spawned as a process-group leader so a
    // timeout can fell the whole tree, not only the direct child.
    if (process.platform !== 'win32') {
      expect(cpMocks.spawn).toHaveBeenCalledWith(
        expect.any(String),
        [],
        expect.objectContaining({ detached: true })
      );
    }

    // Run timeout (30s) sends SIGTERM; the 200ms escalation window then
    // sends SIGKILL — spawn's old built-in timeout only ever SIGTERMed,
    // which a signal-ignoring binary survives forever.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(200);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');

    child.emit('close', null);
    await expect(promise).resolves.toMatchObject({
      success: false,
      exitCode: -1,
      kind: 'timeout',
      timeoutMs: 30_000,
    });
  });

  it('compiles with --edition 2024 when rustc 1.85+ is detected', async () => {
    vi.resetModules();
    const { registerRustHandlers: freshRegister } = await import('../../src/main/rust-compiler');
    const makeDone = (stdout: string) => {
      const child = createRunChild();
      queueMicrotask(() => {
        if (stdout) child.stdout.emit('data', Buffer.from(stdout));
        child.emit('close', 0);
      });
      return child;
    };
    cpMocks.spawn
      .mockImplementationOnce(() => makeDone('rustc 1.85.0 (4d91de4e4 2025-02-17)\n'))
      .mockImplementationOnce(() => makeDone(''))
      .mockImplementationOnce(() => makeDone('ok\n'));

    freshRegister();
    const run = handlerFor('rust:run');
    const res = await run({}, 'fn main() {}');
    expect(res).toMatchObject({ success: true, stdout: 'ok\n' });

    const compileCall = cpMocks.spawn.mock.calls.find(
      (call) => Array.isArray(call[1]) && call[1].includes('-o')
    );
    expect(compileCall).toBeDefined();
    expect(compileCall![1].slice(0, 2)).toEqual(['--edition', '2024']);
  });

  it.each([['2021', '2021'], ['9999', '2024']])('compiles edition %s from Settings as %s', async (picked, expected) => {
    vi.resetModules();
    const { registerRustHandlers: freshRegister } = await import('../../src/main/rust-compiler');
    for (const stdout of ['rustc 1.100.0\n', '', 'ok\n']) {
      cpMocks.spawn.mockImplementationOnce(() => {
        const child = createRunChild();
        queueMicrotask(() => {
          if (stdout) child.stdout.emit('data', Buffer.from(stdout));
          child.emit('close', 0);
        });
        return child;
      });
    }
    freshRegister();
    await handlerFor('rust:run')({}, 'fn main() {}', undefined, undefined, undefined, picked);
    const compile = cpMocks.spawn.mock.calls.find((call) => call[1].includes('-o'));
    expect(compile![1].slice(0, 2)).toEqual(['--edition', expected]);
  });

  it('detects again when rustc was switched to an older one while the app is open', async () => {
    vi.resetModules();
    const { registerRustHandlers: freshRegister } = await import('../../src/main/rust-compiler');
    const done = (code: number, stdout: string, stderr = '') => () => {
      const child = createRunChild();
      queueMicrotask(() => {
        if (stdout) child.stdout.emit('data', Buffer.from(stdout));
        if (stderr) child.stderr.emit('data', Buffer.from(stderr));
        child.emit('close', code);
      });
      return child;
    };
    const refusal =
      'error: the crate requires edition 2024, but the latest edition supported by this Rust version is 2021\n';
    cpMocks.spawn
      .mockImplementationOnce(done(0, 'rustc 1.100.0\n'))
      .mockImplementationOnce(done(1, '', refusal))
      .mockImplementationOnce(done(0, 'rustc 1.80.1\n'))
      .mockImplementationOnce(done(0, ''))
      .mockImplementationOnce(done(0, 'ok\n'));

    freshRegister();
    const res = await handlerFor('rust:run')({}, 'fn main() {}');
    expect(res).toMatchObject({ success: true, stdout: 'ok\n' });
    const editions = cpMocks.spawn.mock.calls.filter((call) => call[1].includes('-o')).map((call) => call[1][1]);
    expect(editions).toEqual(['2024', '2021']);
  });
});
