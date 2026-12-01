import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import i18next from 'i18next';
import { EditorEmptyState } from '@/components/Editor/EditorEmptyState';
import { useSessionRestoreBoot } from '@/hooks/useSessionRestoreBoot';
import { createDefaultTab } from '@/stores/editorTabUtils';
import {
  consumeSqlQueryRequest,
  consumeSqlSampleRequest,
  requestSqlQuery,
  useSqlQueryRequest,
} from '@/components/SqlWorkspace/pendingSqlSample';
import { useEditorStore } from '@/stores/editorStore';
import { resetNativeToolchainStoreForTests, useNativeToolchainStore } from '@/stores/nativeToolchainStore';
import { armPendingSessionRestoreSnapshot, clearPendingSessionRestoreSnapshot, useSessionStore } from '@/stores/sessionStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useUIStore } from '@/stores/uiStore';
import { subscribeCommand } from '@/stores/commandBus';
import { SEEDED_SCRATCHPAD_NAME, SEEDED_SCRATCHPAD_SOURCE } from '@/onboarding/seedScratchpad';
import { BUILT_IN_TEMPLATES } from '@/data/templates';
import type { StartPromptEditorProps } from '@/components/Start/StartPromptEditor';
import { DEFAULT_RUN_POLICY_BY_GROUP } from '../../../src/shared/runPolicy';

const { mockExecute } = vi.hoisted(() => ({ mockExecute: vi.fn() }));

vi.mock('@/runners/manager', () => ({ runnerManager: { execute: mockExecute } }));

// Monaco does not run in jsdom; the stand-in keeps the props contract and the editor's class.
vi.mock('@/components/Start/StartPromptEditor', () => ({
  StartPromptEditor: ({ value, ariaLabel, placeholder, onChange, onSubmit }: StartPromptEditorProps) => (
    <div className="monaco-editor" tabIndex={0} data-testid="start-prompt-surface">
      <input
        aria-label={ariaLabel}
        placeholder={placeholder}
        value={value}
        onChange={event => onChange(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter') onSubmit();
        }}
      />
    </div>
  ),
}));

interface LinguaWindow extends Window {
  lingua?: { platform: string };
}

const HOUR = 3_600_000;

function setPlatform(platform: 'web' | 'darwin' | null): void {
  const target = globalThis as unknown as LinguaWindow;
  if (platform) target.lingua = { platform };
  else delete target.lingua;
}

function seedSession({ arm = true }: { arm?: boolean } = {}): void {
  const now = Date.now();
  useSessionStore.setState({
    savedTabs: [
      {
        name: 'latencies.py',
        language: 'python',
        content: 'print(1.24)',
        lastAnswer: { kind: 'code', status: 'ok', numeral: '1.24', label: 's', durationMs: 412, deltaMs: -86, ranAt: now - 2 * HOUR },
      },
      { name: 'never-ran.js', language: 'javascript', content: '' },
      {
        name: 'broken.ts',
        language: 'typescript',
        content: 'throw new TypeError()',
        lastAnswer: { kind: 'code', status: 'error', numeral: '', label: 'TypeError', ranAt: now - 5 * 60_000 },
      },
    ],
    savedActiveIndex: 0,
  });
  if (arm) armPendingSessionRestoreSnapshot();
}

const restoreNotice = () => useUIStore.getState().statusNotice?.messageKey === 'editor.restoreSession.prompt';

