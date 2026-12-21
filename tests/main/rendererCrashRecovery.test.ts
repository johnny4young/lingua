import { describe, expect, it, vi } from 'vitest';
import type { RenderProcessGoneDetails } from 'electron';
import {
  crashLoopAction,
  crashLoopDialogMessage,
  createRendererCrashRecovery,
} from '../../src/main/rendererCrashRecovery';
import { RENDERER_ENTRY_URL } from '../../src/main/rendererProtocol';
import { isAllowedNavigationTarget } from '../../src/main/security';
import { hasSafeModeQuery, withSafeModeQuery } from '../../src/shared/safeMode';
import { installDirtyCloseGuard } from '../../src/main/windowCloseGuard';

type Listener = (...args: unknown[]) => void;

function createMockWindow() {
  const windowListeners = new Map<string, Listener[]>();
  const webListeners = new Map<string, Listener[]>();
  let destroyed = false;
  const reload = vi.fn();
  const send = vi.fn();

  const on = (map: Map<string, Listener[]>) => (event: string, cb: Listener) => {
    const list = map.get(event) ?? [];
    list.push(cb);
    map.set(event, list);
  };
  const emit = (map: Map<string, Listener[]>, event: string, ...args: unknown[]) => {
    for (const cb of map.get(event) ?? []) cb(...args);
  };

  return {
    window: {
      isDestroyed: () => destroyed,
      on: on(windowListeners),
      webContents: {
        on: on(webListeners),
        reload,
        send,
      },
    },
    reload,
    send,
    setDestroyed: (value: boolean) => {
      destroyed = value;
    },
    emitWindow: (event: string, ...args: unknown[]) => emit(windowListeners, event, ...args),
    emitWeb: (event: string, ...args: unknown[]) => emit(webListeners, event, ...args),
  };
}

