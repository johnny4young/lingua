/**
 * Smoke tests for FloatingActionPill.
 *
 * Covers the pieces a regression would silently break:
 *   1. The pill renders with the active tab's language label and the
 *      mode-aware action button labelled by `currentWorkflow`.
 *   2. Clicking the action button fires `run()` (not `stop()`) when
 *      `isRunning === false`.
 *   3. Toolbar overlay actions live in the pill, while Settings remains
 *      a single trailing cog.
 *
 * The hook chain transitively pulls in esbuild-wasm (via useRunner →
 * executeTabManually) which fails to initialize under jsdom; the
 * `useRunner` hook is mocked to a deterministic stub.
 */

import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18next from 'i18next';
import { initI18n } from '@/i18n';
import { FloatingActionPill } from '@/components/Toolbar/FloatingActionPill';
import { useEditorStore } from '@/stores/editorStore';
import { useUIStore } from '@/stores/uiStore';
import { useBootstrapProgressStore } from '@/stores/bootstrapProgressStore';
import { runInputKey, useResultStore } from '@/stores/resultStore';
import { useDebuggerStore } from '@/stores/debuggerStore';
import { resetLessonProgressStoreForTests, useLessonProgressStore } from '@/stores/lessonProgressStore';
import { useCommandBarSlotStore } from '@/stores/commandBarSlotStore';

const runMock = vi.fn();
const stopMock = vi.fn();
const isRunningRef = { current: false };
const initializingRef = { current: false as boolean, message: null as string | null };

vi.mock('@/hooks/useRunner', () => ({
  useRunner: () => ({
    run: runMock,
    stop: stopMock,
    isRunning: isRunningRef.current,
    isInitializing: initializingRef.current,
    loadingMessage: initializingRef.message,
  }),
}));

vi.mock('@/hooks/useEntitlement', () => ({
  currentEffectiveTier: () => 'pro',
  useEffectiveTier: () => 'pro',
}));
// Store-side tier checks (tab budget in editorTabActions) now read from
// stores/licenseSelectors, not the hook — mock it there too.
vi.mock('@/stores/licenseSelectors', () => ({
  currentEffectiveTier: () => 'pro',
}));

beforeEach(async () => {
  useResultStore.setState({ isAutoRunning: false });
  await initI18n();
  runMock.mockClear();
  stopMock.mockClear();
  isRunningRef.current = false;
  initializingRef.current = false;
  initializingRef.message = null;
  useEditorStore.setState({
    tabs: [
      {
        id: 'tab-ts',
        name: 'main.ts',
        language: 'typescript',
        content: 'console.log(1)',
        isDirty: false,
      },
    ],
    activeTabId: 'tab-ts',
    pendingReveal: null,
  });
  useUIStore.setState({ actionPillPosition: null });
  useBootstrapProgressStore.getState().clear();
  useDebuggerStore.setState({
    breakpoints: {},
    breakpointOrder: [],
    watches: [],
    session: null,
    pausedFrame: null,
    drawerCollapsed: false,
  });
});

function renderPill(props: ComponentProps<typeof FloatingActionPill> = {}) {
  return render(
    <I18nextProvider i18n={i18next}>
      <FloatingActionPill {...props} />
    </I18nextProvider>,
  );
}

