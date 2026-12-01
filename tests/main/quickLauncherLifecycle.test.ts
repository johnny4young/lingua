import { describe, expect, it, vi } from 'vitest';
import {
  createGlobalQuickLauncherController,
  createQuickLauncherTrigger,
} from '../../src/main/globalQuickLauncher';
import { createQuitDisposalHandler } from '../../src/main/quitDisposal';

function triggerHarness(initial: { ready: boolean; window: boolean }) {
  const state = { ...initial };
  const events: string[] = [];
  const trigger = createQuickLauncherTrigger({
    isRendererReady: () => state.ready,
    hasWindow: () => state.window,
    createWindow: () => {
      events.push('create');
      state.window = true;
    },
    focusWindow: () => events.push('focus'),
    sendOpen: () => events.push('open'),
  });
  return { state, events, trigger };
}

describe('global quick launcher trigger', () => {
  it('opens the palette at once when the renderer is ready', () => {
    const { events, trigger } = triggerHarness({ ready: true, window: true });
    trigger.trigger();
    expect(events).toEqual(['focus', 'open']);
  });

  it('recreates a closed window and opens the palette once its renderer is ready', () => {
    const { state, events, trigger } = triggerHarness({ ready: false, window: false });
    trigger.trigger();
    expect(events).toEqual(['create']);

    // A second press while the window loads must not create another one.
    trigger.trigger();
    expect(events).toEqual(['create']);

    state.ready = true;
    trigger.rendererReady();
    expect(events).toEqual(['create', 'focus', 'open']);

    trigger.rendererReady();
    expect(events).toEqual(['create', 'focus', 'open']);
  });

  it('does not open the palette on a renderer reload nobody asked for', () => {
    const { events, trigger } = triggerHarness({ ready: true, window: true });
    trigger.rendererReady();
    expect(events).toEqual([]);
  });

  it('waits for both renderer IPC and window readiness before focusing and clears pending on close', () => {
    const { state, events, trigger } = triggerHarness({ ready: false, window: false });
    trigger.trigger();
    expect(events).toEqual(['create']);

    // Renderer IPC arrives before loadURL resolves: must not focus yet or drop pendingOpen.
    trigger.rendererReady();
    expect(events).toEqual(['create']);

    state.ready = true;
    trigger.rendererReady();
    expect(events).toEqual(['create', 'focus', 'open']);

    // A pending open cancelled by closing the loading window must not fire on the next open.
    state.ready = false;
    state.window = false;
    trigger.trigger();
    trigger.clearPending();
    state.ready = true;
    trigger.rendererReady();
    expect(events).toEqual(['create', 'focus', 'open', 'create']);
  });
});

describe('global quick launcher controller state', () => {
  it('reports the last registration failure until a later apply succeeds', () => {
    let allow = false;
    const controller = createGlobalQuickLauncherController({
      register: () => allow,
      unregister: () => undefined,
    });
    controller.apply({ enabled: true, shortcut: 'CommandOrControl+Alt+L' }, () => undefined);
    expect(controller.getState()).toEqual({
      ok: false,
      enabled: false,
      shortcut: null,
      reason: 'shortcut-conflict',
    });

    allow = true;
    controller.apply({ enabled: true, shortcut: 'CommandOrControl+Alt+L' }, () => undefined);
    expect(controller.getState()).toEqual({
      ok: true,
      enabled: true,
      shortcut: 'CommandOrControl+Alt+L',
    });
  });
});

describe('quit disposal handler', () => {
  it('holds every quit until disposal settles, then exits once', async () => {
    let finish!: () => void;
    const dispose = vi.fn(
      () =>
        new Promise<void>(resolve => {
          finish = resolve;
        })
    );
    const exit = vi.fn();
    const handle = createQuitDisposalHandler(dispose, exit);

    const first = { preventDefault: vi.fn() };
    const second = { preventDefault: vi.fn() };
    handle(first);
    handle(second);

    expect(first.preventDefault).toHaveBeenCalledTimes(1);
    expect(second.preventDefault).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(exit).not.toHaveBeenCalled();

    finish();
    await vi.waitFor(() => expect(exit).toHaveBeenCalledTimes(1));
  });

  it('still exits when disposal rejects', async () => {
    const exit = vi.fn();
    createQuitDisposalHandler(() => Promise.reject(new Error('stuck')), exit)({
      preventDefault: () => undefined,
    });
    await vi.waitFor(() => expect(exit).toHaveBeenCalledTimes(1));
  });
});
