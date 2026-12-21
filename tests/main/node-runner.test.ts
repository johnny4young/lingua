import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const handlers = new Map<string, unknown>();
  const execFileAsync = vi.fn();
  const execFile = Object.assign(vi.fn(), {
    [Symbol.for('nodejs.util.promisify.custom')]: execFileAsync,
  });
  return {
    handlers,
    execFile,
    execFileAsync,
    spawn: vi.fn(),
    writeFile: vi.fn(),
    getPath: vi.fn(() => '/tmp/lingua-node-test'),
    probeSignals: [] as AbortSignal[],
  };
});

vi.mock('../../src/main/runners/spawnNativeRun', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/main/runners/spawnNativeRun')>();
  const { mockNativeVersionProbe } = await import('../utils/mockNativeVersionProbe');
  return {
    ...actual,
    spawnNativeRun: mockNativeVersionProbe(
      actual.spawnNativeRun,
      (command, args, options) => mocks.execFileAsync(command, args, options),
      signal => {
        if (signal) mocks.probeSignals.push(signal);
      }
    ),
  };
});

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const mocked = { ...actual, writeFile: (...args: Parameters<typeof actual.writeFile>) => mocks.writeFile(...args) };
  return { ...mocked, default: mocked };
});

vi.mock('electron', () => ({
  app: {
    getPath: mocks.getPath,
  },
  ipcMain: {
    handle: (channel: string, handler: unknown) => {
      mocks.handlers.set(channel, handler);
    },
  },
}));

vi.mock('node:child_process', () => ({
  default: {
    execFile: mocks.execFile,
    spawn: mocks.spawn,
  },
  execFile: mocks.execFile,
  spawn: mocks.spawn,
}));

type NodeRunHandler = (
  event: unknown,
  source: unknown,
  options?: unknown
) => Promise<NodeRunResult>;

type NodeStopHandler = (
  event: unknown,
  runId?: unknown
) => Promise<{ stopped: boolean }>;

function handlerFor<T>(channel: string): T {
  const handler = mocks.handlers.get(channel);
  if (!handler) throw new Error(`Missing handler for ${channel}`);
  return handler as T;
}

function createChildProcess() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    stdin: {
      // `on` mirrors the runtime contract: the runner attaches a stdin
      // 'error' listener (async EPIPE guard) before writing.
      on: ReturnType<typeof vi.fn>;
      write: ReturnType<typeof vi.fn>;
      end: ReturnType<typeof vi.fn>;
    };
    kill: ReturnType<typeof vi.fn>;
    pid?: number;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = {
    on: vi.fn(),
    write: vi.fn(),
    end: vi.fn(),
  };
  child.kill = vi.fn(() => true);
  return child;
}

