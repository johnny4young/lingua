import { EventEmitter } from 'node:events';
import type { Worker } from 'node:worker_threads';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { TypeScriptStripper } from '../../src/main/ipc/typescriptStrip';

// swc backtracks for minutes on this valid TypeScript.
const BACKTRACKING = `x = ${'a ? (b): c => '.repeat(26)}d;`;

describe('TypeScriptStripper', () => {
  const stripper = new TypeScriptStripper(5_000);
  afterAll(() => stripper.dispose());

  it('erases types and keeps every line and column', async () => {
    const code = [
      'import type { User } from "./user";',
      'interface Point { x: number }',
      'const total: number = [1, 2].reduce((a: number, b) => a + b, 0) satisfies number;',
      'function id<T>(value: T): T { return value; }',
      'console.log(id(total as number), await Promise.resolve(1));',
    ].join('\n');
    const js = await stripper.strip(code);
    expect(js).not.toBeNull();
    expect(js!.split('\n').map(line => line.length)).toEqual(code.split('\n').map(line => line.length));
    expect(js).toContain('const total         = [1, 2]');
    expect(js).not.toContain('interface');
  });

  it.each([
    ['enum', 'enum Color { Red }'],
    ['namespace', 'namespace N { export const a = 1; }'],
    ['parameter property', 'class A { constructor(private x: number) {} }'],
    ['import equals', 'import fs = require("fs");'],
    ['angle-bracket cast', 'const x = <any>1;'],
    ['JSX', 'const node = <div />;'],
    ['decorator', 'function dec(value: unknown) {}\n@dec class A {}'],
    ['accessor', 'class A { accessor x = 1; }'],
    ['static import', 'import { a } from "./a";'],
    ['syntax error', 'const = ;'],
  ])('leaves %s to esbuild', async (_label, code) => {
    expect(await stripper.strip(code)).toBeNull();
  });

  it.each([
    ['call', 'const a = 1\ntype T = number\n;(function () {})()'],
    ['same-line call', 'const a = 1\ntype T = number; (function () {})()'],
    ['unary minus', 'let n = 5\ntype T = number\n;-1\nconsole.log(n)'],
    ['array', 'const xs = [1]\nimport type { X } from "y"\n;[2, 3].forEach(v => v)'],
    ['template', 'const t = String\ndeclare const z: number\n;`x`'],
    ['regex', 'const r = 2\ntype T = number\n;/re/.test("re")'],
    ['overload', 'const a = 1\nfunction f(): void\n;(0)\nfunction f() {}'],
    ['object before', 'const o = {}\ntype T = number\n;(0)'],
  ])('leaves a removed semicolon that joined statements (%s) to esbuild', async (_label, code) => {
    expect(await stripper.strip(code)).toBeNull();
  });

  it('keeps stripping when a removed semicolon joins nothing', async () => {
    for (const code of [
      'type T = number;\n(function () {})()',
      'const a = 1;\ntype T = number;\n(function () {})()',
      'const a = 1\ntype T = number\n(function () {})()',
      'type T = { a: number; b: string }\nconst b = 1',
      'if (true) { type T = number;\n[1].forEach(v => v) }',
    ]) {
      expect(await stripper.strip(code)).not.toBeNull();
    }
  });

  it('refuses what it cannot vouch for', async () => {
    expect(await stripper.strip(42)).toBeNull();
    expect(await stripper.strip(undefined)).toBeNull();
    expect(await stripper.strip('let a = 1;'.padEnd(200_001, ' '))).toBeNull();
    expect(await stripper.strip('')).toBe('');
  });

  it('replaces swc after a stack overflow, every time', async () => {
    const deep = `const x = ${'('.repeat(3_000)}1${')'.repeat(3_000)};`;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await stripper.strip(deep)).toBeNull();
      expect(await stripper.strip('let y: string = "a";')).toBe('let y         = "a";');
    }
  });
});