describe('createRendererCrashRecovery', () => {
  it('reloads the window and records a one-shot notice on oom crashes', () => {
    let clock = 10_000;
    const mock = createMockWindow();
    const recovery = createRendererCrashRecovery({
      now: () => clock,
      onLog: vi.fn(),
    });
    recovery.attach(mock.window as never);

    mock.emitWeb('render-process-gone', {}, { reason: 'oom', exitCode: 137 } as RenderProcessGoneDetails);

    expect(mock.reload).toHaveBeenCalledTimes(1);
    expect(recovery.consumePendingNotice()).toEqual({ reason: 'oom', crashedAt: 10_000 });
    expect(recovery.consumePendingNotice()).toBeNull();
  });

  it('ignores clean-exit events without reloading or queuing a notice', () => {
    const mock = createMockWindow();
    const recovery = createRendererCrashRecovery({ onLog: vi.fn() });
    recovery.attach(mock.window as never);

    mock.emitWeb('render-process-gone', {}, { reason: 'clean-exit', exitCode: 0 } as RenderProcessGoneDetails);

    expect(mock.reload).not.toHaveBeenCalled();
    expect(recovery.consumePendingNotice()).toBeNull();
  });

  it('stops auto-reloading after maxAutoReloads within the crash window and calls onCrashLoop', () => {
    let clock = 1_000;
    const onCrashLoop = vi.fn();
    const mock = createMockWindow();
    const recovery = createRendererCrashRecovery({
      now: () => clock,
      maxAutoReloads: 3,
      windowMs: 60_000,
      onCrashLoop,
      onLog: vi.fn(),
    });
    const onRendererGone = vi.fn();
    recovery.attach(mock.window as never, { onRendererGone });

    const details = { reason: 'crashed', exitCode: 11 } as RenderProcessGoneDetails;
    mock.emitWeb('render-process-gone', {}, details);
    clock += 5_000;
    mock.emitWeb('render-process-gone', {}, details);
    clock += 5_000;
    mock.emitWeb('render-process-gone', {}, details);
    expect(mock.reload).toHaveBeenCalledTimes(3);
    expect(onCrashLoop).not.toHaveBeenCalled();

    clock += 5_000;
    mock.emitWeb('render-process-gone', {}, details);
    expect(mock.reload).toHaveBeenCalledTimes(3);
    expect(onCrashLoop).toHaveBeenCalledTimes(1);
    expect(onRendererGone).toHaveBeenCalledTimes(4);

    // Once the crash window elapses, auto-reload recovers again.
    clock += 70_000;
    mock.emitWeb('render-process-gone', {}, details);
    expect(mock.reload).toHaveBeenCalledTimes(4);
  });

  it('re-arms installDirtyCloseGuard on did-finish-load after a crash reload', () => {
    const mock = createMockWindow();
    installDirtyCloseGuard(mock.window as never, () => false);

    mock.emitWeb('render-process-gone', {}, { reason: 'oom', exitCode: 137 });
    const closeDuringCrash = { preventDefault: vi.fn() };
    mock.emitWindow('close', closeDuringCrash);
    expect(closeDuringCrash.preventDefault).not.toHaveBeenCalled();

    mock.emitWeb('did-finish-load');
    const closeAfterReload = { preventDefault: vi.fn() };
    mock.emitWindow('close', closeAfterReload);
    expect(closeAfterReload.preventDefault).toHaveBeenCalledTimes(1);
    expect(mock.send).toHaveBeenCalledWith('app:before-close');
  });

  it('skips auto-reload when shouldAutoReload returns false and invokes onRendererGone otherwise', () => {
    let loaded = false;
    const onRendererGone = vi.fn();
    const mock = createMockWindow();
    const recovery = createRendererCrashRecovery({ onLog: vi.fn() });
    recovery.attach(mock.window as never, {
      shouldAutoReload: () => loaded,
      onRendererGone,
    });

    mock.emitWeb('render-process-gone', {}, { reason: 'crashed', exitCode: 11 } as RenderProcessGoneDetails);
    expect(mock.reload).not.toHaveBeenCalled();
    expect(onRendererGone).not.toHaveBeenCalled();

    loaded = true;
    mock.emitWeb('render-process-gone', {}, { reason: 'crashed', exitCode: 11 } as RenderProcessGoneDetails);
    expect(onRendererGone).toHaveBeenCalledTimes(1);
    expect(mock.reload).toHaveBeenCalledTimes(1);
  });

  it('offers localized safe mode recovery on crash loops and resets the crash budget on Safe Mode restart', () => {
    const en = crashLoopDialogMessage(['en-US']);
    const es = crashLoopDialogMessage(['es-CO']);
    expect(en.buttons).toEqual(['Reload in safe mode', 'Reload', 'Quit']);
    expect(es.buttons).toEqual(['Recargar en modo seguro', 'Recargar', 'Salir']);
    expect(en.detail).toContain('reopening the last project');
    expect(es.detail).toContain('sin reabrir el último proyecto');
    expect(
      isAllowedNavigationTarget(withSafeModeQuery(RENDERER_ENTRY_URL), RENDERER_ENTRY_URL)
    ).toBe(true);
    expect(hasSafeModeQuery(RENDERER_ENTRY_URL)).toBe(false);
    expect(hasSafeModeQuery(withSafeModeQuery(RENDERER_ENTRY_URL))).toBe(true);

    let clock = 1_000;
    const onCrashLoop = vi.fn();
    const mock = createMockWindow();
    const recovery = createRendererCrashRecovery({
      now: () => clock,
      maxAutoReloads: 3,
      windowMs: 60_000,
      onCrashLoop,
      onLog: vi.fn(),
    });
    recovery.attach(mock.window as never);
    const details = { reason: 'oom', exitCode: 137 } as RenderProcessGoneDetails;

    for (let i = 0; i < 4; i += 1) {
      clock += 1_000;
      mock.emitWeb('render-process-gone', {}, details);
    }
    expect(onCrashLoop).toHaveBeenCalledTimes(1);
    expect(mock.reload).toHaveBeenCalledTimes(3);

    recovery.reset();
    expect(recovery.consumePendingNotice()).toBeNull();
    clock += 1_000;
    mock.emitWeb('render-process-gone', {}, details);
    expect(mock.reload).toHaveBeenCalledTimes(4);
  });

  it('quits on Quit even when the window is gone, and skips reloads for a gone window', () => {
    expect(crashLoopAction(0, true)).toBe('safe-mode');
    expect(crashLoopAction(1, true)).toBe('reload');
    expect(crashLoopAction(2, true)).toBe('quit');
    expect(crashLoopAction(2, false)).toBe('quit');
    expect(crashLoopAction(0, false)).toBe('none');
    expect(crashLoopAction(1, false)).toBe('none');
  });
});