describe('main node runner', () => {
  let tempRoot: string;
  let savedHome: string | undefined;

  beforeEach(async () => {
    vi.resetModules();
    mocks.handlers.clear();
    const actualFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    mocks.writeFile.mockReset().mockImplementation(actualFs.writeFile);
    mocks.execFile.mockReset();
    mocks.execFileAsync.mockReset();
    mocks.execFileAsync.mockResolvedValue({ stdout: 'v24.11.1\n', stderr: '' });
    mocks.probeSignals.length = 0;
    mocks.spawn.mockReset();
    mocks.getPath.mockReturnValue('/tmp/lingua-node-test');
    savedHome = process.env.HOME;
    tempRoot = await mkdtemp(path.join(os.tmpdir(), 'lingua-node-runner-'));
  });

  afterEach(async () => {
    if (savedHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = savedHome;
    }
    await rm(tempRoot, { recursive: true, force: true });
  });

  it('resolves cwd to the nearest node_modules ancestor for saved files', async () => {
    const project = path.join(tempRoot, 'project');
    const src = path.join(project, 'src', 'nested');
    await mkdir(path.join(project, 'node_modules'), { recursive: true });
    await mkdir(src, { recursive: true });

    const { resolveNodeCwd } = await import('../../src/main/node-runner');

    await expect(resolveNodeCwd(path.join(src, 'index.js'))).resolves.toBe(
      project
    );
  });

  it('anchors cwd at the nearest package.json even without node_modules or with an outer stray node_modules', async () => {
    const outer = path.join(tempRoot, 'outer');
    const project = path.join(outer, 'fresh-clone');
    const src = path.join(project, 'src', 'nested');
    await mkdir(path.join(outer, 'node_modules'), { recursive: true });
    await mkdir(src, { recursive: true });
    await writeFile(path.join(project, 'package.json'), '{"name":"fresh"}', 'utf-8');

    const { resolveNodeCwd } = await import('../../src/main/node-runner');

    await expect(resolveNodeCwd(path.join(src, 'index.ts'))).resolves.toBe(
      project
    );
  });

  it('keeps a hoisted workspace root whose node_modules sits above the nearest manifest', async () => {
    const root = path.join(tempRoot, 'workspace');
    const pkgSrc = path.join(root, 'packages', 'foo', 'src');
    const buildToolSrc = path.join(root, 'app', 'src');
    await mkdir(path.join(root, 'node_modules'), { recursive: true });
    await mkdir(pkgSrc, { recursive: true });
    await mkdir(buildToolSrc, { recursive: true });
    await writeFile(path.join(root, 'package.json'), '{"name":"ws","workspaces":["packages/*"]}', 'utf-8');
    await writeFile(path.join(root, 'packages', 'foo', 'package.json'), '{"name":"foo"}', 'utf-8');
    await writeFile(path.join(buildToolSrc, 'package.json'), '{"sideEffects":false}', 'utf-8');

    const { resolveNodeCwd } = await import('../../src/main/node-runner');

    await expect(resolveNodeCwd(path.join(pkgSrc, 'a.ts'))).resolves.toBe(root);
    await expect(resolveNodeCwd(path.join(buildToolSrc, 'b.ts'))).resolves.toBe(root);
  });

  it('falls back to Electron temp for unsaved Scratchpad runs', async () => {
    const { resolveNodeCwd } = await import('../../src/main/node-runner');

    await expect(resolveNodeCwd()).resolves.toBe('/tmp/lingua-node-test');
  });

  it('registers run, detect, and stop IPC handlers', async () => {
    const { registerNodeJSHandlers } = await import('../../src/main/node-runner');
    registerNodeJSHandlers();

    expect(mocks.handlers.get('node:detect')).toBeTypeOf('function');
    expect(mocks.handlers.get('node:run')).toBeTypeOf('function');
    expect(mocks.handlers.get('node:stop')).toBeTypeOf('function');
  });

  it('rejects malformed IPC source without spawning a child', async () => {
    const { registerNodeJSHandlers } = await import('../../src/main/node-runner');
    registerNodeJSHandlers();

    const run = handlerFor<NodeRunHandler>('node:run');
    const result = await run({}, 42, {});

    expect(result.kind).toBe('error');
    expect(result.error).toMatch(/invalid source/i);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('threads filePath cwd, stdin, env, and runId through node:run', async () => {
    const project = path.join(tempRoot, 'project');
    const src = path.join(project, 'src');
    await mkdir(path.join(project, 'node_modules'), { recursive: true });
    await mkdir(src, { recursive: true });
    await writeFile(path.join(project, 'package.json'), '{"type":"module"}', 'utf-8');
    const child = createChildProcess();
    mocks.spawn.mockReturnValue(child);

    const { registerNodeJSHandlers } = await import('../../src/main/node-runner');
    registerNodeJSHandlers();
    const run = handlerFor<NodeRunHandler>('node:run');
    const promise = run({}, 'console.log(process.cwd())', {
      runId: 'run-1',
      filePath: path.join(src, 'index.js'),
      timeoutMs: 5_000,
      userEnv: { NODE_PATH: '/custom/node_modules', BAD: 42 },
      stdin: 'hello\n',
    });

    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    child.stdout.emit('data', Buffer.from('ok\n'));
    child.emit('close', 0);

    await expect(promise).resolves.toMatchObject({
      kind: 'success',
      stdout: 'ok\n',
    });
    expect(mocks.spawn).toHaveBeenCalledWith(
      'node',
      ['--input-type=module', "--eval=console.log(process.cwd())"],
      expect.objectContaining({
        cwd: project,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: expect.objectContaining({ NODE_PATH: '/custom/node_modules' }),
      })
    );
    expect(child.stdin.write).toHaveBeenCalledWith('hello\n');
    expect(child.stdin.end).toHaveBeenCalled();
  });

  it('exposes the Scratchpad npm cache only when no project package.json owns the run', async () => {
    const userData = path.join(tempRoot, 'user-data');
    const cache = path.join(userData, 'scratchpad-packages', 'node_modules');
    const freshSrc = path.join(tempRoot, 'fresh-clone', 'src');
    const loose = path.join(tempRoot, 'loose');
    await mkdir(cache, { recursive: true });
    await mkdir(freshSrc, { recursive: true });
    await mkdir(loose, { recursive: true });
    await writeFile(path.join(tempRoot, 'fresh-clone', 'package.json'), '{"name":"fresh"}', 'utf-8');
    mocks.getPath.mockReturnValue(userData);

    const { registerNodeJSHandlers } = await import('../../src/main/node-runner');
    registerNodeJSHandlers();
    const run = handlerFor<NodeRunHandler>('node:run');
    const nodePathFor = async (filePath: string, runId: string) => {
      const child = createChildProcess();
      mocks.spawn.mockReset().mockReturnValue(child);
      const promise = run({}, 'require("dayjs")', { runId, filePath, timeoutMs: 5_000 });
      await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
      child.emit('close', 0);
      await promise;
      return (mocks.spawn.mock.calls[0]![2] as { env: NodeJS.ProcessEnv }).env.NODE_PATH;
    };

    await expect(nodePathFor(path.join(loose, 'a.js'), 'run-loose')).resolves.toBe(cache);
    await expect(nodePathFor(path.join(freshSrc, 'a.js'), 'run-fresh')).resolves.toBeUndefined();
  });

  it('spawns node.exe from an absolute PATH entry on Windows, never the project cwd', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const toolDir = path.join(tempRoot, 'node-bin');
    await mkdir(toolDir, { recursive: true });
    await writeFile(path.join(toolDir, 'node.exe'), '');
    vi.stubEnv('PATH', toolDir);
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const child = createChildProcess();
      mocks.spawn.mockReturnValue(child);
      const { registerNodeJSHandlers } = await import('../../src/main/node-runner');
      registerNodeJSHandlers();
      const run = handlerFor<NodeRunHandler>('node:run');
      const promise = run({}, 'console.log(1)', { timeoutMs: 5_000 });
      await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
      expect(mocks.spawn.mock.calls[0]![0]).toBe(path.join(toolDir, 'node.exe'));
      child.emit('close', 0);
      await expect(promise).resolves.toMatchObject({ kind: 'success' });

      vi.stubEnv('PATH', tempRoot);
      mocks.spawn.mockClear();
      await expect(run({}, 'console.log(1)', { timeoutMs: 5_000 })).resolves.toMatchObject({
        kind: 'missing-binary',
      });
      expect(mocks.spawn).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, 'platform', platform);
      vi.unstubAllEnvs();
    }
  });

  it('keeps stdin open in interactive mode and streams writes by runId', async () => {
    const child = createChildProcess();
    mocks.spawn.mockReturnValue(child);

    const mod = await import('../../src/main/node-runner');
    mod.registerNodeJSHandlers();
    const run = handlerFor<NodeRunHandler>('node:run');
    const promise = run({}, 'process.stdin.resume()', {
      runId: 'run-int',
      timeoutMs: 5_000,
      stdin: 'first\n',
      interactive: true,
    });

    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    // Initial buffer written, but stdin is NOT closed while interactive.
    expect(child.stdin.write).toHaveBeenCalledWith('first\n');
    expect(child.stdin.end).not.toHaveBeenCalled();

    // A later write routes to the same child by runId.
    expect(mod.writeNodeStdin('run-int', 'second\n')).toEqual({ written: true });
    expect(child.stdin.write).toHaveBeenCalledWith('second\n');

    // Unknown runId is a quiet no-op.
    expect(mod.writeNodeStdin('nope', 'x')).toEqual({ written: false });

    // Closing ends the stream and deregisters it.
    expect(mod.closeNodeStdin('run-int')).toEqual({ closed: true });
    expect(child.stdin.end).toHaveBeenCalled();
    expect(mod.writeNodeStdin('run-int', 'after')).toEqual({ written: false });

    child.emit('close', 0);
    await expect(promise).resolves.toMatchObject({ kind: 'success' });
  });

  it('streams live stdout/stderr chunks to the sender during interactive runs', async () => {
    const child = createChildProcess();
    mocks.spawn.mockReturnValue(child);
    const sender = Object.assign(new EventEmitter(), { isDestroyed: vi.fn(() => false), send: vi.fn() });

    const mod = await import('../../src/main/node-runner');
    mod.registerNodeJSHandlers();
    const run = handlerFor<NodeRunHandler>('node:run');
    const promise = run({ sender }, 'process.stdin.resume()', {
      runId: 'run-stream',
      timeoutMs: 5_000,
      interactive: true,
    });

    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    child.stdout.emit('data', Buffer.from('live-out'));
    child.stderr.emit('data', Buffer.from('live-err'));

    expect(sender.send).toHaveBeenCalledWith('runtime:output-chunk', {
      runId: 'run-stream',
      stream: 'stdout',
      chunk: 'live-out',
    });
    expect(sender.send).toHaveBeenCalledWith('runtime:output-chunk', {
      runId: 'run-stream',
      stream: 'stderr',
      chunk: 'live-err',
    });

    child.emit('close', 0);
    await expect(promise).resolves.toMatchObject({ kind: 'success' });
  });

  it('does not stream chunks for non-interactive runs', async () => {
    const child = createChildProcess();
    mocks.spawn.mockReturnValue(child);
    const sender = Object.assign(new EventEmitter(), { isDestroyed: vi.fn(() => false), send: vi.fn() });

    const mod = await import('../../src/main/node-runner');
    mod.registerNodeJSHandlers();
    const run = handlerFor<NodeRunHandler>('node:run');
    const promise = run({ sender }, 'console.log(1)', {
      runId: 'run-batch',
      timeoutMs: 5_000,
    });

    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    child.stdout.emit('data', Buffer.from('batched'));
    child.emit('close', 0);

    await expect(promise).resolves.toMatchObject({ kind: 'success', stdout: 'batched' });
    expect(sender.send).not.toHaveBeenCalled();
  });

  it('non-interactive runs close stdin immediately and reject stream writes', async () => {
    const child = createChildProcess();
    mocks.spawn.mockReturnValue(child);

    const mod = await import('../../src/main/node-runner');
    mod.registerNodeJSHandlers();
    const run = handlerFor<NodeRunHandler>('node:run');
    const promise = run({}, 'console.log(1)', { runId: 'run-plain', timeoutMs: 5_000 });

    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    expect(child.stdin.end).toHaveBeenCalled();
    expect(mod.writeNodeStdin('run-plain', 'x')).toEqual({ written: false });

    child.emit('close', 0);
    await expect(promise).resolves.toMatchObject({ kind: 'success' });
  });

  it('runs unsaved JavaScript import snippets as ESM without package config', async () => {
    const child = createChildProcess();
    mocks.spawn.mockReturnValue(child);

    const { registerNodeJSHandlers } = await import('../../src/main/node-runner');
    registerNodeJSHandlers();
    const run = handlerFor<NodeRunHandler>('node:run');
    const source =
      "import { randomInt } from 'crypto';\nconsole.log(randomInt(36 ** 6));";
    const promise = run({}, source, {});

    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    child.emit('close', 0);
    await expect(promise).resolves.toMatchObject({ kind: 'success' });

    expect(mocks.spawn).toHaveBeenCalledWith(
      'node',
      ['--input-type=module', `--eval=${source}`],
      expect.any(Object)
    );
  });

  it('runs top-level await snippets as ESM without package config', async () => {
    const child = createChildProcess();
    mocks.spawn.mockReturnValue(child);

    const { registerNodeJSHandlers } = await import('../../src/main/node-runner');
    registerNodeJSHandlers();
    const run = handlerFor<NodeRunHandler>('node:run');
    const source = 'console.log(await Promise.resolve(42));';
    const promise = run({}, source, {});

    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    child.emit('close', 0);
    await expect(promise).resolves.toMatchObject({ kind: 'success' });

    expect(mocks.spawn).toHaveBeenCalledWith(
      'node',
      ['--input-type=module', `--eval=${source}`],
      expect.any(Object)
    );
  });

  it('passes -e for empty source so Node does not reject --eval=', async () => {
    const child = createChildProcess();
    mocks.spawn.mockReturnValue(child);

    const { registerNodeJSHandlers } = await import('../../src/main/node-runner');
    registerNodeJSHandlers();
    const run = handlerFor<NodeRunHandler>('node:run');
    const promise = run({}, '', {});

    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    child.emit('close', 0);
    await expect(promise).resolves.toMatchObject({ kind: 'success' });

    expect(mocks.spawn).toHaveBeenCalledWith(
      'node',
      ['--input-type=commonjs', '-e', ''],
      expect.any(Object)
    );
  });

  it('lets explicit CommonJS extensions override package ESM defaults', async () => {
    const project = path.join(tempRoot, 'project');
    await mkdir(project, { recursive: true });
    await writeFile(path.join(project, 'package.json'), '{"type":"module"}', 'utf-8');
    const child = createChildProcess();
    mocks.spawn.mockReturnValue(child);

    const { registerNodeJSHandlers } = await import('../../src/main/node-runner');
    registerNodeJSHandlers();
    const run = handlerFor<NodeRunHandler>('node:run');
    const promise = run({}, "const fs = require('node:fs'); console.log(Boolean(fs));", {
      filePath: path.join(project, 'index.cjs'),
    });

    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    child.emit('close', 0);
    await expect(promise).resolves.toMatchObject({ kind: 'success' });

    expect(mocks.spawn).toHaveBeenCalledWith(
      'node',
      [
        '--input-type=commonjs',
        "--eval=const fs = require('node:fs'); console.log(Boolean(fs));",
      ],
      expect.objectContaining({ cwd: project })
    );
  });

  it('caches a missing Node but probes again after a failed check', async () => {
    process.env.HOME = tempRoot;
    const { detectNode } = await import('../../src/main/node-runner');
    mocks.execFileAsync.mockImplementation(async () => {
      throw Object.assign(new Error('spawn node ENOENT'), { code: 'ENOENT' });
    });
    await expect(detectNode()).resolves.toMatchObject({ installed: false, reason: 'missing' });
    const probesAfterMissing = mocks.execFileAsync.mock.calls.length;
    await expect(detectNode()).resolves.toMatchObject({ reason: 'missing' });
    expect(mocks.execFileAsync.mock.calls.length).toBe(probesAfterMissing);

    mocks.execFileAsync.mockImplementation(async () => {
      throw new Error('version probe timed out');
    });
    await expect(detectNode(undefined, true)).resolves.toMatchObject({
      installed: false,
      reason: 'check-failed',
    });
    mocks.execFileAsync.mockResolvedValue({ stdout: 'v24.11.1\n', stderr: '' });
    await expect(detectNode()).resolves.toMatchObject({ installed: true, version: 'v24.11.1' });
  });

  it('reuses a found Node for a Run env but probes again when the last answer was missing', async () => {
    process.env.HOME = tempRoot;
    const { detectNode } = await import('../../src/main/node-runner');
    mocks.execFileAsync.mockImplementation(async () => {
      throw Object.assign(new Error('spawn node ENOENT'), { code: 'ENOENT' });
    });
    await expect(detectNode({})).resolves.toMatchObject({ reason: 'missing' });
    const probesWhileMissing = mocks.execFileAsync.mock.calls.length;

    // Installed since: the next Run must notice without a forced detection.
    mocks.execFileAsync.mockResolvedValue({ stdout: 'v26.14.0\n', stderr: '' });
    await expect(detectNode({})).resolves.toMatchObject({ installed: true });
    const probesAfterFound = mocks.execFileAsync.mock.calls.length;
    expect(probesAfterFound).toBeGreaterThan(probesWhileMissing);

    await expect(detectNode({})).resolves.toMatchObject({ installed: true });
    expect(mocks.execFileAsync.mock.calls.length).toBe(probesAfterFound);
  });

  it('does not turn a failed Node version check into install guidance on Run', async () => {
    process.env.HOME = tempRoot;
    mocks.execFileAsync.mockRejectedValue(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
    const { registerNodeJSHandlers } = await import('../../src/main/node-runner');
    registerNodeJSHandlers();
    const run = handlerFor<NodeRunHandler>('node:run');
    const result = await run({}, 'console.log(1)');
    expect(result.kind).toBe('error');
    expect(result.error).toMatch(/check failed/i);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('falls back to a user-level fnm Node binary when GUI PATH cannot find node', async () => {
    process.env.HOME = tempRoot;
    const fallbackNode = path.join(
      tempRoot,
      '.local',
      'share',
      'fnm',
      'aliases',
      'default',
      'bin',
      'node'
    );
    await mkdir(path.dirname(fallbackNode), { recursive: true });
    await writeFile(fallbackNode, '');
    mocks.execFileAsync.mockImplementation(async (command: string) => {
      if (command === 'node') throw new Error('ENOENT');
      if (command === fallbackNode) {
        return { stdout: 'v24.15.0\n', stderr: '' };
      }
      throw new Error(`Unexpected command: ${command}`);
    });
    const child = createChildProcess();
    mocks.spawn.mockReturnValue(child);

    const { detectNode, registerNodeJSHandlers } = await import(
      '../../src/main/node-runner'
    );

    await expect(detectNode(undefined, true)).resolves.toMatchObject({
      installed: true,
      binary: fallbackNode,
      version: 'v24.15.0',
    });

    registerNodeJSHandlers();
    const run = handlerFor<NodeRunHandler>('node:run');
    const promise = run({}, 'console.log(process.version)', {});

    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    child.emit('close', 0);
    await expect(promise).resolves.toMatchObject({ kind: 'success' });

    const spawnOptions = mocks.spawn.mock.calls[0]?.[2] as
      | { env?: NodeJS.ProcessEnv }
      | undefined;
    expect(mocks.spawn).toHaveBeenCalledWith(
      fallbackNode,
      ['--input-type=commonjs', "--eval=console.log(process.version)"],
      expect.any(Object)
    );
    expect(spawnOptions?.env?.PATH?.split(path.delimiter)[0]).toBe(
      path.dirname(fallbackNode)
    );
  });

  it.runIf(process.platform !== 'win32')(
    'spawns a detached process-group leader on POSIX and group-kills the tree on stop',
    async () => {
      const child = createChildProcess();
      child.pid = 4242;
      mocks.spawn.mockReturnValue(child);
      const processKill = vi
        .spyOn(process, 'kill')
        .mockImplementation(() => true);

      try {
        const { registerNodeJSHandlers } = await import(
          '../../src/main/node-runner'
        );
        registerNodeJSHandlers();
        const run = handlerFor<NodeRunHandler>('node:run');
        const stop = handlerFor<NodeStopHandler>('node:stop');

        const promise = run({}, 'setInterval(() => {}, 1000)', {
          runId: 'run-tree',
          timeoutMs: 30_000,
        });
        await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));

        expect(mocks.spawn).toHaveBeenCalledWith(
          'node',
          expect.any(Array),
          expect.objectContaining({ detached: true })
        );

        await expect(stop({}, 'run-tree')).resolves.toEqual({ stopped: true });
        // The whole process group (-pid) gets the signal, not just the
        // direct child — user code that forked must die with it.
        expect(processKill).toHaveBeenCalledWith(-4242, 'SIGTERM');
        expect(child.kill).not.toHaveBeenCalled();

        child.emit('close', null);
        await expect(promise).resolves.toMatchObject({ kind: 'stopped' });
      } finally {
        processKill.mockRestore();
      }
    }
  );

  it('owns Stop before runtime detection completes and never spawns cancelled source', async () => {
    mocks.spawn.mockImplementation(() => { throw new Error('Unexpected child spawn'); });
    let completeDetection!: (value: { stdout: string; stderr: string }) => void;
    mocks.execFileAsync.mockImplementationOnce(() => new Promise(resolve => {
      completeDetection = resolve;
    }));
    const { registerNodeJSHandlers } = await import('../../src/main/node-runner');
    registerNodeJSHandlers();
    const run = handlerFor<NodeRunHandler>('node:run');
    const stop = handlerFor<NodeStopHandler>('node:stop');
    const pending = run({}, 'console.log("cancelled")', { runId: 'preparing' });
    await vi.waitFor(() => expect(completeDetection).toBeTypeOf('function'));
    const stopped = await stop({}, 'preparing');
    expect(mocks.probeSignals).toHaveLength(1);
    expect(mocks.probeSignals[0]?.aborted).toBe(true);
    completeDetection({ stdout: 'v24.11.1\n', stderr: '' });
    const result = await pending;
    expect(stopped).toEqual({ stopped: true });
    expect(result.kind).toBe('stopped');
    expect(mocks.spawn).not.toHaveBeenCalled();
    await expect(stop({}, 'preparing')).resolves.toEqual({ stopped: false });
  });

  it.each([false, true])('cleans cancelled staging and preserves the next Stop owner (write fails: %s)', async (fails) => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const { writeFile: realWrite } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let stagedPath: string | undefined;
    const write = mocks.writeFile.mockImplementationOnce(async (...args: Parameters<typeof realWrite>) => {
      stagedPath = String(args[0]);
      await held;
      if (fails) throw new Error('staging failed');
      await realWrite(...args);
    });
    const child = createChildProcess();
    mocks.spawn.mockReturnValue(child);
    try {
      const { registerNodeJSHandlers } = await import('../../src/main/node-runner');
      registerNodeJSHandlers();
      const run = handlerFor<NodeRunHandler>('node:run');
      const stop = handlerFor<NodeStopHandler>('node:stop');
      const old = run({}, `/*${'x'.repeat(5000)}*/`, { runId: 'staging' });
      await vi.waitFor(() => expect(stagedPath).toBeTypeOf('string'));
      await expect(stop({}, 'staging')).resolves.toEqual({ stopped: true });
      const current = run({}, 'setInterval(() => {}, 1000)', { runId: 'current' });
      await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
      release();
      await expect(old).resolves.toMatchObject({ kind: 'stopped' });
      expect(mocks.spawn).toHaveBeenCalledTimes(1);
      await expect(fsPromises.access(path.dirname(stagedPath!))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(stop({}, 'current')).resolves.toEqual({ stopped: true });
      child.emit('close', null);
      await expect(current).resolves.toMatchObject({ kind: 'stopped' });
    } finally {
      release();
      child.emit('close', null);
      write.mockImplementation(realWrite);
    }
  });

  it('removes staged source synchronously on app shutdown while the child is active', async () => {
    const child = createChildProcess();
    mocks.spawn.mockReturnValue(child);
    const { registerNodeJSHandlers } = await import('../../src/main/node-runner');
    const { disposeNativeRuns } = await import('../../src/main/runners/nativeRunLifecycle');
    const { disposeNativeRunTempDirs } = await import('../../src/main/runners/nativeRunTempDirs');
    registerNodeJSHandlers();
    const run = handlerFor<NodeRunHandler>('node:run');
    const pending = run({}, `/*${'x'.repeat(5000)}*/`, { runId: 'shutdown-staging' });
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    const staged = String(mocks.spawn.mock.calls[0]![1][0]);
    expect(existsSync(staged)).toBe(true);

    disposeNativeRuns();
    disposeNativeRunTempDirs();
    expect(existsSync(path.dirname(staged))).toBe(false);

    child.emit('close', null);
    await expect(pending).resolves.toMatchObject({ kind: 'stopped' });
  });

  it('rejects reuse of an in-flight identity without replacing its Stop owner', async () => {
    const child = createChildProcess();
    mocks.spawn.mockReturnValue(child);
    const { registerNodeJSHandlers } = await import('../../src/main/node-runner');
    registerNodeJSHandlers();
    const run = handlerFor<NodeRunHandler>('node:run');
    const stop = handlerFor<NodeStopHandler>('node:stop');
    const first = run({}, 'setInterval(() => {}, 1000)', { runId: 'owned' });
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    // Settle an accidental duplicate spawn as well, so the failing regression
    // does not leave a timeout/child listener behind.
    mocks.spawn.mockImplementation(() => {
      queueMicrotask(() => child.emit('close', 0));
      return child;
    });
    const duplicate = await run({}, 'console.log("duplicate")', { runId: 'owned' });
    const stopped = await stop({}, 'owned');
    child.emit('close', null);
    const result = await first;
    expect(duplicate.kind).toBe('error');
    expect(stopped).toEqual({ stopped: true });
    expect(result.kind).toBe('stopped');
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
  });

  it('node:stop terminates the matching active child and resolves the run as stopped', async () => {
    const child = createChildProcess();
    mocks.spawn.mockReturnValue(child);

    const { registerNodeJSHandlers } = await import('../../src/main/node-runner');
    registerNodeJSHandlers();
    const run = handlerFor<NodeRunHandler>('node:run');
    const stop = handlerFor<NodeStopHandler>('node:stop');

    const promise = run({}, 'setInterval(() => {}, 1000)', {
      runId: 'run-stop',
      timeoutMs: 30_000,
    });
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));

    await expect(stop({}, 'run-stop')).resolves.toEqual({ stopped: true });
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');

    child.emit('close', null);
    await expect(promise).resolves.toMatchObject({
      kind: 'stopped',
      exitCode: -1,
    });
  });

  it('ignores Stop and stdin from a window that does not own the run', async () => {
    const child = createChildProcess();
    mocks.spawn.mockReturnValue(child);
    const { registerNodeJSHandlers } = await import('../../src/main/node-runner');
    registerNodeJSHandlers();
    const owner = { id: 1, isDestroyed: () => false, once: vi.fn(), removeListener: vi.fn(), send: vi.fn() };
    const other = { id: 2 };
    const promise = handlerFor<NodeRunHandler>('node:run')({ sender: owner }, 'setInterval(() => {}, 1000)', {
      runId: 'run-owned',
      interactive: true,
      timeoutMs: 30_000,
    });
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));

    const stop = handlerFor<NodeStopHandler>('node:stop');
    const write = mocks.handlers.get('node:stdin-write') as (event: unknown, runId: string, data: string) => Promise<unknown>;
    const close = mocks.handlers.get('node:stdin-close') as (event: unknown, runId: string) => Promise<unknown>;
    await expect(stop({ sender: other }, 'run-owned')).resolves.toEqual({ stopped: false });
    await expect(write({ sender: other }, 'run-owned', 'x')).resolves.toEqual({ written: false });
    await expect(close({ sender: other }, 'run-owned')).resolves.toEqual({ closed: false });
    expect(child.kill).not.toHaveBeenCalled();

    await expect(write({ sender: owner }, 'run-owned', 'x')).resolves.toEqual({ written: true });
    await expect(stop({ sender: owner }, 'run-owned')).resolves.toEqual({ stopped: true });
    child.emit('close', null);
    await expect(promise).resolves.toMatchObject({ kind: 'stopped' });
  });

  it('skips dialect-only package.json markers in favor of parent project root and stops before stray HOME manifests', async () => {
    const fakeHome = path.join(tempRoot, 'fake-home');
    process.env.HOME = fakeHome;
    await mkdir(fakeHome, { recursive: true });
    await writeFile(path.join(fakeHome, 'package.json'), '{"name":"stray-home"}', 'utf-8');

    // Standalone file under ~/Desktop must not climb into ~/package.json.
    const desktop = path.join(fakeHome, 'Desktop');
    await mkdir(desktop, { recursive: true });
    // Directory named package.json and file named node_modules must be ignored.
    await mkdir(path.join(desktop, 'package.json'), { recursive: true });
    await writeFile(path.join(desktop, 'node_modules'), 'not-a-dir', 'utf-8');

    const { resolveNodeCwd } = await import('../../src/main/node-runner');
    await expect(resolveNodeCwd(path.join(desktop, 'demo.js'))).resolves.toBe(desktop);

    // Subdirectory {"type":"module"} climbs to parent project root when one exists, or anchors standalone when none exists.
    const repo = path.join(fakeHome, 'repo');
    const esmSub = path.join(repo, 'esm');
    await mkdir(esmSub, { recursive: true });
    await writeFile(path.join(repo, 'package.json'), '{"name":"app","version":"1.0.0"}', 'utf-8');
    await writeFile(path.join(esmSub, 'package.json'), '{"type":"module"}', 'utf-8');
    await expect(resolveNodeCwd(path.join(esmSub, 'run.js'))).resolves.toBe(repo);

    const standaloneEsm = path.join(fakeHome, 'standalone-esm');
    await mkdir(standaloneEsm, { recursive: true });
    await writeFile(path.join(standaloneEsm, 'package.json'), '{"type":"module"}', 'utf-8');
    await expect(resolveNodeCwd(path.join(standaloneEsm, 'run.js'))).resolves.toBe(standaloneEsm);
  });
});
