import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useProjectIndexStore } from '../../src/renderer/stores/projectIndexStore';

const mockOpenFile = vi.fn().mockResolvedValue(undefined);
const mockSetActiveTab = vi.fn();
let mockTabs: unknown[] = [];

vi.mock('../../src/renderer/stores/editorStore', () => ({
  // Selector-aware: QuickOpen reads a shallow slice, not the whole store.
  useEditorStore: (selector?: (state: unknown) => unknown) => {
    const state = {
      tabs: mockTabs,
      setActiveTab: mockSetActiveTab,
      openFile: mockOpenFile,
    };
    return selector ? selector(state) : state;
  },
}));

const PROJECT_FIXTURE = {
  id: 'test-proj',
  rootId: 'root-proj',
  rootPath: '/proj',
  name: 'proj',
  lastOpenedAt: 0,
};

// The legacy tree-walk fallback. Tree node paths are now relative-to-root.
const projectStoreState = {
  currentProject: PROJECT_FIXTURE,
  nodes: [
    {
      name: 'src',
      path: 'src',
      isDirectory: true,
      isExpanded: true,
      children: [
        {
          name: 'tree-only.ts',
          path: 'src/tree-only.ts',
          isDirectory: false,
          language: 'typescript',
        },
      ],
    },
  ],
};

vi.mock('../../src/renderer/stores/projectStore', () => ({
  useProjectStore: Object.assign(
    (selector?: (state: unknown) => unknown) =>
      selector ? selector(projectStoreState) : projectStoreState,
    { getState: () => projectStoreState }
  ),
}));

vi.mock('../../src/renderer/stores/recentFilesStore', () => ({
  useRecentFilesStore: (selector?: (state: unknown) => unknown) => {
    const state = { recentFiles: [] };
    return selector ? selector(state) : state;
  },
}));

vi.mock('lucide-react', () => ({
  Search: () => <span>search</span>,
}));

import { QuickOpen } from '../../src/renderer/components/QuickOpen/QuickOpen';
import { setQuickOpenScope, type QuickOpenScopeItem } from '../../src/renderer/utils/quickOpenScope';

