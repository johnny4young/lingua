import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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

  it('keeps the highlighted file row mounted and scrolls the modal region instead of targeting a section header', async () => {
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

    const input = screen.getByPlaceholderText('Go to file...');
    fireEvent.keyDown(input, { key: 'ArrowDown' });

    await waitFor(() => {
      const activeId = input.getAttribute('aria-activedescendant');
      expect(activeId).toBeTruthy();
      const activeOption = document.getElementById(activeId as string);
      expect(activeOption?.dataset.resultIndex).toBe('1');
      expect(activeOption?.getAttribute('aria-selected')).toBe('true');
    });
  });

  it('virtualizes large repositories (1,500 mixed 1-line and 2-line files) while keeping keyboard navigation and a11y synced', async () => {
    const entries = Array.from({ length: 1500 }, (_, i) => {
      const isCompact = i % 3 === 0;
      const name = `file-${String(i).padStart(4, '0')}.ts`;
      return {
        name,
        relativePath: isCompact ? name : `src/group-${i % 10}/${name}`,
        language: 'typescript' as const,
      };
    });
    useProjectIndexStore.setState({
      rootId: 'root-proj',
      status: 'ready',
      entries,
      lastIndexedAt: Date.now(),
      error: null,
    });

    const { container } = render(<QuickOpen onClose={vi.fn()} />);

    expect(screen.getByTestId('quick-open-result-count').textContent).toContain('1500');
    const initialOptions = screen.getAllByRole('option');
    expect(initialOptions.length).toBeLessThan(40);
    expect(initialOptions[0]?.getAttribute('aria-setsize')).toBe('1500');
    expect(initialOptions[0]?.getAttribute('aria-posinset')).toBe('1');

    const input = screen.getByRole('combobox');
    const scrollRegion = container.querySelector<HTMLElement>('[data-modal-scroll-region]')!;
    expect(scrollRegion).toBeTruthy();

    for (let step = 0; step < 30; step += 1) {
      fireEvent.keyDown(input, { key: 'ArrowDown' });
    }

    await waitFor(() => {
      expect(scrollRegion.scrollTop).toBeGreaterThan(0);
      const activeId = input.getAttribute('aria-activedescendant')!;
      const activeOption = document.getElementById(activeId);
      expect(activeOption).toBeTruthy();
      expect(activeOption?.dataset.resultIndex).toBe('30');
      expect(activeOption?.getAttribute('aria-selected')).toBe('true');
      expect(activeOption?.getAttribute('aria-posinset')).toBe('31');
      expect(activeOption?.getAttribute('aria-setsize')).toBe('1500');
    });

    expect(screen.getAllByRole('option').length).toBeLessThan(40);

    const afterDownScrollTop = scrollRegion.scrollTop;
    for (let step = 0; step < 30; step += 1) {
      fireEvent.keyDown(input, { key: 'ArrowUp' });
    }
    await waitFor(() => {
      expect(scrollRegion.scrollTop).toBeLessThan(afterDownScrollTop);
      const activeOption = document.getElementById(input.getAttribute('aria-activedescendant')!);
      expect(activeOption?.dataset.resultIndex).toBe('0');
    });

    // Filtering narrows the list and resets selection to index 0.
    fireEvent.change(input, { target: { value: 'file-1499' } });
    await waitFor(() => {
      expect(screen.getByTestId('quick-open-result-count').textContent).toContain('1');
      const activeOption = document.getElementById(input.getAttribute('aria-activedescendant')!);
      expect(activeOption?.dataset.resultIndex).toBe('0');
      expect(activeOption?.getAttribute('aria-setsize')).toBe('1');
      expect(activeOption?.getAttribute('aria-posinset')).toBe('1');
      expect(activeOption?.textContent).toContain('file-1499.ts');
    });
  });

  it('keeps aria-activedescendant mounted during manual wheel scroll, resets scroll on empty filter, and honors non-zero listTopOffset', async () => {
    const entries = Array.from({ length: 500 }, (_, i) => ({
      name: `item-${String(i).padStart(3, '0')}.ts`,
      relativePath: `src/item-${String(i).padStart(3, '0')}.ts`,
      language: 'typescript' as const,
    }));
    useProjectIndexStore.setState({
      rootId: 'root-proj',
      status: 'ready',
      entries,
      lastIndexedAt: Date.now(),
      error: null,
    });

    const { container } = render(<QuickOpen onClose={vi.fn()} />);
    const input = screen.getByRole('combobox');
    const scrollRegion = container.querySelector<HTMLElement>('[data-modal-scroll-region]')!;
    const listbox = screen.getByRole('listbox');

    // Simulate a real browser layout with 10px top padding (ModalShell py-[10px]) and 300px viewport.
    Object.defineProperty(scrollRegion, 'clientHeight', { value: 300, configurable: true });
    vi.spyOn(scrollRegion, 'getBoundingClientRect').mockReturnValue({
      top: 100,
      bottom: 400,
      left: 0,
      right: 500,
      width: 500,
      height: 300,
      x: 0,
      y: 100,
      toJSON: () => ({}),
    });
    vi.spyOn(listbox, 'getBoundingClientRect').mockImplementation(() => ({
      top: 110 - scrollRegion.scrollTop,
      bottom: 110 - scrollRegion.scrollTop + 29034,
      left: 0,
      right: 500,
      width: 500,
      height: 29034,
      x: 0,
      y: 110 - scrollRegion.scrollTop,
      toJSON: () => ({}),
    }));

    // Manually scroll far down while row 0 remains selected: far rows mount AND row 0 stays mounted.
    scrollRegion.scrollTop = 5000;
    fireEvent.scroll(scrollRegion);

    await waitFor(() => {
      const mountedIndexes = screen
        .getAllByRole('option')
        .map((el) => Number(el.dataset.resultIndex));
      expect(mountedIndexes.some((idx) => idx >= 70)).toBe(true);
      const activeOption = document.getElementById(input.getAttribute('aria-activedescendant')!);
      expect(activeOption?.dataset.resultIndex).toBe('0');
    });

    // Filtering to zero matches resets scrollTop back to 0 and ArrowDown does not produce -1.
    fireEvent.change(input, { target: { value: 'no-match-zzzz' } });
    await waitFor(() => expect(scrollRegion.scrollTop).toBe(0));
    fireEvent.keyDown(input, { key: 'ArrowDown' });

    // Restoring matches selects index 0 cleanly.
    fireEvent.change(input, { target: { value: 'item-000' } });
    await waitFor(() => {
      const activeOption = document.getElementById(input.getAttribute('aria-activedescendant')!);
      expect(activeOption?.dataset.resultIndex).toBe('0');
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