describe('TypeScriptStripper timeouts', () => {
  it('gives up on runaway input and serves the next request from a fresh thread', async () => {
    const stripper = new TypeScriptStripper(400);
    try {
      const started = Date.now();
      expect(await stripper.strip(BACKTRACKING)).toBeNull();
      expect(Date.now() - started).toBeLessThan(4_000);
      expect(await stripper.strip('let y: string = "a";')).toBe('let y         = "a";');
    } finally {
      stripper.dispose();
    }
  });

  it('answers null when a thread cannot start', async () => {
    const stripper = new TypeScriptStripper(400, () => {
      throw new Error('spawn failed');
    });
    await expect(stripper.strip('let a: number = 1;')).resolves.toBeNull();
    await expect(stripper.strip('let b: number = 2;')).resolves.toBeNull();
  });

  it('keeps only the newest waiting request per owner without cancelling another owner', async () => {
    const stripper = new TypeScriptStripper(400);
    try {
      const stuck = stripper.strip(BACKTRACKING, 1);
      const olderOwner1 = stripper.strip('let a: number = 1;', 1);
      const owner2 = stripper.strip('let c: number = 3;', 2);
      const newerOwner1 = stripper.strip('let b: number = 2;', 1);
      expect(await olderOwner1).toBeNull();
      expect(await stuck).toBeNull();
      expect(await owner2).toBe('let c         = 3;');
      expect(await newerOwner1).toBe('let b         = 2;');
    } finally {
      stripper.dispose();
    }
  });

  it('drains waiting requests on cancelOwner and dispose', async () => {
    class HangingWorker extends EventEmitter {
      postMessage = vi.fn();
      unref = vi.fn();
      terminate = vi.fn().mockResolvedValue(0);
    }
    const stripper = new TypeScriptStripper(
      5_000,
      () => new HangingWorker() as unknown as Worker
    );
    const running = stripper.strip('let a: number = 1;', 1);
    const pendingOwner2 = stripper.strip('let b: number = 2;', 2);
    const pendingOwner3 = stripper.strip('let c: number = 3;', 3);

    stripper.cancelOwner(2);
    await expect(pendingOwner2).resolves.toBeNull();

    stripper.dispose();
    await expect(pendingOwner3).resolves.toBeNull();
    await expect(running).resolves.toBeNull();
  });

  it('opens exponential backoff after 3 consecutive infrastructure failures and drains waiting owners', async () => {
    let clock = 10_000;
    let spawns = 0;
    let healthy = false;

    class ScriptedWorker extends EventEmitter {
      unref = vi.fn();
      terminate = vi.fn().mockResolvedValue(0);
      postMessage = vi.fn(({ id, code }: { id: number; code: string }) => {
        if (!healthy) {
          queueMicrotask(() => this.emit('error', new Error('worker crashed')));
          return;
        }
        queueMicrotask(() => {
          this.emit('online');
          this.emit('message', { id, js: code.replace(': number', '        ') });
        });
      });
    }

    const stripper = new TypeScriptStripper(
      400,
      () => {
        spawns += 1;
        return new ScriptedWorker() as unknown as Worker;
      },
      () => clock
    );

    try {
      // Failure 1 and 2 still spawn fresh threads.
      await expect(stripper.strip('let a: number = 1;', 1)).resolves.toBeNull();
      await expect(stripper.strip('let b: number = 2;', 1)).resolves.toBeNull();
      expect(spawns).toBe(2);

      // Failure 3 activates 2 s cooldown and drains a waiting second window immediately.
      const failing3 = stripper.strip('let c: number = 3;', 1);
      const waitingOwner2 = stripper.strip('let d: number = 4;', 2);
      await expect(failing3).resolves.toBeNull();
      await expect(waitingOwner2).resolves.toBeNull();
      expect(spawns).toBe(3);

      // Inside 2 s window: returns null immediately without spawning.
      clock += 1_500;
      await expect(stripper.strip('let e: number = 5;', 1)).resolves.toBeNull();
      expect(spawns).toBe(3);

      // After 2 s window expires: 4th failure doubles cooldown to 4 s.
      clock += 600;
      await expect(stripper.strip('let f: number = 6;', 1)).resolves.toBeNull();
      expect(spawns).toBe(4);
      clock += 3_500;
      await expect(stripper.strip('let g: number = 7;', 1)).resolves.toBeNull();
      expect(spawns).toBe(4);

      // Once healthy after cooldown, backoff resets completely.
      clock += 600;
      healthy = true;
      await expect(stripper.strip('let ok: number = 8;', 1)).resolves.toBe('let ok         = 8;');
      expect(spawns).toBe(5);
    } finally {
      stripper.dispose();
    }
  });

  it('does not count post-online timeouts toward global infrastructure backoff', async () => {
    let clock = 50_000;
    let spawns = 0;

    class OnlineTimeoutWorker extends EventEmitter {
      unref = vi.fn();
      terminate = vi.fn().mockResolvedValue(0);
      postMessage = vi.fn(({ id, code }: { id: number; code: string }) => {
        this.emit('online');
        if (code.includes('HANG')) return;
        queueMicrotask(() => this.emit('message', { id, js: code }));
      });
    }

    const stripper = new TypeScriptStripper(
      20,
      () => {
        spawns += 1;
        return new OnlineTimeoutWorker() as unknown as Worker;
      },
      () => clock
    );

    try {
      for (let i = 0; i < 4; i += 1) {
        await expect(stripper.strip('HANG', 1)).resolves.toBeNull();
      }
      // Window 2 must still be served immediately after 4 post-online timeouts in Window 1.
      await expect(stripper.strip('const ok = 1;', 2)).resolves.toBe('const ok = 1;');
      expect(spawns).toBe(5);
    } finally {
      stripper.dispose();
    }
  });
});