describe('QuickOpen', () => {
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      value: vi.fn(),
      configurable: true,
      writable: true,
    });
    mockOpenFile.mockClear();
    mockSetActiveTab.mockClear();
    useProjectIndexStore.setState({
      rootId: null,
      status: 'idle',
      entries: [],
      lastIndexedAt: null,
      error: null,
    });
  });

  it('lists files from the project-wide index when it is ready', () => {
    useProjectIndexStore.setState({
      rootId: 'root-proj',
      status: 'ready',
      entries: [
        {
          name: 'main.ts',
          relativePath: 'src/main.ts',
          language: 'typescript',
        },
        {
          name: 'hidden-from-tree.py',
          relativePath: 'deep/hidden-from-tree.py',
          language: 'python',
        },
      ],
      lastIndexedAt: Date.now(),
      error: null,
    });

    render(<QuickOpen onClose={vi.fn()} />);

    expect(screen.getByText('src/main.ts')).toBeTruthy();
    expect(screen.getByText('deep/hidden-from-tree.py')).toBeTruthy();
    // The tree-walk fallback file must NOT appear when the index is ready.
    expect(screen.queryByText('src/tree-only.ts')).toBeNull();
  });

  it('opens with the query the palette typed in', () => {
    render(<QuickOpen onClose={vi.fn()} initialQuery="main.py" />);
    expect((screen.getByRole('combobox') as HTMLInputElement).value).toBe('main.py');
  });

  it('falls back to the project tree walk when the index is empty', () => {
    render(<QuickOpen onClose={vi.fn()} />);
    expect(screen.getByText('src/tree-only.ts')).toBeTruthy();
  });

  it('exposes the result count as a polite live region (accessibility pass)', () => {
    render(<QuickOpen onClose={vi.fn()} />);
    const count = screen.getByTestId('quick-open-result-count');
    expect(count.getAttribute('role')).toBe('status');
    expect(count.getAttribute('aria-live')).toBe('polite');
    expect(count.getAttribute('aria-atomic')).toBe('true');
  });

  it('uses the shared focus ring on bespoke result rows (accessibility pass)', () => {
    render(<QuickOpen onClose={vi.fn()} />);

    const row = screen.getByRole('option', { name: /tree-only\.ts/ });
    expect(row.className).toContain('focus-ring');
  });

  it('exposes combobox + listbox semantics with aria-activedescendant (accessibility pass)', () => {
    render(<QuickOpen onClose={vi.fn()} />);
    const input = screen.getByRole('combobox');
    const listbox = screen.getByRole('listbox');
    expect(input.getAttribute('aria-controls')).toBe(listbox.id);

    // The active option is referenced by aria-activedescendant and carries
    // aria-selected, so a screen reader announces it while focus stays in
    // the input.
    const activeId = input.getAttribute('aria-activedescendant');
    expect(activeId).toBeTruthy();
    const activeOption = document.getElementById(activeId as string);
    expect(activeOption?.getAttribute('role')).toBe('option');
    expect(activeOption?.getAttribute('aria-selected')).toBe('true');
  });

  it('groups files by source with eyebrow headers when the search is empty', () => {
    useProjectIndexStore.setState({
      rootId: 'root-proj',
      status: 'ready',
      entries: [
        {
          name: 'main.ts',
          relativePath: 'src/main.ts',
          language: 'typescript',
        },
      ],
      lastIndexedAt: Date.now(),
      error: null,
    });

    render(<QuickOpen onClose={vi.fn()} />);

    // The Project section header is the only scope expected here:
    // there are no open tabs and no recents in this fixture, so the
    // other two sections are intentionally hidden — empty buckets stay
    // collapsed instead of leaving a labelled void.
    expect(screen.getByText('Project files')).toBeTruthy();
    expect(screen.queryByText('Open tabs')).toBeNull();
    expect(screen.queryByText('Recent files')).toBeNull();
  });

  it('flattens results without scope headers when the user types a query', async () => {
    useProjectIndexStore.setState({
      rootId: 'root-proj',
      status: 'ready',
      entries: [
        {
          name: 'main.ts',
          relativePath: 'src/main.ts',
          language: 'typescript',
        },
      ],
      lastIndexedAt: Date.now(),
      error: null,
    });

    const user = userEvent.setup();
    render(<QuickOpen onClose={vi.fn()} />);

    await user.type(screen.getByPlaceholderText('Go to file...'), 'main');

    // Search results stay flat — eyebrow headers only show on the
    // empty-query overview, since splitting a ranked search across
    // sections would push exact matches below near-misses from another
    // scope.
    expect(screen.queryByText('Project files')).toBeNull();
    expect(screen.queryByText('Open tabs')).toBeNull();
    expect(screen.getByText('src/main.ts')).toBeTruthy();
  });

  it('renders a hint alongside the empty no-match state', async () => {
    useProjectIndexStore.setState({
      rootId: 'root-proj',
      status: 'ready',
      entries: [
        {
          name: 'main.ts',
          relativePath: 'src/main.ts',
          language: 'typescript',
        },
      ],
      lastIndexedAt: Date.now(),
      error: null,
    });

    const user = userEvent.setup();
    render(<QuickOpen onClose={vi.fn()} />);

    await user.type(screen.getByPlaceholderText('Go to file...'), 'zzzzzzzz-no-match');

    expect(screen.getByText('No files match "zzzzzzzz-no-match"')).toBeTruthy();
    expect(
      screen.getByText('Clear the search or use the Command Palette to run an action.')
    ).toBeTruthy();
  });

  it('scrolls the highlighted file row instead of a grouped section header', async () => {
    const scrolledIndexes: string[] = [];
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      value: vi.fn(function scrollIntoView(this: HTMLElement) {
        scrolledIndexes.push(this.dataset.resultIndex ?? 'missing');
      }),
      configurable: true,
      writable: true,
    });
    useProjectIndexStore.setState({
      rootId: 'root-proj',
      status: 'ready',
      entries: [
        {
          name: 'main.ts',
          relativePath: 'src/main.ts',
          language: 'typescript',
        },
        {
          name: 'helper.ts',
          relativePath: 'src/helper.ts',
          language: 'typescript',
        },
      ],
      lastIndexedAt: Date.now(),
      error: null,
    });

    render(<QuickOpen onClose={vi.fn()} />);

    fireEvent.keyDown(screen.getByPlaceholderText('Go to file...'), { key: 'ArrowDown' });

    await waitFor(() => {
      expect(scrolledIndexes[scrolledIndexes.length - 1]).toBe('1');
    });
  });

  describe('windowed results', () => {
    const clientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');

    beforeEach(() => {
      // jsdom has no layout; give the modal body a viewport so windowing engages.
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
        configurable: true,
        get(this: HTMLElement) {
          return this.hasAttribute('data-modal-scroll-region') ? 420 : 0;
        },
      });
      useProjectIndexStore.setState({
        rootId: 'root-proj',
        status: 'ready',
        entries: Array.from({ length: 1500 }, (_, i) => ({
          name: `file-${String(i).padStart(4, '0')}.ts`,
          relativePath: `src/file-${String(i).padStart(4, '0')}.ts`,
          language: 'typescript' as const,
        })),
        lastIndexedAt: Date.now(),
        error: null,
      });
    });

    afterEach(() => {
      if (clientHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', clientHeight);
    });

    it('mounts a window of a large index and keeps the active option mounted while arrowing', async () => {
      // Every mounted row is measured once on commit, so this counts mounts.
      const measured = new Set<Element>();
      const rect = vi
        .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
        .mockImplementation(function (this: HTMLElement) {
          if (this.getAttribute('role') === 'option') measured.add(this);
          return new DOMRect();
        });
      render(<QuickOpen onClose={vi.fn()} />);
      rect.mockRestore();
      // Even the first commit, before the body is measured, stays windowed.
      expect(measured.size).toBeLessThan(60);

      const input = screen.getByRole('combobox');

      expect(screen.getByTestId('quick-open-result-count').textContent).toContain('1500');
      expect(screen.getAllByRole('option').length).toBeLessThan(60);
      expect(screen.getAllByRole('option')[0]?.getAttribute('aria-setsize')).toBe('1500');

      for (let step = 0; step < 40; step += 1) {
        fireEvent.keyDown(input, { key: 'ArrowDown' });
      }

      await waitFor(() => {
        const active = document.getElementById(input.getAttribute('aria-activedescendant') ?? '');
        expect(active?.dataset.resultIndex).toBe('40');
        expect(active?.getAttribute('aria-posinset')).toBe('41');
      });
      expect(screen.getAllByRole('option').length).toBeLessThan(60);
    });

    it('never points aria-activedescendant at a row a manual scroll unmounted', async () => {
      const { container } = render(<QuickOpen onClose={vi.fn()} />);
      const input = screen.getByRole('combobox');
      const region = container.querySelector<HTMLElement>('[data-modal-scroll-region]')!;

      region.scrollTop = 20_000;
      fireEvent.scroll(region);

      await waitFor(() => {
        expect(screen.queryByText('file-0000.ts')).toBeNull();
        expect(input.hasAttribute('aria-activedescendant')).toBe(false);
      });
      // The manual scroll is not pulled back to the selection.
      expect(region.scrollTop).toBe(20_000);
    });

    it('keeps the selection on the first row when results arrive after arrowing an empty list', async () => {
      render(<QuickOpen onClose={vi.fn()} />);
      const input = screen.getByRole('combobox');

      fireEvent.change(input, { target: { value: 'late' } });
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      act(() => {
        useProjectIndexStore.setState({
          entries: [{ name: 'late.ts', relativePath: 'src/late.ts', language: 'typescript' }],
        });
      });

      await waitFor(() => {
        const active = document.getElementById(input.getAttribute('aria-activedescendant') ?? '');
        expect(active?.dataset.resultIndex).toBe('0');
      });
    });
  });

  it('opens unknown-extension files in plaintext mode instead of silently ignoring them', async () => {
    useProjectIndexStore.setState({
      rootId: 'root-proj',
      status: 'ready',
      entries: [
        {
          name: 'NOTES',
          relativePath: 'NOTES',
          language: undefined,
        },
      ],
      lastIndexedAt: Date.now(),
      error: null,
    });

    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<QuickOpen onClose={onClose} />);

    await user.click(screen.getByText('NOTES'));

    expect(mockOpenFile).toHaveBeenCalledWith(
      'root-proj',
      'NOTES',
      'NOTES',
      'plaintext',
      '/proj/NOTES'
    );
    expect(onClose).toHaveBeenCalled();
  });

  describe('open tab second line', () => {
    beforeAll(async () => {
      const { initI18n } = await import('../../src/renderer/i18n');
      await initI18n('en');
    });
    afterEach(() => {
      mockTabs = [];
    });

    it('shows when an unsaved tab was edited instead of its tab id', async () => {
      mockTabs = [
        {
          id: '05796ea9-17e7-4956-864f-a21f93e0d93c',
          name: 'Hello World.js',
          language: 'javascript',
          lastEditedAt: Date.now() - 2 * 60_000,
        },
      ];
      render(<QuickOpen onClose={vi.fn()} />);
      expect(screen.getByText('Unsaved · edited 2 min ago')).toBeTruthy();
      expect(screen.queryByText(/05796ea9/)).toBeNull();

      fireEvent.change(screen.getByRole('combobox'), { target: { value: '05796ea9' } });
      expect(screen.queryByText('Hello World.js')).toBeNull();
      fireEvent.change(screen.getByRole('combobox'), { target: { value: 'hello' } });
      fireEvent.click(screen.getByText('Hello World.js'));
      await waitFor(() =>
        expect(mockSetActiveTab).toHaveBeenCalledWith('05796ea9-17e7-4956-864f-a21f93e0d93c')
      );
    });

    it('shows the project-relative path for a tab on disk', () => {
      mockTabs = [
        {
          id: 'tab-2',
          name: 'latency.ts',
          language: 'typescript',
          filePath: '/proj/src/metrics/latency.ts',
          rootId: 'root-proj',
          relativePath: 'src/metrics/latency.ts',
        },
      ];
      render(<QuickOpen onClose={vi.fn()} />);
      expect(screen.getByText('src/metrics/latency.ts')).toBeTruthy();
    });

    it('keeps the full path for a file opened outside the project', () => {
      mockTabs = [
        {
          id: 'tab-3',
          name: 'todo.md',
          language: 'markdown',
          filePath: '/tmp/notes/todo.md',
          rootId: 'root-single-file',
          relativePath: 'todo.md',
        },
      ];
      render(<QuickOpen onClose={vi.fn()} />);
      expect(screen.getByText('/tmp/notes/todo.md')).toBeTruthy();
    });
  });

  describe('with a workspace scope', () => {
    let release: () => void = () => undefined;
    afterEach(() => release());
    const scoped = (overrides: Partial<QuickOpenScopeItem> = {}): QuickOpenScopeItem => ({
      id: 'orders',
      badge: 'TABLE',
      name: 'public.order_items',
      detail: 'orders-dev',
      open: vi.fn(),
      structure: vi.fn(),
      insert: vi.fn(),
      ...overrides,
    });

    it('lists the workspace rows ahead of files and matches every term', () => {
      const items = [scoped(), scoped({ id: 'q', badge: 'QUERY', name: 'Order items per city', detail: 'saved · Reports' }), scoped({ id: 'c', name: 'public.customers' })];
      release = setQuickOpenScope({
        title: 'Database objects',
        legend: [['↵', 'open data']],
        note: 'across all connected sources',
        countLabel: (count) => `${count} results`,
        items: () => items,
      });
      render(<QuickOpen onClose={vi.fn()} />);
      expect(screen.getByText('Database objects')).toBeTruthy();
      const rows = screen.getAllByRole('option');
      expect(rows[0]?.getAttribute('data-testid')).toBe('quick-open-object');
      expect(rows.at(-1)?.textContent).toContain('tree-only.ts');
      expect(screen.getByTestId('quick-open-scope-legend').textContent).toBe('↵open dataacross all connected sources');
      expect(screen.getByTestId('quick-open-result-count').textContent).toBe('4 results');
      fireEvent.change(screen.getByRole('combobox'), { target: { value: 'ord ite' } });
      expect(screen.getAllByTestId('quick-open-object').map((row) => row.textContent)).toEqual([
        'TABLEpublic.order_itemsorders-dev',
        'QUERYOrder items per citysaved · Reports',
      ]);
    });

    it('opens on Enter, shows the structure on Cmd+Enter and inserts the name on Alt+Enter, closing first', () => {
      const item = scoped();
      release = setQuickOpenScope({ title: 'Database objects', legend: [], countLabel: String, items: () => [item] });
      const onClose = vi.fn();
      const { unmount } = render(<QuickOpen onClose={onClose} />);
      const input = screen.getByRole('combobox');
      fireEvent.keyDown(input, { key: 'Enter', metaKey: true });
      expect(item.structure).toHaveBeenCalledOnce();
      fireEvent.keyDown(input, { key: 'Enter', altKey: true });
      expect(item.insert).toHaveBeenCalledOnce();
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(item.open).toHaveBeenCalledOnce();
      expect(onClose).toHaveBeenCalledTimes(3);
      unmount();
      // A released scope leaves Quick Open to files.
      release();
      render(<QuickOpen onClose={vi.fn()} />);
      expect(screen.queryByTestId('quick-open-object')).toBeNull();
    });
  });
});
