import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    },
  },
}));

class FakeSender extends EventEmitter {
  destroyed = false;
  constructor(readonly id: number) {
    super();
  }
  isDestroyed() {
    return this.destroyed;
  }
}

describe('TypeScript IPC owner lifecycle', () => {
  beforeEach(async () => {
    vi.resetModules();
    handlers.clear();
    const { registerTypeScriptHandlers } = await import('../../src/main/ipc/typescriptStrip');
    registerTypeScriptHandlers();
  });

  it('returns null immediately for an already-destroyed sender without registering listeners', async () => {
    const sender = new FakeSender(41);
    sender.destroyed = true;
    const result = await handlers.get('typescript:strip')?.({ sender }, 'const a: number = 1;');
    expect(result).toBeNull();
    expect(sender.listenerCount('destroyed')).toBe(0);
    expect(sender.listenerCount('did-navigate')).toBe(0);
  });

  it('cancels a waiting owner on did-navigate while letting another owner finish', async () => {
    const sender1 = new FakeSender(101);
    const sender2 = new FakeSender(102);
    const strip = handlers.get('typescript:strip')!;
    const backtracking = `x = ${'a ? (b): c => '.repeat(26)}d;`;

    const p1 = strip({ sender: sender1 }, backtracking);
    const p2 = strip({ sender: sender2 }, 'let ok: number = 7;');
    sender2.emit('did-navigate');

    await expect(p2).resolves.toBeNull();
    expect(sender2.listenerCount('did-navigate')).toBe(0);
    await expect(p1).resolves.toBeNull();
  });
});