describe('Start page', () => {
  beforeEach(async () => {
    await i18next.changeLanguage('en');
    setPlatform(null);
    useEditorStore.setState({ tabs: [], activeTabId: null });
    useSessionStore.setState({ savedTabs: [], savedActiveIndex: -1 });
    clearPendingSessionRestoreSnapshot();
    useSettingsStore.setState({ restoreSessionMode: 'ask' });
    useUIStore.setState({ statusNotice: null, statusNoticeQueue: [] });
    useSettingsStore.setState({ runPolicyByGroup: { ...DEFAULT_RUN_POLICY_BY_GROUP } });
    mockExecute.mockReset();
    resetNativeToolchainStoreForTests();
    consumeSqlSampleRequest();
    consumeSqlQueryRequest();
  });

  afterEach(() => setPlatform(null));

  it('leaves out Pick up when the last session left no answers', () => {
    render(<EditorEmptyState />);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Say something in code.');
    expect(screen.queryByTestId('start-pick-up')).toBeNull();
    expect(screen.getByTestId('start-new')).toBeTruthy();
    expect(screen.getByTestId('start-templates')).toBeTruthy();
  });

  it('lists each answered tab with its numeral, unit, timing and age', () => {
    seedSession();
    render(<EditorEmptyState />);

    const section = screen.getByTestId('start-pick-up');
    expect(within(section).getByText('2 from your last session')).toBeTruthy();
    const first = screen.getByTestId('start-pick-up-row-1');
    expect(first.getAttribute('aria-label')).toBe('Reopen latencies.py');
    expect(first.textContent).toContain('scratch · Python');
    expect(first.textContent).toContain('1.24');
    expect(first.textContent).toContain('412 ms');
    expect(within(first).getByRole('img', { name: '86 ms faster than the run before' })).toBeTruthy();
    const second = screen.getByTestId('start-pick-up-row-2');
    expect(second.textContent).toContain('TypeError');
    expect(screen.queryByTestId('start-pick-up-row-3')).toBeNull();
  });

  it('holds the restore prompt while Pick up offers the session and shows it once a tab opens', () => {
    seedSession({ arm: false });
    renderHook(() => useSessionRestoreBoot(false));
    render(<EditorEmptyState />);

    expect(screen.getByTestId('start-pick-up')).toBeTruthy();
    expect(restoreNotice()).toBe(false);

    act(() => useEditorStore.getState().addTab(createDefaultTab('javascript')));
    expect(useUIStore.getState().statusNotice).toMatchObject({ messageKey: 'editor.restoreSession.prompt', values: { count: 3 } });
  });

  it('shows the restore prompt at once when Pick up has nothing to offer', () => {
    useSessionStore.setState({ savedTabs: [{ name: 'never-ran.js', language: 'javascript', content: '' }], savedActiveIndex: 0 });
    renderHook(() => useSessionRestoreBoot(false));
    render(<EditorEmptyState />);

    expect(screen.queryByTestId('start-pick-up')).toBeNull();
    expect(restoreNotice()).toBe(true);
  });

  it('never shows the held prompt after a row reopens', async () => {
    seedSession({ arm: false });
    renderHook(() => useSessionRestoreBoot(false));
    render(<EditorEmptyState />);

    fireEvent.click(screen.getByTestId('start-pick-up-row-1'));

    await waitFor(() => expect(useEditorStore.getState().tabs.map(tab => tab.name)).toEqual(['latencies.py']));
    expect(restoreNotice()).toBe(false);
  });

  it('reopens one tab from its row or digit and keeps the others offered', async () => {
    seedSession();
    useUIStore.getState().pushStatusNotice({ tone: 'info', messageKey: 'editor.restoreSession.prompt', values: { count: 3 }, sticky: true });
    const { unmount } = render(<EditorEmptyState />);

    fireEvent.keyDown(window, { key: '2' });

    await waitFor(() => expect(useEditorStore.getState().tabs.map(tab => tab.name)).toEqual(['broken.ts']));
    expect(useUIStore.getState().statusNotice).toBeNull();
    unmount();

    useEditorStore.setState({ tabs: [], activeTabId: null });
    render(<EditorEmptyState />);
    expect(screen.getByTestId('start-pick-up-row-1').getAttribute('aria-label')).toBe('Reopen latencies.py');
    expect(screen.queryByTestId('start-pick-up-row-2')).toBeNull();
  });

  it('opens one copy when a row is triggered twice before its restore lands', async () => {
    seedSession();
    render(<EditorEmptyState />);

    fireEvent.keyDown(window, { key: '1' });
    fireEvent.keyDown(window, { key: '1' });

    await waitFor(() => expect(useEditorStore.getState().tabs.map(tab => tab.name)).toEqual(['latencies.py']));
  });

  it('reopens the whole session from Reopen all', async () => {
    seedSession();
    const user = userEvent.setup();
    render(<EditorEmptyState />);

    await user.click(screen.getByTestId('start-reopen-all'));

    await waitFor(() =>
      expect(useEditorStore.getState().tabs.map(tab => tab.name)).toEqual(['latencies.py', 'never-ran.js', 'broken.ts'])
    );
  });

  it('lists only a pinned last session, never the autosave of this one', () => {
    seedSession();
    clearPendingSessionRestoreSnapshot();
    render(<EditorEmptyState />);
    expect(screen.queryByTestId('start-pick-up')).toBeNull();

    act(() => void armPendingSessionRestoreSnapshot());
    expect(screen.getByTestId('start-pick-up')).toBeTruthy();
  });

  it('reads a test answer with the verb agreeing with its numeral in Spanish', async () => {
    await i18next.changeLanguage('es');
    useSessionStore.setState({
      savedTabs: [
        {
          name: 'cart.test.ts',
          language: 'typescript',
          content: '',
          lastAnswer: { kind: 'tests', status: 'error', numeral: '1', unit: 'failed', total: 6, ranAt: Date.now() - HOUR },
        },
      ],
      savedActiveIndex: 0,
    });
    armPendingSessionRestoreSnapshot();
    render(<EditorEmptyState />);
    expect(screen.getByTestId('start-pick-up-row-1').textContent).toContain('de 6 falló');
  });

  it('names SQL and HTTP rows by what answered, with where they ran', () => {
    const ranAt = Date.now() - HOUR;
    useSessionStore.setState({
      savedTabs: [
        {
          name: 'SQL',
          language: 'sql',
          content: '',
          kind: 'sql',
          lastAnswer: { kind: 'sql', status: 'ok', numeral: '12', unit: 'rows', subject: 'orders by city', context: 'orders-dev · Postgres', ranAt },
        },
        {
          name: 'HTTP',
          language: 'http',
          content: '',
          kind: 'http',
          lastAnswer: { kind: 'http', status: 'ok', numeral: '200', unit: 'status', label: 'OK', subject: 'GET /v1/services', context: 'staging', ranAt },
        },
        // Saved before answers carried a context: the row reads the same, without one.
        {
          name: 'SQL',
          language: 'sql',
          content: '',
          kind: 'sql',
          lastAnswer: { kind: 'sql', status: 'ok', numeral: '3', unit: 'rows', subject: 'cities', ranAt },
        },
      ],
      savedActiveIndex: 0,
    });
    armPendingSessionRestoreSnapshot();
    render(<EditorEmptyState />);

    const detail = (row: number) => screen.getByTestId(`start-pick-up-row-${row}`).querySelector('.start-row-detail')?.textContent;
    expect(screen.getByTestId('start-pick-up-row-1').getAttribute('aria-label')).toBe('Reopen orders by city');
    expect(detail(1)).toBe('orders-dev · Postgres');
    expect(detail(2)).toBe('staging');
    expect(screen.getByTestId('start-pick-up-row-3').getAttribute('aria-label')).toBe('Reopen cities');
    expect(detail(3)).toBeUndefined();
  });

  it('holds a short name at its full width and lets a long one truncate no shorter than 12 characters', () => {
    useSessionStore.setState({
      savedTabs: [
        { name: 'a.js', language: 'javascript', content: '', lastAnswer: { kind: 'code', status: 'ok', numeral: '1', ranAt: Date.now() } },
        { name: 'break-even-forecast.ts', language: 'typescript', content: '', lastAnswer: { kind: 'code', status: 'ok', numeral: '2', ranAt: Date.now() } },
        { name: '数据.py', language: 'python', content: '', lastAnswer: { kind: 'code', status: 'ok', numeral: '3', ranAt: Date.now() } },
      ],
      savedActiveIndex: 0,
    });
    armPendingSessionRestoreSnapshot();
    render(<EditorEmptyState />);

    const nameMin = (row: number) =>
      (screen.getByTestId(`start-pick-up-row-${row}`).querySelector('.start-row-name') as HTMLElement).style.getPropertyValue('--start-name-min');
    expect(nameMin(1)).toBe('4ch');
    expect(nameMin(2)).toBe('12ch');
    expect(nameMin(3)).toBe('7ch');
  });

  it('says how each language runs on the web build and opens a scratch tab in it', async () => {
    setPlatform('web');
    const user = userEvent.setup();
    render(<EditorEmptyState />);

    expect(screen.getByTestId('start-new-javascript-availability').textContent).toBe('in the browser');
    expect(screen.getByTestId('start-new-go-availability').textContent).toBe('Desktop only');
    expect(screen.getByTestId('start-new-rust-availability').textContent).toBe('Desktop only');

    await user.click(screen.getByTestId('start-new-python'));
    expect(useEditorStore.getState().tabs[0]?.language).toBe('python');
  });

  it('reads Go and Rust from the toolchain detection on desktop', () => {
    setPlatform('darwin');
    useNativeToolchainStore.getState().report('go', { installed: true });
    useNativeToolchainStore.getState().report('rust', { installed: false, reason: 'missing' });
    render(<EditorEmptyState />);

    expect(screen.getByTestId('start-new-javascript-availability').textContent).toBe('offline');
    expect(screen.getByTestId('start-new-go-availability').textContent).toBe('Go found');
    expect(screen.getByTestId('start-new-rust-availability').textContent).toBe('not installed');
  });

  it('opens workspaces from their tiles', async () => {
    const user = userEvent.setup();
    render(<EditorEmptyState />);

    await user.click(screen.getByTestId('start-workspace-sql'));
    expect(useEditorStore.getState().tabs.map(tab => tab.kind)).toEqual(['sql']);
  });

  it('filters templates by language and opens one with its stable file name', async () => {
    const user = userEvent.setup();
    render(<EditorEmptyState />);
    const list = screen.getByTestId('start-templates-list');
    expect(within(list).getAllByRole('button')).toHaveLength(BUILT_IN_TEMPLATES.length);

    await user.click(screen.getByTestId('start-templates-filter-python'));

    const pythonCount = BUILT_IN_TEMPLATES.filter(template => template.language === 'python').length;
    expect(within(list).getAllByRole('button')).toHaveLength(pythonCount);
    expect(screen.getByTestId('start-templates-filter-python').getAttribute('aria-pressed')).toBe('true');

    await user.click(screen.getByTestId('start-template-py-hello'));
    expect(useEditorStore.getState().tabs[0]).toMatchObject({ name: 'Hello World.py', language: 'python' });
  });

  it('opens the project templates from Templates on desktop', async () => {
    setPlatform('darwin');
    const user = userEvent.setup();
    const listener = vi.fn();
    const unsubscribe = subscribeCommand('overlay.openProjectTemplates', listener);
    try {
      render(<EditorEmptyState />);

      const entry = screen.getByTestId('start-templates-projects');
      expect(entry.textContent).toBe('Projects…');
      expect(entry.getAttribute('aria-haspopup')).toBe('dialog');
      expect(within(screen.getByRole('group', { name: 'Filter templates by language' })).queryByTestId('start-templates-projects')).toBeNull();
      await user.click(entry);
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });

  it('leaves the project templates out of Start on the web build', () => {
    setPlatform('web');
    render(<EditorEmptyState />);
    expect(screen.getByTestId('start-templates')).toBeTruthy();
    expect(screen.queryByTestId('start-templates-projects')).toBeNull();
  });

  it('keeps the prompt line as a scratch tab on Enter', async () => {
    const user = userEvent.setup();
    render(<EditorEmptyState />);
    const prompt = screen.getByTestId('start-prompt');
    const field = within(prompt).getByRole('textbox', { name: 'Run a line of code' });
    expect(field.getAttribute('placeholder')).toBe('[1, 2, 3].map(n => n * n)');
    expect(screen.queryByTestId('start-prompt-hint')).toBeNull();
    expect(screen.queryByTestId('start-prompt-enter')).toBeNull();

    await user.type(field, '6 * 7');
    expect(screen.getByTestId('start-prompt-enter').textContent).toBe('↵keep it as a scratch file');
    await user.keyboard('{Enter}');

    expect(useEditorStore.getState().tabs[0]).toMatchObject({ language: 'javascript', content: '6 * 7' });
  });

  it('marks the answer stale while the line differs from the one that answered', async () => {
    const user = userEvent.setup();
    mockExecute.mockImplementation(async (_language: string, code: string) => ({
      stdout: [],
      stderr: [],
      executionTime: 2,
      magicResults: [{ line: 1, value: code === '6 * 7' ? '42' : '43', kind: 'autoLog' }],
    }));
    // Manual runs the line on Enter, so no pause has to pass.
    useSettingsStore.setState({ runPolicyByGroup: { ...DEFAULT_RUN_POLICY_BY_GROUP, jsTs: 'manual' } });
    render(<EditorEmptyState />);
    const field = screen.getByRole('textbox', { name: 'Run a line of code' });

    await user.type(field, '6 * 7{Enter}');
    const answer = await screen.findByTestId('start-prompt-answer');
    await waitFor(() => expect(answer.textContent).toContain('42'));
    expect(answer.hasAttribute('data-stale')).toBe(false);
    const announced = answer.textContent;

    await user.type(field, ' +');
    expect(answer.hasAttribute('data-stale')).toBe(true);
    // Same text in the live region, so going stale announces nothing.
    expect(answer.textContent).toBe(announced);

    await user.type(field, ' 1{Enter}');
    await waitFor(() => expect(answer.textContent).toContain('43'));
    expect(answer.hasAttribute('data-stale')).toBe(false);
    expect(useEditorStore.getState().tabs).toHaveLength(0);
  });

  it('leaves digits typed into the prompt to the prompt', async () => {
    seedSession();
    render(<EditorEmptyState />);
    const surface = screen.getByTestId('start-prompt-surface');
    surface.focus();
    fireEvent.keyDown(surface, { key: '1' });
    // A reopen restores asynchronously; give it the time the row test waits for.
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });
    expect(useEditorStore.getState().tabs).toHaveLength(0);
  });

  it('offers the starters as or-try chips inside the prompt', async () => {
    const user = userEvent.setup();
    render(<EditorEmptyState />);
    expect(within(screen.getByTestId('start-prompt')).getByTestId('start-try-welcome')).toBeTruthy();

    await user.click(screen.getByTestId('start-try-welcome'));
    expect(useEditorStore.getState().tabs[0]).toMatchObject({ name: SEEDED_SCRATCHPAD_NAME, content: SEEDED_SCRATCHPAD_SOURCE });

    useEditorStore.setState({ tabs: [], activeTabId: null });
    await user.click(screen.getByTestId('start-try-sample-table'));
    expect(useEditorStore.getState().tabs.map(tab => tab.kind)).toEqual(['sql']);
    expect(consumeSqlSampleRequest()).toBe(true);
  });

  it('renders the Start copy in Spanish', async () => {
    seedSession();
    await i18next.changeLanguage('es');
    render(<EditorEmptyState />);

    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Di algo en código.');
    expect(screen.getByText('Retoma donde respondió')).toBeTruthy();
    expect(screen.getByTestId('start-reopen-all').textContent).toBe('Reabrir las 3');
    expect(screen.getByText('Plantillas')).toBeTruthy();
    expect(screen.getByTestId('start-try-sample-table').textContent).toBe('una tabla de ejemplo');
    expect(screen.getByRole('textbox', { name: 'Ejecuta una línea de código' })).toBeTruthy();
  });

  it('switches the Start prompt language and opens SQL queries in the SQL workspace', async () => {
    const user = userEvent.setup();
    render(<EditorEmptyState />);
    const picker = screen.getByTestId('start-prompt-language') as HTMLSelectElement;
    expect(picker.value).toBe('javascript');

    await user.selectOptions(picker, 'python');
    expect(screen.getByRole('textbox', { name: 'Run a line of code' }).getAttribute('placeholder')).toBe(
      '[n * n for n in range(1, 4)]'
    );

    await user.selectOptions(picker, 'sql');
    const field = screen.getByRole('textbox', { name: 'Run a line of code' });
    await user.type(field, 'SELECT 42 AS answer{Enter}');
    expect(useEditorStore.getState().tabs.map(tab => tab.kind)).toEqual(['sql']);
    expect(consumeSqlQueryRequest()).toBe('SELECT 42 AS answer');
  });

  it('caps Pick up at 4 rows initially and reveals the rest via Show more', async () => {
    const now = Date.now();
    useSessionStore.setState({
      savedTabs: Array.from({ length: 6 }, (_, index) => ({
        name: `file-${index + 1}.js`,
        language: 'javascript' as const,
        content: `console.log(${index + 1})`,
        lastAnswer: { kind: 'code' as const, status: 'ok' as const, numeral: String(index + 1), ranAt: now - index * 60_000 },
      })),
      savedActiveIndex: 0,
    });
    armPendingSessionRestoreSnapshot();
    const user = userEvent.setup();
    render(<EditorEmptyState />);

    expect(screen.getByTestId('start-pick-up-row-4')).toBeTruthy();
    expect(screen.queryByTestId('start-pick-up-row-5')).toBeNull();
    const more = screen.getByTestId('start-pick-up-more');
    expect(more.textContent).toBe('Show 2 more');

    await user.click(more);
    expect(screen.getByTestId('start-pick-up-row-6')).toBeTruthy();
    expect(screen.queryByTestId('start-pick-up-more')).toBeNull();
    // The clicked button is gone; focus lands on the first row it revealed.
    expect(document.activeElement).toBe(screen.getByTestId('start-pick-up-row-5'));
  });

  it('delivers Start SQL queries both before mount and while the SQL panel is already mounted', () => {
    const apply = vi.fn();
    requestSqlQuery('SELECT 1');
    const { unmount } = renderHook(() => useSqlQueryRequest(apply));
    expect(apply).toHaveBeenCalledWith('SELECT 1');

    act(() => requestSqlQuery('SELECT 2'));
    expect(apply).toHaveBeenCalledWith('SELECT 2');
    expect(apply).toHaveBeenCalledTimes(2);
    unmount();
  });

  it('shows a desktop download notice instead of opening a dead Go tab on Web', async () => {
    setPlatform('web');
    const user = userEvent.setup();
    render(<EditorEmptyState />);

    await user.click(screen.getByTestId('start-new-go'));
    expect(useEditorStore.getState().tabs).toHaveLength(0);
    expect(useUIStore.getState().statusNotice).toMatchObject({
      messageKey: 'desktopOnly.notice',
      values: { language: 'Go' },
      actions: [expect.objectContaining({ labelKey: 'desktopOnly.downloadAction' })],
    });
  });
});
