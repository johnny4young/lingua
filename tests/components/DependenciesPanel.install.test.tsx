/**
 * DependenciesPanel install lifecycle tests.
 *
 * Pins the enable matrix for the Install button (web vs unsaved tab
 * vs missing package.json vs healthy desktop), the optimistic
 * `'installing'` transition after click, the post-resolution
 * `'installed'` / `'failed'` flips, batch coalescing across rapid
 * clicks, the cancel button, the streaming log surface, the "Install
 * all" header button, and the ES locale render.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import i18next from 'i18next';
import { DependenciesPanel } from '../../src/renderer/components/Dependencies/DependenciesPanel';
import { useDependencyDetectionStore } from '../../src/renderer/stores/dependencyDetectionStore';
import { useEditorStore } from '../../src/renderer/stores/editorStore';
import { useSettingsStore } from '../../src/renderer/stores/settingsStore';

interface MockBridge {
  resolveJs: ReturnType<typeof vi.fn>;
  installJs: ReturnType<typeof vi.fn>;
  cancelInstallJs: ReturnType<typeof vi.fn>;
  onInstallLogJs: ReturnType<typeof vi.fn>;
  scratchpad?: {
    list: ReturnType<typeof vi.fn>;
    install: ReturnType<typeof vi.fn>;
    remove: ReturnType<typeof vi.fn>;
    clear: ReturnType<typeof vi.fn>;
  };
}

function installMockBridge(overrides: Partial<MockBridge> = {}): MockBridge {
  const bridge: MockBridge = {
    resolveJs: vi.fn(),
    installJs: vi.fn(),
    cancelInstallJs: vi.fn(),
    onInstallLogJs: vi.fn(() => () => {}),
    ...overrides,
  };
  (window as unknown as { lingua: unknown }).lingua = {
    platform: 'electron',
    dependencies: bridge,
  };
  return bridge;
}

function setActiveTab(args: {
  id: string;
  filePath?: string;
  language?: string;
}): void {
  act(() => {
    useEditorStore.setState({
      activeTabId: args.id,
      tabs: [
        {
          id: args.id,
          name: 'tab.js',
          language: args.language ?? 'javascript',
          content: '',
          isDirty: false,
          ...(args.filePath !== undefined ? { filePath: args.filePath } : {}),
        },
      ],
    });
  });
}

function seedDetection(args: {
  tabId: string;
  rows: ReadonlyArray<{
    name: string;
    status:
      | 'detected'
      | 'installed'
      | 'installing'
      | 'failed'
      | 'unsupported'
      | 'needs-desktop';
  }>;
  cwdHasPackageJson?: boolean | null;
  installBlockedBy?: 'unopened-folder' | 'outside-link';
}): void {
  act(() => {
    useDependencyDetectionStore.getState().setDetection(args.tabId, {
      tabId: args.tabId,
      language: 'javascript',
      detectionHash: 'h',
      dependencies: args.rows.map((row) => ({
        name: row.name,
        kind: 'import',
        status: row.status,
      })),
      classifiedAt: 1,
      cwdHasPackageJson: args.cwdHasPackageJson ?? true,
      installBlockedBy: args.installBlockedBy ?? null,
    });
  });
}

beforeEach(async () => {
  await i18next.changeLanguage('en');
  act(() => {
    useDependencyDetectionStore.getState().clear();
    useSettingsStore.setState({ dependencyDetectionEnabled: true });
    useEditorStore.setState({ activeTabId: null, tabs: [] });
  });
  installMockBridge();
});

describe('Install button enable matrix', () => {
  it('disables Install on a web build', () => {
    (window as unknown as { lingua: { platform: string } }).lingua = {
      platform: 'web',
      // dependencies bridge intentionally omitted — should not be reached.
    } as { platform: string };
    setActiveTab({ id: 'tab-web', filePath: '/p/file.js' });
    seedDetection({
      tabId: 'tab-web',
      rows: [{ name: 'lodash', status: 'detected' }],
    });
    render(<DependenciesPanel />);
    const btn = screen.getByTestId(
      'dependency-install-lodash'
    ) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.title).toMatch(/Open Lingua Desktop/u);
  });

  it('disables Install on an unsaved tab with a tab-save tooltip', () => {
    setActiveTab({ id: 'tab-unsaved' });
    seedDetection({
      tabId: 'tab-unsaved',
      rows: [{ name: 'lodash', status: 'detected' }],
      cwdHasPackageJson: null,
    });
    render(<DependenciesPanel />);
    const btn = screen.getByTestId(
      'dependency-install-lodash'
    ) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.title).toMatch(/Save this tab/u);
  });

  it('disables Install when the cwd lacks a package.json', () => {
    setActiveTab({ id: 'tab-no-pkg', filePath: '/scratch/loose.js' });
    seedDetection({
      tabId: 'tab-no-pkg',
      rows: [{ name: 'lodash', status: 'detected' }],
      cwdHasPackageJson: false,
    });
    render(<DependenciesPanel />);
    const btn = screen.getByTestId(
      'dependency-install-lodash'
    ) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.title).toMatch(/package\.json/u);
  });

  it.each([
    [
      'unopened-folder',
      "Open the project's root folder to install.",
      'Abre la carpeta raíz del proyecto para instalar.',
    ],
    [
      'outside-link',
      'A link in this project leads outside the opened folder.',
      'Un enlace de este proyecto apunta fuera de la carpeta abierta.',
    ],
  ] as const)('disables Install and says why when blocked by %s', async (blockedBy, en, es) => {
    // The scratchpad cache must not take over a project install.
    installMockBridge({
      scratchpad: { list: vi.fn(), install: vi.fn(), remove: vi.fn(), clear: vi.fn() },
    });
    setActiveTab({ id: 'tab-blocked', filePath: '/mono/packages/web/index.js' });
    seedDetection({
      tabId: 'tab-blocked',
      rows: [{ name: 'lodash', status: 'detected' }],
      installBlockedBy: blockedBy,
    });
    render(<DependenciesPanel />);
    const button = () => screen.getByTestId('dependency-install-lodash') as HTMLButtonElement;
    expect(button().disabled).toBe(true);
    expect(button().title).toBe(en);

    await act(async () => {
      await i18next.changeLanguage('es');
    });
    expect(button().title).toBe(es);
  });

  it('enables Install in the healthy desktop case', () => {
    setActiveTab({ id: 'tab-ok', filePath: '/p/file.js' });
    seedDetection({
      tabId: 'tab-ok',
      rows: [{ name: 'lodash', status: 'detected' }],
      cwdHasPackageJson: true,
    });
    render(<DependenciesPanel />);
    const btn = screen.getByTestId(
      'dependency-install-lodash'
    ) as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
  });

  it('keeps Install disabled on rows already in a non-detected state', () => {
    setActiveTab({ id: 'tab-mix', filePath: '/p/file.js' });
    seedDetection({
      tabId: 'tab-mix',
      rows: [
        { name: 'installed-pkg', status: 'installed' },
        { name: 'failed-pkg', status: 'failed' },
        { name: 'needs-desktop-pkg', status: 'needs-desktop' },
      ],
      cwdHasPackageJson: true,
    });
    render(<DependenciesPanel />);
    expect(
      (
        screen.getByTestId(
          'dependency-install-installed-pkg'
        ) as HTMLButtonElement
      ).disabled
    ).toBe(true);
    expect(
      (
        screen.getByTestId('dependency-install-failed-pkg') as HTMLButtonElement
      ).disabled
    ).toBe(true);
    expect(
      (
        screen.getByTestId(
          'dependency-install-needs-desktop-pkg'
        ) as HTMLButtonElement
      ).disabled
    ).toBe(true);
  });
});

describe('Install flow', () => {
  it('flips a row to installing on click, then to installed on success', async () => {
    let resolveInstall: ((value: DependencyInstallResult) => void) | null =
      null;
    const installPromise = new Promise<DependencyInstallResult>((resolve) => {
      resolveInstall = resolve;
    });
    const bridge = installMockBridge({
      installJs: vi.fn(() => installPromise),
    });

    setActiveTab({ id: 'tab-flow', filePath: '/p/file.js' });
    seedDetection({
      tabId: 'tab-flow',
      rows: [{ name: 'lodash', status: 'detected' }],
      cwdHasPackageJson: true,
    });
    render(<DependenciesPanel />);

    fireEvent.click(screen.getByTestId('dependency-install-lodash'));
    // Coalescing window — let the debounce fire.
    await new Promise((r) => setTimeout(r, 600));

    expect(bridge.installJs).toHaveBeenCalledTimes(1);
    const [_runId, names, filePath] = bridge.installJs.mock.calls[0]!;
    expect(names).toEqual(['lodash']);
    expect(filePath).toBe('/p/file.js');

    await waitFor(() => {
      const pill = screen.getByTestId('dependency-status-lodash');
      expect(pill.textContent).toMatch(/Installing/u);
    });

    act(() => {
      resolveInstall!({
        statuses: { lodash: 'installed' },
        outcome: 'success',
        failureReason: null,
        cwd: '/p',
        exitCode: 0,
      });
    });

    await waitFor(() => {
      const pill = screen.getByTestId('dependency-status-lodash');
      expect(pill.textContent).toMatch(/Installed/u);
    });
  });

  it('flips a row back to detected after a successful cancel', async () => {
    // Hold the install promise open until the cancel handler decides
    // to resolve it — mirrors the real main-side behaviour where
    // `npm install` only exits after a SIGTERM lands.
    let resolveInstall: ((value: DependencyInstallResult) => void) | null =
      null;
    const installPromise = new Promise<DependencyInstallResult>((resolve) => {
      resolveInstall = resolve;
    });
    const bridge = installMockBridge({
      installJs: vi.fn(() => installPromise),
      cancelInstallJs: vi.fn(async () => {
        resolveInstall?.({
          statuses: { lodash: 'cancelled' },
          outcome: 'cancelled',
          failureReason: 'cancelled',
          cwd: '/p',
          exitCode: -1,
        });
        return { cancelled: true };
      }),
    });

    setActiveTab({ id: 'tab-cancel', filePath: '/p/file.js' });
    seedDetection({
      tabId: 'tab-cancel',
      rows: [{ name: 'lodash', status: 'detected' }],
      cwdHasPackageJson: true,
    });
    render(<DependenciesPanel />);

    fireEvent.click(screen.getByTestId('dependency-install-lodash'));
    await new Promise((r) => setTimeout(r, 600));

    await waitFor(() => {
      expect(screen.getByTestId('dependencies-install-cancel')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('dependencies-install-cancel'));
    expect(bridge.cancelInstallJs).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      const pill = screen.getByTestId('dependency-status-lodash');
      expect(pill.textContent).toMatch(/Not installed/u);
    });
  });

  it('says why main refused an install it could only check at the last moment', async () => {
    installMockBridge({
      installJs: vi.fn(async () => ({
        statuses: { lodash: 'failed' },
        outcome: 'failed',
        failureReason: 'unknown',
        cwd: null,
        exitCode: -1,
        installBlockedBy: 'outside-link',
      })),
    });
    setActiveTab({ id: 'tab-refused', filePath: '/p/file.js' });
    seedDetection({ tabId: 'tab-refused', rows: [{ name: 'lodash', status: 'detected' }] });
    render(<DependenciesPanel />);
    fireEvent.click(screen.getByTestId('dependency-install-lodash'));

    expect((await screen.findByTestId('dependencies-install-log-output')).textContent).toContain(
      'A link in this project leads outside the opened folder.'
    );
    expect(screen.getByTestId('dependency-status-lodash').textContent).toMatch(/failed/iu);
  });

  it('coalesces multiple rapid clicks into a single batched install', async () => {
    const bridge = installMockBridge({
      installJs: vi.fn(async () => ({
        statuses: { lodash: 'installed', 'date-fns': 'installed' },
        outcome: 'success' as const,
        failureReason: null,
        cwd: '/p',
        exitCode: 0,
      })),
    });

    setActiveTab({ id: 'tab-batch', filePath: '/p/file.js' });
    seedDetection({
      tabId: 'tab-batch',
      rows: [
        { name: 'lodash', status: 'detected' },
        { name: 'date-fns', status: 'detected' },
      ],
      cwdHasPackageJson: true,
    });
    render(<DependenciesPanel />);

    fireEvent.click(screen.getByTestId('dependency-install-lodash'));
    fireEvent.click(screen.getByTestId('dependency-install-date-fns'));
    await new Promise((r) => setTimeout(r, 700));

    expect(bridge.installJs).toHaveBeenCalledTimes(1);
    const [, names] = bridge.installJs.mock.calls[0]!;
    expect((names as string[]).sort()).toEqual(['date-fns', 'lodash']);
  });

  it('installs a batch still inside the coalescing window when the panel unmounts', async () => {
    const bridge = installMockBridge({
      installJs: vi.fn(async () => ({
        statuses: { lodash: 'installed' },
        outcome: 'success' as const,
        failureReason: null,
        cwd: '/p',
        exitCode: 0,
      })),
    });

    setActiveTab({ id: 'tab-unmount', filePath: '/p/file.js' });
    seedDetection({
      tabId: 'tab-unmount',
      rows: [{ name: 'lodash', status: 'detected' }],
      cwdHasPackageJson: true,
    });
    const view = render(<DependenciesPanel />);

    fireEvent.click(screen.getByTestId('dependency-install-lodash'));
    view.unmount();

    await waitFor(() => expect(bridge.installJs).toHaveBeenCalledTimes(1));
    expect(bridge.installJs.mock.calls[0]![1]).toEqual(['lodash']);
  });

  it('keeps coalescing clicks when the same tab updates filePath inside the window', async () => {
    const bridge = installMockBridge({
      installJs: vi.fn(async () => ({
        statuses: { lodash: 'installed', 'date-fns': 'installed' },
        outcome: 'success' as const,
        failureReason: null,
        cwd: '/p',
        exitCode: 0,
      })),
    });

    setActiveTab({ id: 'tab-rename', filePath: '/p/a.js' });
    seedDetection({
      tabId: 'tab-rename',
      rows: [
        { name: 'lodash', status: 'detected' },
        { name: 'date-fns', status: 'detected' },
      ],
      cwdHasPackageJson: true,
    });
    render(<DependenciesPanel />);

    fireEvent.click(screen.getByTestId('dependency-install-lodash'));
    // Saving/updating filePath on the same tab must not flush the pending batch early.
    act(() => setActiveTab({ id: 'tab-rename', filePath: '/p/b.js' }));
    expect(bridge.installJs).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('dependency-install-date-fns'));
    await new Promise((r) => setTimeout(r, 700));

    expect(bridge.installJs).toHaveBeenCalledTimes(1);
    const [, names, targetPath] = bridge.installJs.mock.calls[0]!;
    expect(targetPath).toBe('/p/b.js');
    expect((names as string[]).sort()).toEqual(['date-fns', 'lodash']);
  });

  it('names each install button after its package', () => {
    installMockBridge();
    setActiveTab({ id: 'tab-names', filePath: '/p/file.js' });
    seedDetection({
      tabId: 'tab-names',
      rows: [
        { name: 'lodash', status: 'detected' },
        { name: 'date-fns', status: 'detected' },
      ],
      cwdHasPackageJson: true,
    });
    render(<DependenciesPanel />);

    expect(screen.getByRole('button', { name: 'Install lodash' })).toBe(screen.getByTestId('dependency-install-lodash'));
    expect(screen.getByRole('button', { name: 'Install date-fns' })).toBe(screen.getByTestId('dependency-install-date-fns'));
  });

  it('disables other install buttons while one install is in flight', async () => {
    installMockBridge({
      installJs: vi.fn(
        () => new Promise<DependencyInstallResult>(() => {})
      ),
    });

    setActiveTab({ id: 'tab-inflight', filePath: '/p/file.js' });
    seedDetection({
      tabId: 'tab-inflight',
      rows: [
        { name: 'lodash', status: 'detected' },
        { name: 'date-fns', status: 'detected' },
      ],
      cwdHasPackageJson: true,
    });
    render(<DependenciesPanel />);

    fireEvent.click(screen.getByTestId('dependency-install-lodash'));
    await new Promise((r) => setTimeout(r, 600));

    await waitFor(() => {
      const other = screen.getByTestId(
        'dependency-install-date-fns'
      ) as HTMLButtonElement;
      expect(other.disabled).toBe(true);
      expect(other.title).toMatch(/current install/u);
    });
  });

  it('renders the "Install all" header button when ≥2 rows are detected', () => {
    setActiveTab({ id: 'tab-all', filePath: '/p/file.js' });
    seedDetection({
      tabId: 'tab-all',
      rows: [
        { name: 'lodash', status: 'detected' },
        { name: 'date-fns', status: 'detected' },
        { name: 'react', status: 'installed' },
      ],
      cwdHasPackageJson: true,
    });
    render(<DependenciesPanel />);
    const btn = screen.getByTestId('dependencies-install-all');
    expect(btn.textContent).toMatch(/Install 2 packages/u);
  });

  it('does not render "Install all" when only a single row is detected', () => {
    setActiveTab({ id: 'tab-one', filePath: '/p/file.js' });
    seedDetection({
      tabId: 'tab-one',
      rows: [
        { name: 'lodash', status: 'detected' },
        { name: 'react', status: 'installed' },
      ],
      cwdHasPackageJson: true,
    });
    render(<DependenciesPanel />);
    expect(screen.queryByTestId('dependencies-install-all')).toBeNull();
  });

  it('appends streamed log chunks to the install log surface', async () => {
    let logHandler: ((event: DependencyInstallLogEvent) => void) | null = null;
    installMockBridge({
      installJs: vi.fn(
        () =>
          new Promise<DependencyInstallResult>(() => {
            // Never resolve in this test — we just want to observe the
            // log surface while the install is "running".
          })
      ),
      onInstallLogJs: vi.fn(
        (handler: (event: DependencyInstallLogEvent) => void) => {
          logHandler = handler;
          return () => {};
        }
      ),
    });

    setActiveTab({ id: 'tab-log', filePath: '/p/file.js' });
    seedDetection({
      tabId: 'tab-log',
      rows: [{ name: 'lodash', status: 'detected' }],
      cwdHasPackageJson: true,
    });
    render(<DependenciesPanel />);

    fireEvent.click(screen.getByTestId('dependency-install-lodash'));
    await new Promise((r) => setTimeout(r, 600));

    expect(logHandler).not.toBeNull();
    const runId = useDependencyDetectionStore
      .getState()
      .installByTab.get('tab-log')?.runId;
    expect(runId).toBeTruthy();

    act(() => {
      logHandler!({
        runId: runId!,
        stream: 'stdout',
        chunk: 'npm WARN deprecated foo@1.0.0\n',
      });
    });

    await waitFor(() => {
      const out = screen.getByTestId('dependencies-install-log-output');
      expect(out.textContent).toMatch(/npm WARN deprecated/u);
    });
  });

  it('retains streamed npm logs emitted while the panel is unmounted', async () => {
    let activeHandler: ((event: DependencyInstallLogEvent) => void) | null = null;
    installMockBridge({
      installJs: vi.fn(
        () =>
          new Promise<DependencyInstallResult>(() => {
            // Keep running across unmount so streamed chunks arrive in the background.
          })
      ),
      onInstallLogJs: vi.fn(
        (handler: (event: DependencyInstallLogEvent) => void) => {
          activeHandler = handler;
          return () => {
            if (activeHandler === handler) activeHandler = null;
          };
        }
      ),
    });

    setActiveTab({ id: 'tab-bg-log', filePath: '/p/file.js' });
    seedDetection({
      tabId: 'tab-bg-log',
      rows: [{ name: 'lodash', status: 'detected' }],
      cwdHasPackageJson: true,
    });
    const first = render(<DependenciesPanel />);

    fireEvent.click(screen.getByTestId('dependency-install-lodash'));
    // Unmounting flushes the coalesced batch and must keep receiving its log stream.
    first.unmount();

    await waitFor(() =>
      expect(useDependencyDetectionStore.getState().installByTab.get('tab-bg-log')?.runId).toBeTruthy()
    );
    const runId = useDependencyDetectionStore.getState().installByTab.get('tab-bg-log')!.runId!;

    act(() => {
      activeHandler?.({
        runId,
        stream: 'stdout',
        chunk: 'added 42 packages\n',
      });
    });

    render(<DependenciesPanel />);
    const out = await screen.findByTestId('dependencies-install-log-output');
    expect(out.textContent).toMatch(/added 42 packages/u);
  });

  it('keeps streaming npm logs for tab A while switched to tab B and isolates them per tab', async () => {
    let activeHandler: ((event: DependencyInstallLogEvent) => void) | null = null;
    installMockBridge({
      installJs: vi.fn(() => new Promise<DependencyInstallResult>(() => {})),
      onInstallLogJs: vi.fn((handler: (event: DependencyInstallLogEvent) => void) => {
        activeHandler = handler;
        return () => {
          if (activeHandler === handler) activeHandler = null;
        };
      }),
    });

    setActiveTab({ id: 'tab-a', filePath: '/p/a.js' });
    seedDetection({ tabId: 'tab-a', rows: [{ name: 'lodash', status: 'detected' }], cwdHasPackageJson: true });
    seedDetection({ tabId: 'tab-b', rows: [{ name: 'zod', status: 'detected' }], cwdHasPackageJson: true });
    render(<DependenciesPanel />);

    fireEvent.click(screen.getByTestId('dependency-install-lodash'));
    act(() => setActiveTab({ id: 'tab-b', filePath: '/p/b.js' }));

    await waitFor(() =>
      expect(useDependencyDetectionStore.getState().installByTab.get('tab-a')?.runId).toBeTruthy()
    );
    const runId = useDependencyDetectionStore.getState().installByTab.get('tab-a')!.runId!;

    act(() => {
      activeHandler?.({ runId, stream: 'stdout', chunk: 'tab-a background output\n' });
    });

    // Tab B must not show Tab A's log output.
    expect(screen.queryByTestId('dependencies-install-log-output')).toBeNull();

    act(() => setActiveTab({ id: 'tab-a', filePath: '/p/a.js' }));
    const out = await screen.findByTestId('dependencies-install-log-output');
    expect(out.textContent).toMatch(/tab-a background output/u);
  });

  it('retries subscribing to onInstallLogJs if an earlier subscription call threw', async () => {
    const { ensureJsInstallLogSubscription } = await import(
      '../../src/renderer/stores/dependencyDetectionStore'
    );
    let calls = 0;
    const onInstallLogJs = vi.fn(() => {
      calls += 1;
      if (calls === 1) throw new Error('preload bridge transiently unavailable');
      return () => {};
    });
    installMockBridge({ onInstallLogJs });

    expect(() => ensureJsInstallLogSubscription()).toThrow('preload bridge transiently unavailable');
    expect(() => ensureJsInstallLogSubscription()).not.toThrow();
    expect(onInstallLogJs).toHaveBeenCalledTimes(2);
  });

  it('reopens a hidden log surface when the next install starts', async () => {
    let logHandler: ((event: DependencyInstallLogEvent) => void) | null = null;
    const installResolvers: Array<(value: DependencyInstallResult) => void> = [];
    installMockBridge({
      installJs: vi.fn(
        () =>
          new Promise<DependencyInstallResult>((resolve) => {
            installResolvers.push(resolve);
          })
      ),
      onInstallLogJs: vi.fn(
        (handler: (event: DependencyInstallLogEvent) => void) => {
          logHandler = handler;
          return () => {};
        }
      ),
    });

    setActiveTab({ id: 'tab-log-reopen', filePath: '/p/file.js' });
    seedDetection({
      tabId: 'tab-log-reopen',
      rows: [
        { name: 'lodash', status: 'detected' },
        { name: 'date-fns', status: 'detected' },
      ],
      cwdHasPackageJson: true,
    });
    render(<DependenciesPanel />);

    fireEvent.click(screen.getByTestId('dependency-install-lodash'));
    await new Promise((r) => setTimeout(r, 600));
    const firstRunId = useDependencyDetectionStore
      .getState()
      .installByTab.get('tab-log-reopen')?.runId;
    act(() => {
      logHandler!({
        runId: firstRunId!,
        stream: 'stdout',
        chunk: 'added lodash\n',
      });
      installResolvers[0]!({
        statuses: { lodash: 'installed' },
        outcome: 'success',
        failureReason: null,
        cwd: '/p',
        exitCode: 0,
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('dependencies-install-log-dismiss')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('dependencies-install-log-dismiss'));
    await waitFor(() => {
      expect(
        screen.queryByTestId('dependencies-install-log-output')
      ).toBeNull();
    });

    fireEvent.click(screen.getByTestId('dependency-install-date-fns'));
    await new Promise((r) => setTimeout(r, 600));

    await waitFor(() => {
      expect(screen.getByTestId('dependencies-install-cancel')).toBeTruthy();
      expect(screen.getByTestId('dependencies-install-log-output')).toBeTruthy();
    });
  });

  it('renders the cancel button in Spanish tuteo under ES locale', async () => {
    installMockBridge({
      installJs: vi.fn(
        () => new Promise<DependencyInstallResult>(() => {})
      ),
    });
    await i18next.changeLanguage('es');
    try {
      setActiveTab({ id: 'tab-es', filePath: '/p/file.js' });
      seedDetection({
        tabId: 'tab-es',
        rows: [{ name: 'lodash', status: 'detected' }],
        cwdHasPackageJson: true,
      });
      render(<DependenciesPanel />);

      fireEvent.click(screen.getByTestId('dependency-install-lodash'));
      await new Promise((r) => setTimeout(r, 600));

      await waitFor(() => {
        const cancel = screen.getByTestId('dependencies-install-cancel');
        expect(cancel.textContent).toMatch(/Cancela/u);
      });
    } finally {
      await i18next.changeLanguage('en');
    }
  });

  it('offers no Cancel while a scratchpad-cache install runs, since nothing can cancel it', async () => {
    installMockBridge({
      scratchpad: {
        list: vi.fn().mockResolvedValue({ ok: true, packages: [] }),
        install: vi.fn(() => new Promise(() => {})),
        remove: vi.fn(),
        clear: vi.fn(),
      },
    });
    setActiveTab({ id: 'tab-scratch-running' });
    seedDetection({
      tabId: 'tab-scratch-running',
      rows: [{ name: 'dayjs', status: 'detected' }],
      cwdHasPackageJson: false,
    });
    render(<DependenciesPanel />);

    fireEvent.click(screen.getByTestId('dependency-install-dayjs'));

    await screen.findByTestId('dependencies-install-log', undefined, { timeout: 2000 });
    expect(screen.queryByTestId('dependencies-install-cancel')).toBeNull();
  });

  it('logs a localized explanation when scratchpad install fails with unavailable and no detail', async () => {
    installMockBridge({
      scratchpad: {
        list: vi.fn().mockResolvedValue({ ok: true, packages: [] }),
        install: vi.fn().mockResolvedValue({ ok: false, packages: [], reason: 'unavailable' }),
        remove: vi.fn(),
        clear: vi.fn(),
      },
    });
    setActiveTab({ id: 'tab-scratch-fail' });
    seedDetection({
      tabId: 'tab-scratch-fail',
      rows: [{ name: 'dayjs', status: 'detected' }],
      cwdHasPackageJson: false,
    });
    render(<DependenciesPanel />);

    fireEvent.click(screen.getByTestId('dependency-install-dayjs'));
    await new Promise((r) => setTimeout(r, 600));

    await waitFor(() => {
      const log = screen.getByTestId('dependencies-install-log-output');
      expect(log.textContent).toMatch(/Could not install/u);
    });
  });
});