describe('FloatingActionPill', () => {
  it('hides the autosave indicator while storage works', () => {
    renderPill();
    expect(screen.queryByTestId('action-pill-autosave')).toBeNull();
  });

  it('says not saved when storage is blocked', () => {
    document.documentElement.dataset.storage = 'memory';
    try {
      renderPill();
      const chip = screen.getByTestId('action-pill-autosave');
      expect(chip.textContent).toBe('not saved');
      expect(chip.querySelector('.bg-warning-fg')).not.toBeNull();
    } finally {
      delete document.documentElement.dataset.storage;
    }
  });

  it('offers SQL, HTTP, and Utilities workspace switchers in the language menu', async () => {
    const user = userEvent.setup();
    renderPill();
    await user.click(screen.getByTestId('action-pill-lang'));
    expect(screen.getByTestId('action-pill-open-sql')).toBeTruthy();
    expect(screen.getByTestId('action-pill-open-http')).toBeTruthy();
    expect(screen.getByTestId('action-pill-open-utilities')).toBeTruthy();
    await user.click(screen.getByTestId('action-pill-open-sql'));
    expect(useEditorStore.getState().tabs.some(tab => tab.kind === 'sql')).toBe(true);
  });

  it('renders language label and workflow-aware action button', () => {
    renderPill();
    expect(screen.getByTestId('floating-action-pill')).toBeTruthy();
    expect(screen.getByTestId('action-pill-lang').textContent).toContain('TypeScript');
    // Default workflow when none is set is `'run'` per the unified
    // mode-aware button. The button must be present and not disabled.
    const run = screen.getByTestId('action-pill-run') as HTMLButtonElement;
    expect(run.disabled).toBe(false);
    expect(run.getAttribute('data-tour-id')).toBe('run-button');
  });

  it('turns the verb into New scratch on the start page, where no tab is open', async () => {
    useEditorStore.setState({ tabs: [], activeTabId: null });
    renderPill();
    const verb = screen.getByTestId('action-pill-run') as HTMLButtonElement;
    expect(verb.disabled).toBe(false);
    expect(verb.getAttribute('data-verb')).toBe('new-scratch');
    expect(verb.getAttribute('aria-label')).toBe('New scratch');
    expect(verb.querySelector('kbd')).toBeNull();

    await userEvent.setup().click(verb);

    expect(useEditorStore.getState().tabs).toHaveLength(1);
    expect(useEditorStore.getState().tabs[0]?.language).toBe('javascript');
  });

  it('offers Run tests in file when the code editor publishes one', async () => {
    const run = vi.fn();
    const user = userEvent.setup();
    renderPill();
    await user.click(screen.getByTestId('action-pill-run-menu'));
    expect(screen.queryByTestId('action-pill-run-test-file')).toBeNull();
    await user.click(screen.getByTestId('action-pill-run-menu'));
    act(() => useCommandBarSlotStore.getState().setTestFileRun({ disabled: false, run }));
    await user.click(screen.getByTestId('action-pill-run-menu'));
    await user.click(screen.getByTestId('action-pill-run-test-file'));
    expect(run).toHaveBeenCalledTimes(1);
    act(() => useCommandBarSlotStore.getState().setTestFileRun(null));
  });

  it('pulses Run while the results are stale, but not while it runs', () => {
    useEditorStore.setState(state => ({ tabs: state.tabs.map(tab => ({ ...tab, workflowMode: 'run' as const })) }));
    useResultStore.setState({
      ranCode: { tabId: 'tab-ts', code: 'console.log(0)', input: runInputKey(undefined, undefined), at: 1 },
      lineResults: [{ line: 1, value: '0', type: 'log' }],
    });
    const { rerender } = renderPill();
    expect(screen.getByTestId('action-pill-run').getAttribute('data-stale')).toBe('true');
    isRunningRef.current = true;
    rerender(
      <I18nextProvider i18n={i18next}>
        <FloatingActionPill />
      </I18nextProvider>,
    );
    expect(screen.getByTestId('action-pill-run').getAttribute('data-stale')).toBeNull();
    useResultStore.setState({ ranCode: null, lineResults: [] });
  });

  it('fires run() when the action button is clicked while idle', async () => {
    const user = userEvent.setup();
    renderPill();
    await user.click(screen.getByTestId('action-pill-run'));
    expect(runMock).toHaveBeenCalledTimes(1);
    expect(stopMock).not.toHaveBeenCalled();
  });

  it('closes the workflow menu when the primary action is clicked', async () => {
    const user = userEvent.setup();
    renderPill();

    await user.click(screen.getByTestId('action-pill-run-menu'));
    expect(screen.getByRole('menu')).toBeTruthy();

    await user.click(screen.getByTestId('action-pill-run'));

    expect(runMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('allows Debug to run even with no breakpoints set', async () => {
    const user = userEvent.setup();
    renderPill();

    await user.click(screen.getByTestId('action-pill-run-menu'));
    const debug = screen.getByTestId(
      'action-pill-workflow-option-debug',
    ) as HTMLButtonElement;
    expect(debug.disabled).toBe(false);

    await user.click(debug);
    expect(runMock).toHaveBeenCalledWith({ debug: true });
  });

  it('keeps the primary Debug action enabled when every breakpoint is disabled', () => {
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-ts',
          name: 'main.ts',
          language: 'typescript',
          content: 'console.log(1)',
          workflowMode: 'debug',
          isDirty: false,
        },
      ],
      activeTabId: 'tab-ts',
      pendingReveal: null,
    });
    useDebuggerStore.getState().toggleBreakpoint('tab-ts', 1);
    useDebuggerStore.getState().setAllBreakpointsEnabled(false);

    renderPill();

    const debug = screen.getByTestId('action-pill-run') as HTMLButtonElement;
    expect(debug.disabled).toBe(false);
  });

  it('explains unsupported Scratchpad choices from the workflow matrix', async () => {
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-ruby',
          name: 'main.rb',
          language: 'ruby',
          content: 'puts 1',
          workflowMode: 'run',
          isDirty: false,
        },
      ],
      activeTabId: 'tab-ruby',
      pendingReveal: null,
    });
    const user = userEvent.setup();
    renderPill();

    await user.click(screen.getByTestId('action-pill-run-menu'));
    const scratchpad = screen.getByTestId(
      'action-pill-workflow-option-scratchpad',
    ) as HTMLButtonElement;

    expect(scratchpad.disabled).toBe(true);
    expect(scratchpad.title).toContain(
      "Scratchpad auto-run isn't available for this language yet.",
    );
    expect(scratchpad.textContent).toContain(
      "Scratchpad auto-run isn't available for this language yet.",
    );
  });

  it.each([
    ['en', 'Stop'],
    ['es', 'Detener'],
  ])('names the primary action Stop in %s and keeps it available', async (language, label) => {
    await i18next.changeLanguage(language);
    isRunningRef.current = true;
    renderPill();

    const stop = screen.getByTestId('action-pill-run') as HTMLButtonElement;
    expect(stop.disabled).toBe(false);
    expect(stop.getAttribute('aria-label')).toBe(label);
    expect(stop.textContent).toContain(label);
    expect((screen.getByTestId('action-pill-run-menu') as HTMLButtonElement).disabled).toBe(true);
    await userEvent.setup().click(stop);
    expect(stopMock).toHaveBeenCalledTimes(1);
    expect(runMock).not.toHaveBeenCalled();
  });

  it('keeps Python bootstrap progress visible without hiding the Stop action', async () => {
    await i18next.changeLanguage('en');
    isRunningRef.current = true;
    useEditorStore.setState({
      tabs: [
        { id: 'tab-py', name: 'main.py', language: 'python', content: 'print(1)', isDirty: false },
      ],
      activeTabId: 'tab-py',
    });
    renderPill();
    act(() => {
      useBootstrapProgressStore.getState().report({
        language: 'python',
        loadedBytes: 2 * 1024 * 1024,
        totalBytes: null,
      });
    });
    const stop = screen.getByTestId('action-pill-run');
    expect(stop.getAttribute('aria-label')).toBe('Stop');
    expect(stop.textContent).toContain('Stop');
    expect(stop.textContent).toContain('2.0 MB');
  });

  it('keeps a compilation message visible beside the Stop action', async () => {
    await i18next.changeLanguage('en');
    isRunningRef.current = true;
    initializingRef.current = true;
    initializingRef.message = 'Compiling Rust...';
    useEditorStore.setState({
      tabs: [{ id: 'tab-rs', name: 'main.rs', language: 'rust', content: 'fn main() {}', isDirty: false }],
      activeTabId: 'tab-rs',
    });
    renderPill();
    const stop = screen.getByTestId('action-pill-run');
    expect(stop.getAttribute('aria-label')).toBe('Stop');
    expect(stop.textContent).toContain('Compiling Rust...');
  });

  it('keeps Utilities state and recipe progress in the overflow menu', async () => {
    useLessonProgressStore.setState({
      entries: { 'recipe-a': { status: 'passed' } } as never,
    });
    try {
      renderPill({ onOpenUtilities: vi.fn(), utilitiesOpen: true, onOpenRecipes: vi.fn() });
      await userEvent.setup().click(screen.getByTestId('action-pill-overflow'));
      const utilities = screen.getByTestId('action-pill-overflow-utilities');
      expect(utilities.getAttribute('role')).toBe('menuitemcheckbox');
      expect(utilities.getAttribute('aria-checked')).toBe('true');
      expect(screen.getByTestId('action-pill-overflow-recipes').getAttribute('role')).toBe('menuitem');
      expect(screen.getByTestId('action-pill-overflow-recipes-badge').textContent).toBe('1');
    } finally {
      resetLessonProgressStoreForTests();
    }
  });

  it('shows the Settings cog only when onOpenSettings is provided', async () => {
    const user = userEvent.setup();
    const { unmount } = renderPill();
    expect(screen.queryByTestId('action-pill-settings')).toBeNull();
    unmount();

    const onOpenSettings = vi.fn();
    renderPill({ onOpenSettings });
    const cog = screen.getByTestId('action-pill-settings');
    expect(cog).toBeTruthy();
    await user.click(cog);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('routes the moved toolbar shortcuts from the pill', async () => {
    const user = userEvent.setup();
    const onOpenQuickOpen = vi.fn();
    const onOpenPalette = vi.fn();
    const onOpenSnippets = vi.fn();
    const onOpenUtilities = vi.fn();

    renderPill({
      onOpenQuickOpen,
      onOpenPalette,
      onOpenSnippets,
      onOpenUtilities,
      utilitiesOpen: true,
    });

    await user.click(screen.getByTestId('action-pill-quick-open'));
    await user.click(screen.getByTestId('action-pill-search'));
    await user.click(screen.getByTestId('action-pill-snippets'));
    const utilitiesButton = screen.getByTestId('action-pill-utilities');
    expect(utilitiesButton.getAttribute('aria-pressed')).toBe('true');
    await user.click(utilitiesButton);

    expect(onOpenQuickOpen).toHaveBeenCalledOnce();
    expect(onOpenPalette).toHaveBeenCalledOnce();
    expect(onOpenSnippets).toHaveBeenCalledOnce();
    expect(onOpenUtilities).toHaveBeenCalledOnce();
  });

  it('creates a new tab when the current language is picked again', async () => {
    const user = userEvent.setup();
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-js',
          name: 'main.js',
          language: 'javascript',
          content: 'console.log(1)',
          isDirty: false,
        },
      ],
      activeTabId: 'tab-js',
      pendingReveal: null,
    });

    renderPill();
    await user.click(screen.getByTestId('action-pill-lang'));
    expect(screen.queryByText('Active')).toBeNull();
    let menu = screen.getByRole('menu');
    expect(menu.querySelector('[data-monogram="JS"]')).toBeTruthy();
    expect(menu.querySelector('[data-monogram="TS"]')).toBeTruthy();
    expect(within(menu).getByRole('menuitemradio', { name: /Ruby/ })).toBeTruthy();
    await user.click(within(menu).getByRole('menuitemradio', { name: /JavaScript/ }));

    await user.click(screen.getByTestId('action-pill-lang'));
    menu = screen.getByRole('menu');
    await user.click(within(menu).getByRole('menuitemradio', { name: /JavaScript/ }));

    const javascriptTabs = useEditorStore
      .getState()
      .tabs.filter((tab) => tab.language === 'javascript');
    expect(javascriptTabs).toHaveLength(3);
  });

  it('does not leave an empty runtime separator for languages without runtime modes', () => {
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-go',
          name: 'main.go',
          language: 'go',
          content: 'package main',
          isDirty: false,
        },
      ],
      activeTabId: 'tab-go',
      pendingReveal: null,
    });

    renderPill();

    expect(screen.queryByTestId('action-pill-runtime')).toBeNull();
    const structuralDividers = Array.from(
      document.body.querySelectorAll('.action-pill-divider'),
    ).filter((node) => !node.classList.contains('action-pill-meta-divider'));
    expect(structuralDividers).toHaveLength(1);
  });

  it('does not replace idle Run with progress from a cancelled initialization', () => {
    useEditorStore.setState({ tabs: [{ id: 'stopped-python', name: 'stopped.py', language: 'python', content: 'print(1)', isDirty: false }], activeTabId: 'stopped-python' });
    renderPill();
    act(() => {
      useBootstrapProgressStore.getState().report({ language: 'python', loadedBytes: 1024 * 1024, totalBytes: null });
    });
    expect(screen.getByTestId('action-pill-run').textContent).not.toContain('MB');
  });

  it('only shows bootstrap progress for the active tab language', async () => {
    useResultStore.setState({ isAutoRunning: true });
    renderPill();
    act(() => {
      useBootstrapProgressStore.getState().report({
        language: 'python',
        loadedBytes: 2 * 1024 * 1024,
        totalBytes: null,
      });
    });
    expect(screen.getByTestId('action-pill-run').textContent).not.toContain('Python');
    expect(screen.getByTestId('action-pill-run').textContent).not.toContain('MB');

    act(() => {
      useEditorStore.setState({
        tabs: [
          {
            id: 'tab-py',
            name: 'main.py',
            language: 'python',
            content: 'print(42)',
            isDirty: false,
          },
        ],
        activeTabId: 'tab-py',
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('action-pill-run').textContent).toContain('Python');
      expect(screen.getByTestId('action-pill-run').textContent).toContain('2.0 MB');
    });
  });

  it('offers every implemented JS/TS runtime in the floating runtime picker', async () => {
    const user = userEvent.setup();
    renderPill();

    await user.click(screen.getByTestId('action-pill-runtime'));

    const menu = screen.getByRole('menu');
    expect(within(menu).getByTestId('action-pill-runtime-option-worker')).toBeTruthy();
    expect(within(menu).getByTestId('action-pill-runtime-option-node')).toBeTruthy();
    expect(within(menu).getByTestId('action-pill-runtime-option-browser-preview')).toBeTruthy();
    expect(within(menu).getByTestId('action-pill-runtime-option-deno')).toBeTruthy();
    expect(within(menu).getByTestId('action-pill-runtime-option-bun')).toBeTruthy();

    await user.click(within(menu).getByTestId('action-pill-runtime-option-deno'));

    expect(
      useEditorStore.getState().tabs.find((tab) => tab.id === 'tab-ts')?.runtimeMode
    ).toBe('deno');
    await waitFor(() => {
      expect(screen.getByTestId('action-pill-runtime').textContent).toContain('Deno');
    });

    // The current choice is a checked radio item and takes focus when the menu opens.
    await user.click(screen.getByTestId('action-pill-runtime'));
    const deno = screen.getByRole('menuitemradio', { name: /Deno/ });
    expect(deno.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('action-pill-runtime-option-worker').getAttribute('aria-checked')).toBe('false');
    expect(document.activeElement).toBe(deno);
  });

  it('checks and focuses the current language and workflow when their menus open', async () => {
    const user = userEvent.setup();
    renderPill();

    await user.click(screen.getByTestId('action-pill-lang'));
    const current = screen.getByTestId('action-pill-lang-typescript');
    expect(current.getAttribute('role')).toBe('menuitemradio');
    expect(current.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(current);
    await user.keyboard('{Escape}');

    await user.click(screen.getByTestId('action-pill-run-menu'));
    const run = screen.getByTestId('action-pill-workflow-option-run');
    expect(run.getAttribute('role')).toBe('menuitemradio');
    expect(run.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(run);
  });

  it('marks a missing desktop binary and offers recovery instead of selecting it', async () => {
    const originalLingua = window.lingua;
    Object.defineProperty(window, 'lingua', {
      configurable: true,
      value: {
        platform: 'darwin',
        openExternal: vi.fn().mockResolvedValue(true),
        node: { detect: vi.fn().mockResolvedValue({ installed: false }) },
        deno: { detect: vi.fn().mockResolvedValue({ installed: true }) },
        bun: { detect: vi.fn().mockResolvedValue({ installed: true }) },
      },
    });
    try {
      const user = userEvent.setup();
      renderPill();
      await user.click(screen.getByTestId('action-pill-runtime'));
      const nodeOption = screen.getByTestId('action-pill-runtime-option-node');
      await waitFor(() => expect(nodeOption.textContent).toContain('Install Node.js'));
      await user.click(nodeOption);
      expect(useEditorStore.getState().tabs[0]?.runtimeMode).toBeUndefined();
      expect(useUIStore.getState().statusNotice).toMatchObject({
        messageKey: 'nativeToolchain.missing.message',
        values: { toolchain: 'Node.js' },
      });
    } finally {
      Object.defineProperty(window, 'lingua', { configurable: true, value: originalLingua });
    }
  });

  it('shows Go and Rust toolchain state in the desktop language menu without blocking editing', async () => {
    const originalLingua = window.lingua;
    const goDetect = vi.fn().mockResolvedValue({ installed: false, reason: 'missing' });
    const rustDetect = vi.fn().mockResolvedValue({ installed: true });
    Object.defineProperty(window, 'lingua', {
      configurable: true,
      value: {
        platform: 'darwin',
        go: { detect: goDetect },
        rust: { detect: rustDetect },
      },
    });
    try {
      const user = userEvent.setup();
      renderPill();
      await user.click(screen.getByTestId('action-pill-lang'));
      const menu = screen.getByRole('menu');
      await waitFor(() => {
        expect(within(menu).getByRole('menuitemradio', { name: /Go/ }).textContent).toContain('Install Go to run');
        expect(within(menu).getByRole('menuitemradio', { name: /Rust/ }).textContent).toContain('Local toolchain ready');
      });
      expect(goDetect).toHaveBeenCalledWith(expect.any(Object));
      await user.click(within(menu).getByRole('menuitemradio', { name: /Go/ }));
      expect(useEditorStore.getState().tabs.some(tab => tab.language === 'go')).toBe(true);
    } finally {
      Object.defineProperty(window, 'lingua', { configurable: true, value: originalLingua });
    }
  });

  it('explains desktop runtimes on web and blocks their selection', async () => {
    const originalLingua = window.lingua;
    Object.defineProperty(window, 'lingua', {
      configurable: true,
      value: { platform: 'web' },
    });
    try {
      const user = userEvent.setup();
      useEditorStore.setState(state => ({
        tabs: state.tabs.map(tab => ({ ...tab, runtimeMode: 'worker' })),
      }));
      renderPill();
      await user.click(screen.getByTestId('action-pill-runtime'));

      for (const mode of ['node', 'deno', 'bun']) {
        const option = screen.getByTestId(`action-pill-runtime-option-${mode}`) as HTMLButtonElement;
        expect(option.disabled).toBe(true);
        expect(option.textContent).toContain('Desktop only');
      }
      expect((screen.getByTestId('action-pill-runtime-option-worker') as HTMLButtonElement).disabled).toBe(false);
      expect((screen.getByTestId('action-pill-runtime-option-browser-preview') as HTMLButtonElement).disabled).toBe(false);
      expect(useEditorStore.getState().tabs[0]?.runtimeMode).toBe('worker');
    } finally {
      Object.defineProperty(window, 'lingua', {
        configurable: true,
        value: originalLingua,
      });
    }
  });

  it('keeps a restored desktop runtime visible but disables Run on web', () => {
    const originalLingua = window.lingua;
    Object.defineProperty(window, 'lingua', {
      configurable: true,
      value: { platform: 'web' },
    });
    try {
      useEditorStore.setState({
        tabs: [{
          id: 'restored-node',
          name: 'restored.js',
          language: 'javascript',
          content: 'console.log(1)',
          runtimeMode: 'node',
          isDirty: false,
        }],
        activeTabId: 'restored-node',
      });
      renderPill();
      expect(screen.getByTestId('action-pill-runtime').textContent).toContain('Node');
      const run = screen.getByTestId('action-pill-run') as HTMLButtonElement;
      expect(run.disabled).toBe(true);
      expect(run.title).toContain('Lingua Desktop');
    } finally {
      Object.defineProperty(window, 'lingua', {
        configurable: true,
        value: originalLingua,
      });
    }
  });

  it.each([
    ['browser-preview', 'Browser preview'],
    ['deno', 'Deno'],
    ['bun', 'Bun'],
  ] as const)('reports the active %s runtime without falling back to Worker', (runtimeMode, label) => {
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-ts',
          name: 'main.ts',
          language: 'typescript',
          content: 'console.log(1)',
          runtimeMode,
          isDirty: false,
        },
      ],
      activeTabId: 'tab-ts',
      pendingReveal: null,
    });

    renderPill();

    expect(screen.getByTestId('action-pill-runtime').textContent).toContain(label);
    expect(screen.getByTestId('action-pill-runtime').textContent).not.toContain('Worker');
  });

  it('moves back to the handoff default when floating positions are reset', async () => {
    useUIStore.getState().setActionPillPosition({ x: 120, y: 64 });
    renderPill();
    const pill = screen.getByTestId('floating-action-pill');
    expect(pill.style.getPropertyValue('--floating-pill-x')).toBe('120px');

    act(() => {
      useUIStore.getState().resetFloatingPositions();
    });

    await waitFor(() => {
      expect(pill.style.getPropertyValue('--floating-pill-y')).toBe('56px');
      expect(pill.style.getPropertyValue('--floating-pill-x')).not.toBe('120px');
    });
  });

  describe('docked in the command bar', () => {
    it('renders inline without the drag handle or the run history', () => {
      renderPill({ docked: true, onOpenSettings: vi.fn() });
      const controls = screen.getByTestId('command-bar-controls');
      expect(controls.className).toContain('action-pill-docked');
      expect(screen.queryByTestId('floating-action-pill')).toBeNull();
      expect(screen.queryByLabelText('Move the floating action pill')).toBeNull();
      expect(controls.textContent).not.toContain('runs');
      expect(screen.getByTestId('action-pill-run')).toBeTruthy();
    });

    it('undocks from the overflow menu and docks back from the floating pill', async () => {
      const user = userEvent.setup();
      useUIStore.getState().setCommandBarDocked(true);
      const { unmount } = renderPill({ docked: true, onOpenSettings: vi.fn() });

      await user.click(screen.getByTestId('action-pill-overflow'));
      await user.click(screen.getByTestId('action-pill-overflow-undock'));
      expect(useUIStore.getState().commandBarDocked).toBe(false);
      expect(localStorage.getItem('lingua-ui:command-bar-docked')).toBe('false');
      unmount();

      renderPill({ onOpenSettings: vi.fn() });
      await user.click(screen.getByTestId('action-pill-overflow'));
      await user.click(screen.getByTestId('action-pill-overflow-dock'));
      expect(useUIStore.getState().commandBarDocked).toBe(true);
    });

    it.each(['sql', 'http', 'utilities'] as const)(
      'keeps only the workspace chip on a %s tab',
      kind => {
        useEditorStore.setState({
          tabs: [
            {
              id: 'tab-ws',
              name: kind,
              language: kind === 'sql' ? 'sql' : 'javascript',
              content: '',
              isDirty: false,
              kind,
            },
          ] as never,
          activeTabId: 'tab-ws',
        });
        renderPill({ docked: true });
        expect(screen.getByTestId('action-pill-lang')).toBeTruthy();
        expect(screen.queryByTestId('action-pill-run')).toBeNull();
        expect(screen.queryByTestId('action-pill-runtime')).toBeNull();
      }
    );

    it('marks Worker as aria-checked in the runtime menu when no tab is open', async () => {
      const user = userEvent.setup();
      useEditorStore.setState({ tabs: [], activeTabId: null });
      renderPill({ docked: true });

      await user.click(screen.getByTestId('action-pill-runtime'));
      expect(screen.getByTestId('action-pill-runtime-option-worker').getAttribute('aria-checked')).toBe('true');
    });
  });
});
