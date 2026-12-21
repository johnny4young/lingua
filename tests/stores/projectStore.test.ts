import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type FileTreeNode,
  useProjectStore,
} from '@/stores/projectStore';
import {
  entriesToNodes,
  buildNodeIndex,
  collapseAll,
  collectExpandedPaths,
  countFiles,
  depthOf,
  isLoadedDirectory,
  MAX_TREE_EXPANSION_DEPTH,
  setNodeChildren,
  toggleExpanded,
  removeNode,
  renameNode,
  updateChildrenAtPath,
  addNodeToParent,
} from '@/stores/projectTree';
import { useUIStore } from '@/stores/uiStore';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeDir(name: string, path: string, children?: FileTreeNode[]): FileTreeNode {
  return { name, path, isDirectory: true, isExpanded: false, children };
}

function makeFile(name: string, path: string): FileTreeNode {
  return { name, path, isDirectory: false };
}

const initialState = useProjectStore.getState();

beforeEach(() => {
  Object.defineProperty(globalThis, 'window', {
    value: {
      ...globalThis.window,
      lingua: {
        ...(globalThis.window?.lingua ?? {}),
        fs: {
          ...(globalThis.window?.lingua?.fs ?? {}),
          readdir: vi.fn(),
          selectDirectory: vi.fn(),
          reopenRoot: vi.fn(),
          revokeRoot: vi.fn().mockResolvedValue(true),
          watchStart: vi.fn().mockResolvedValue('watch-new'),
          watchStop: vi.fn().mockResolvedValue(true),
        },
      },
    },
    writable: true,
    configurable: true,
  });
});

afterEach(() => {
  useProjectStore.setState(initialState, true);
  useUIStore.setState({ statusNotice: null });
  vi.clearAllMocks();
  localStorage.clear();
});

// ---------------------------------------------------------------------------
// setNodeChildren
// ---------------------------------------------------------------------------

describe('setNodeChildren', () => {
  it('sets children on a top-level directory node by path', () => {
    const nodes = [makeDir('src', '/proj/src')];
    const children = [makeFile('main.ts', '/proj/src/main.ts')];
    const result = setNodeChildren(nodes, '/proj/src', children, true);
    expect(result[0].children).toEqual(children);
  });

  it('sets children recursively on a nested directory node', () => {
    const inner = makeDir('utils', '/proj/src/utils');
    const outer = makeDir('src', '/proj/src', [inner]);
    const nodes = [outer];
    const children = [makeFile('helpers.ts', '/proj/src/utils/helpers.ts')];
    const result = setNodeChildren(nodes, '/proj/src/utils', children, true);
    expect(result[0].children![0].children).toEqual(children);
  });

  it('marks node as expanded=true when expanded arg is true', () => {
    const nodes = [makeDir('src', '/proj/src')];
    const result = setNodeChildren(nodes, '/proj/src', [], true);
    expect(result[0].isExpanded).toBe(true);
  });

  it('marks node as expanded=false when expanded arg is false', () => {
    const nodes = [{ ...makeDir('src', '/proj/src'), isExpanded: true }];
    const result = setNodeChildren(nodes, '/proj/src', [], false);
    expect(result[0].isExpanded).toBe(false);
  });

  it('does not affect non-matching nodes', () => {
    const nodes = [makeDir('src', '/proj/src'), makeDir('lib', '/proj/lib')];
    const result = setNodeChildren(nodes, '/proj/src', [], true);
    expect(result[1].isExpanded).toBe(false);
    expect(result[1].children).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// toggleExpanded
// ---------------------------------------------------------------------------

describe('toggleExpanded', () => {
  it('sets isExpanded=true on a matching directory', () => {
    const nodes = [makeDir('src', '/proj/src')];
    const result = toggleExpanded(nodes, '/proj/src', true);
    expect(result[0].isExpanded).toBe(true);
  });

  it('sets isExpanded=false on a matching directory', () => {
    const nodes = [{ ...makeDir('src', '/proj/src'), isExpanded: true }];
    const result = toggleExpanded(nodes, '/proj/src', false);
    expect(result[0].isExpanded).toBe(false);
  });

  it('recurses into nested trees to find the target', () => {
    const inner = makeDir('utils', '/proj/src/utils');
    const outer = makeDir('src', '/proj/src', [inner]);
    const nodes = [outer];
    const result = toggleExpanded(nodes, '/proj/src/utils', true);
    expect(result[0].children![0].isExpanded).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// removeNode
// ---------------------------------------------------------------------------

describe('removeNode', () => {
  it('removes a top-level node by path', () => {
    const nodes = [makeFile('a.ts', '/proj/a.ts'), makeFile('b.ts', '/proj/b.ts')];
    const result = removeNode(nodes, '/proj/a.ts');
    expect(result).toHaveLength(1);
    expect(result[0].path).toBe('/proj/b.ts');
  });

  it('removes a nested node by path', () => {
    const file = makeFile('index.ts', '/proj/src/index.ts');
    const dir = makeDir('src', '/proj/src', [file]);
    const nodes = [dir];
    const result = removeNode(nodes, '/proj/src/index.ts');
    expect(result[0].children).toHaveLength(0);
  });

  it('returns the same tree if path not found', () => {
    const nodes = [makeFile('a.ts', '/proj/a.ts')];
    const result = removeNode(nodes, '/proj/nonexistent.ts');
    expect(result).toHaveLength(1);
    expect(result[0].path).toBe('/proj/a.ts');
  });
});

// ---------------------------------------------------------------------------
// renameNode
// ---------------------------------------------------------------------------

describe('renameNode', () => {
  it('updates path and name of a matching node', () => {
    const nodes = [makeFile('old.ts', '/proj/old.ts')];
    const result = renameNode(nodes, '/proj/old.ts', '/proj/new.ts', 'new.ts');
    expect(result[0].path).toBe('/proj/new.ts');
    expect(result[0].name).toBe('new.ts');
  });

  it('recurses into nested trees', () => {
    const file = makeFile('old.ts', '/proj/src/old.ts');
    const dir = makeDir('src', '/proj/src', [file]);
    const nodes = [dir];
    const result = renameNode(nodes, '/proj/src/old.ts', '/proj/src/new.ts', 'new.ts');
    expect(result[0].children![0].path).toBe('/proj/src/new.ts');
    expect(result[0].children![0].name).toBe('new.ts');
    expect(result[0].children![0].language).toBe('typescript');
  });

  it('recomputes language metadata when a file extension changes', () => {
    const nodes = [
      {
        name: 'draft.rs',
        path: '/proj/draft.rs',
        isDirectory: false,
        language: 'rust' as const,
      },
    ];

    const result = renameNode(nodes, '/proj/draft.rs', '/proj/draft.txt', 'draft.txt');
    expect(result[0].language).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// addNodeToParent
// ---------------------------------------------------------------------------

describe('addNodeToParent', () => {
  it('adds a child to an expanded directory with children array', () => {
    const parent = { ...makeDir('src', '/proj/src', []), isExpanded: true };
    const nodes = [parent];
    const newFile = makeFile('index.ts', '/proj/src/index.ts');
    const result = addNodeToParent(nodes, '/proj/src', newFile);
    expect(result[0].children).toHaveLength(1);
    expect(result[0].children![0].path).toBe('/proj/src/index.ts');
  });

  it('adds root-level entries when the parent path is the project root', () => {
    const nodes = [makeFile('README.md', 'README.md')];
    const newDir = makeDir('src', 'src', []);

    const result = addNodeToParent(nodes, '', newDir);

    expect(result.map((node) => node.path)).toEqual(['src', 'README.md']);
  });

  it('sorts directories before files', () => {
    const existingFile = makeFile('a.ts', '/proj/src/a.ts');
    const parent = { ...makeDir('src', '/proj/src', [existingFile]), isExpanded: true };
    const nodes = [parent];
    const newDir = makeDir('utils', '/proj/src/utils', []);
    const result = addNodeToParent(nodes, '/proj/src', newDir);
    // Directory should come before file
    expect(result[0].children![0].isDirectory).toBe(true);
    expect(result[0].children![1].isDirectory).toBe(false);
  });

  it('does not add to a collapsed directory (isExpanded=false)', () => {
    // makeDir sets isExpanded: false by default
    const parent = makeDir('src', '/proj/src', []);
    const nodes = [parent];
    const newFile = makeFile('index.ts', '/proj/src/index.ts');
    const result = addNodeToParent(nodes, '/proj/src', newFile);
    expect(result[0].children).toHaveLength(0);
  });

  it('does not add to a non-matching parent', () => {
    const parent = { ...makeDir('src', '/proj/src', []), isExpanded: true };
    const nodes = [parent];
    const newFile = makeFile('index.ts', '/proj/lib/index.ts');
    const result = addNodeToParent(nodes, '/proj/lib', newFile);
    // /proj/lib doesn't exist in the tree, so nothing changes
    expect(result[0].children).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// collectExpandedPaths
// ---------------------------------------------------------------------------

describe('collectExpandedPaths', () => {
  it('returns expanded directory paths recursively', () => {
    const nested = { ...makeDir('utils', '/proj/src/utils', []), isExpanded: true };
    const nodes = [
      { ...makeDir('src', '/proj/src', [nested]), isExpanded: true },
      makeDir('docs', '/proj/docs'),
    ];

    expect(collectExpandedPaths(nodes)).toEqual(['/proj/src', '/proj/src/utils']);
  });
});

// ---------------------------------------------------------------------------
// depthOf — depth guard
// ---------------------------------------------------------------------------

describe('depthOf', () => {
  it('returns 0 for the project root (empty string)', () => {
    expect(depthOf('')).toBe(0);
  });

  it('counts segments in a flat path', () => {
    expect(depthOf('src')).toBe(1);
  });

  it('counts segments in a nested path', () => {
    expect(depthOf('src/lib/utils')).toBe(3);
  });

  it('ignores leading and trailing slashes', () => {
    expect(depthOf('/src/lib/')).toBe(2);
  });

  it('counts up to MAX_TREE_EXPANSION_DEPTH for an 8-segment path', () => {
    expect(depthOf('a/b/c/d/e/f/g/h')).toBe(MAX_TREE_EXPANSION_DEPTH);
  });
});

// ---------------------------------------------------------------------------
// countFiles + collapseAll
// ---------------------------------------------------------------------------

describe('countFiles', () => {
  it('returns 0 for an empty tree', () => {
    expect(countFiles([])).toBe(0);
  });

  it('counts files at the root', () => {
    expect(
      countFiles([
        makeFile('a.ts', 'a.ts'),
        makeFile('b.ts', 'b.ts'),
      ])
    ).toBe(2);
  });

  it('does not count directories themselves', () => {
    expect(
      countFiles([makeDir('src', 'src'), makeFile('a.ts', 'a.ts')])
    ).toBe(1);
  });

  it('recurses into loaded child directories', () => {
    const tree = [
      makeDir('src', 'src', [
        makeFile('main.ts', 'src/main.ts'),
        makeDir('lib', 'src/lib', [makeFile('util.ts', 'src/lib/util.ts')]),
      ]),
      makeFile('README.md', 'README.md'),
    ];
    expect(countFiles(tree)).toBe(3);
  });

  it('skips unloaded subtrees (lazy-load contract)', () => {
    // `children: undefined` means "not yet expanded" — count must
    // not assume a value there.
    const tree = [makeDir('src', 'src')];
    expect(countFiles(tree)).toBe(0);
  });
});

describe('collapseAll', () => {
  it('collapses every expanded directory in one walk', () => {
    const tree = [
      {
        ...makeDir('src', 'src', [
          {
            ...makeDir('lib', 'src/lib', []),
            isExpanded: true,
          },
        ]),
        isExpanded: true,
      },
    ];
    const out = collapseAll(tree);
    expect(out[0]!.isExpanded).toBe(false);
    expect(out[0]!.children?.[0]?.isExpanded).toBe(false);
  });

  it('preserves cached children so re-expanding does not re-fetch', () => {
    const cached = [makeFile('main.ts', 'src/main.ts')];
    const tree = [{ ...makeDir('src', 'src', cached), isExpanded: true }];
    const out = collapseAll(tree);
    expect(out[0]!.children).toHaveLength(1);
    expect(out[0]!.children?.[0]?.name).toBe('main.ts');
  });

  it('leaves leaf files untouched', () => {
    const tree = [makeFile('a.ts', 'a.ts')];
    const out = collapseAll(tree);
    expect(out[0]).toEqual(tree[0]);
  });
});

// ---------------------------------------------------------------------------
// expandDirectory depth cap
// ---------------------------------------------------------------------------

describe('projectStore expandDirectory depth cap', () => {
  beforeEach(() => {
    useUIStore.setState({ statusNotice: null });
  });

  it('refuses to expand a directory whose own depth is at the cap', async () => {
    const mockReaddir = vi.mocked(window.lingua.fs.readdir);
    useProjectStore.setState({
      currentProject: {
        id: '/proj',
        name: 'proj',
        rootId: 'root-proj',
        rootPath: '/proj',
        openedAt: Date.now(),
      },
      nodes: [],
      watchId: null,
      recentProjects: [],
    });

    const deepPath = 'a/b/c/d/e/f/g/h'; // depth 8 == MAX_TREE_EXPANSION_DEPTH
    await useProjectStore.getState().expandDirectory(deepPath);

    expect(mockReaddir).not.toHaveBeenCalled();
    const notice = useUIStore.getState().statusNotice;
    expect(notice?.messageKey).toBe('fileTree.depthLimitReached');
    expect(notice?.tone).toBe('warning');
  });

  it('still expands directories below the cap', async () => {
    const mockReaddir = vi
      .mocked(window.lingua.fs.readdir)
      .mockResolvedValue([
        { name: 'inner.ts', isDirectory: false, relativePath: 'a/b/c/inner.ts' },
      ]);
    useProjectStore.setState({
      currentProject: {
        id: '/proj',
        name: 'proj',
        rootId: 'root-proj',
        rootPath: '/proj',
        openedAt: Date.now(),
      },
      nodes: [
        {
          name: 'a',
          path: 'a',
          isDirectory: true,
          isExpanded: true,
          children: [
            {
              name: 'b',
              path: 'a/b',
              isDirectory: true,
              isExpanded: true,
              children: [
                {
                  name: 'c',
                  path: 'a/b/c',
                  isDirectory: true,
                  isExpanded: false,
                  children: undefined,
                },
              ],
            },
          ],
        },
      ],
      watchId: null,
      recentProjects: [],
    });

    await useProjectStore.getState().expandDirectory('a/b/c'); // depth 3

    expect(mockReaddir).toHaveBeenCalledWith('root-proj', 'a/b/c');
    expect(useUIStore.getState().statusNotice).toBeNull();
  });
});

describe('entriesToNodes', () => {
  it('leaves unknown file extensions without a language instead of forcing javascript', () => {
    const result = entriesToNodes([
      { name: 'notes.txt', isDirectory: false, relativePath: 'notes.txt' },
    ]);

    expect(result).toEqual([
      {
        name: 'notes.txt',
        path: 'notes.txt',
        isDirectory: false,
        language: undefined,
        children: undefined,
        isExpanded: false,
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// project lifecycle
// ---------------------------------------------------------------------------

describe('projectStore createProject', () => {
  it('uses the picker-minted capability directly instead of reopening by path', async () => {
    vi.mocked(window.lingua.fs.selectDirectory).mockResolvedValue({
      canceled: false,
      rootId: 'root-picked',
      rootPath: '/picked',
    });
    vi.mocked(window.lingua.fs.readdir).mockResolvedValue([
      { name: 'README.md', isDirectory: false, relativePath: 'README.md' },
    ]);

    await useProjectStore.getState().createProject();

    const state = useProjectStore.getState();
    expect(window.lingua.fs.reopenRoot).not.toHaveBeenCalled();
    expect(state.currentProject?.rootId).toBe('root-picked');
    expect(state.currentProject?.rootPath).toBe('/picked');
    expect(state.nodes).toEqual([
      expect.objectContaining({
        name: 'README.md',
        path: 'README.md',
        isDirectory: false,
      }),
    ]);
  });

  it('derives a friendly project name from Windows-style root paths', async () => {
    vi.mocked(window.lingua.fs.selectDirectory).mockResolvedValue({
      canceled: false,
      rootId: 'root-picked',
      rootPath: 'C:\\Users\\dev\\picked',
    });
    vi.mocked(window.lingua.fs.readdir).mockResolvedValue([]);

    await useProjectStore.getState().createProject();

    expect(useProjectStore.getState().currentProject?.name).toBe('picked');
  });

  it('surfaces a blocked picker family instead of silently canceling', async () => {
    vi.mocked(window.lingua.fs.selectDirectory).mockResolvedValue({
      canceled: true,
      blockedFamily: 'app-data',
    });

    await useProjectStore.getState().createProject();

    expect(useProjectStore.getState().currentProject).toBeNull();
    expect(useUIStore.getState().statusNotice).toMatchObject({
      tone: 'error',
      messageKey: 'fs.error.blockedPath.appData',
    });
  });
});

// ---------------------------------------------------------------------------
// refreshTree
// ---------------------------------------------------------------------------

describe('projectStore refreshTree', () => {
  it('preserves expanded directories while refreshing children from disk', async () => {
    const mockReaddir = vi.mocked(window.lingua.fs.readdir);

    mockReaddir.mockImplementation(async (rootId: string, relativePath: string) => {
      if (rootId !== 'root-proj') return [];
      if (relativePath === '') {
        return [
          { name: 'src', isDirectory: true, relativePath: 'src' },
          { name: 'README.md', isDirectory: false, relativePath: 'README.md' },
        ];
      }
      if (relativePath === 'src') {
        return [
          { name: 'main.ts', isDirectory: false, relativePath: 'src/main.ts' },
        ];
      }
      return [];
    });

    useProjectStore.setState({
      currentProject: {
        id: '/proj',
        name: 'proj',
        rootId: 'root-proj',
        rootPath: '/proj',
        openedAt: Date.now(),
      },
      nodes: [
        {
          name: 'src',
          path: 'src',
          isDirectory: true,
          isExpanded: true,
          children: [],
        },
      ],
      watchId: 'watch-project',
      recentProjects: [],
    });

    await useProjectStore.getState().refreshTree();

    const [srcNode, readmeNode] = useProjectStore.getState().nodes;
    expect(mockReaddir).toHaveBeenCalledWith('root-proj', '');
    expect(mockReaddir).toHaveBeenCalledWith('root-proj', 'src');
    expect(srcNode?.path).toBe('src');
    expect(srcNode?.isExpanded).toBe(true);
    expect(srcNode?.children).toEqual([
      {
        name: 'main.ts',
        path: 'src/main.ts',
        isDirectory: false,
        language: 'typescript',
        children: undefined,
        isExpanded: false,
      },
    ]);
    expect(readmeNode?.path).toBe('README.md');
  });
});

// ---------------------------------------------------------------------------
// applyWatchChanges — delta refresh
// ---------------------------------------------------------------------------

describe('projectStore applyWatchChanges', () => {
  function expandedDir(
    name: string,
    path: string,
    children: FileTreeNode[]
  ): FileTreeNode {
    return { ...makeDir(name, path, children), isExpanded: true };
  }

  function seedTree(nodes: FileTreeNode[]): void {
    useProjectStore.setState({
      currentProject: {
        id: '/proj',
        name: 'proj',
        rootId: 'root-proj',
        rootPath: '/proj',
        openedAt: 0,
      },
      nodes,
      nodeIndex: buildNodeIndex(nodes),
      watchId: 'watch-1',
      recentProjects: [],
    });
  }

  function baseTree(): FileTreeNode[] {
    return [
      expandedDir('src', 'src', [
        makeFile('a.ts', 'src/a.ts'),
        makeFile('b.ts', 'src/b.ts'),
      ]),
      expandedDir('lib', 'lib', [makeFile('c.ts', 'lib/c.ts')]),
      makeFile('README.md', 'README.md'),
    ];
  }

  it('skips pure file change events: no readdir, tree identity unchanged', async () => {
    const mockReaddir = vi.mocked(window.lingua.fs.readdir);
    seedTree(baseTree());
    const before = useProjectStore.getState().nodes;

    await useProjectStore.getState().applyWatchChanges([
      { relativePath: 'src/a.ts', eventType: 'change', filename: 'a.ts' },
    ]);

    expect(mockReaddir).not.toHaveBeenCalled();
    // No structural change → the whole tree keeps its object identity.
    expect(useProjectStore.getState().nodes).toBe(before);
  });

  it('re-reads only the changed directory on a rename, preserving sibling identity', async () => {
    const mockReaddir = vi.mocked(window.lingua.fs.readdir);
    mockReaddir.mockImplementation(async (_rootId, relativePath) => {
      if (relativePath === 'src') {
        return [
          { name: 'a.ts', isDirectory: false, relativePath: 'src/a.ts' },
          { name: 'b.ts', isDirectory: false, relativePath: 'src/b.ts' },
          { name: 'new.ts', isDirectory: false, relativePath: 'src/new.ts' },
        ];
      }
      return [];
    });
    seedTree(baseTree());
    const before = useProjectStore.getState().nodes;

    await useProjectStore.getState().applyWatchChanges([
      { relativePath: 'src/new.ts', eventType: 'rename', filename: 'new.ts' },
    ]);

    // Only the changed directory is re-read — never lib or the root.
    expect(mockReaddir).toHaveBeenCalledTimes(1);
    expect(mockReaddir).toHaveBeenCalledWith('root-proj', 'src');

    const after = useProjectStore.getState().nodes;
    const srcAfter = after.find((n) => n.path === 'src');
    expect(srcAfter?.children?.map((c) => c.path)).toContain('src/new.ts');
    expect(srcAfter?.isExpanded).toBe(true);

    // Structural sharing: untouched sibling branches keep object identity,
    // so React re-renders O(branch) not O(N).
    const libBefore = before.find((n) => n.path === 'lib');
    const libAfter = after.find((n) => n.path === 'lib');
    expect(libAfter).toBe(libBefore);
    expect(after.find((n) => n.path === 'README.md')).toBe(
      before.find((n) => n.path === 'README.md')
    );
  });

  it('removes a deleted file from its branch on a rename event', async () => {
    const mockReaddir = vi.mocked(window.lingua.fs.readdir);
    mockReaddir.mockImplementation(async (_rootId, relativePath) => {
      if (relativePath === 'src') {
        return [{ name: 'a.ts', isDirectory: false, relativePath: 'src/a.ts' }];
      }
      return [];
    });
    seedTree(baseTree());

    await useProjectStore.getState().applyWatchChanges([
      { relativePath: 'src/b.ts', eventType: 'rename', filename: 'b.ts' },
    ]);

    const srcAfter = useProjectStore
      .getState()
      .nodes.find((n) => n.path === 'src');
    expect(srcAfter?.children?.map((c) => c.path)).toEqual(['src/a.ts']);
  });

  it('re-reads the aggregated directory when the platform drops the filename', async () => {
    const mockReaddir = vi.mocked(window.lingua.fs.readdir);
    mockReaddir.mockResolvedValue([]);
    seedTree(baseTree());

    await useProjectStore.getState().applyWatchChanges([
      { relativePath: 'src', eventType: 'rename', filename: null },
    ]);

    expect(mockReaddir).toHaveBeenCalledTimes(1);
    expect(mockReaddir).toHaveBeenCalledWith('root-proj', 'src');
  });

  it('skips changes inside an unexpanded / unloaded subtree', async () => {
    const mockReaddir = vi.mocked(window.lingua.fs.readdir);
    // lib is collapsed (children not loaded).
    seedTree([
      expandedDir('src', 'src', [makeFile('a.ts', 'src/a.ts')]),
      makeDir('lib', 'lib'), // children: undefined → not loaded
    ]);
    const before = useProjectStore.getState().nodes;

    await useProjectStore.getState().applyWatchChanges([
      { relativePath: 'lib/x.ts', eventType: 'rename', filename: 'x.ts' },
    ]);

    expect(mockReaddir).not.toHaveBeenCalled();
    expect(useProjectStore.getState().nodes).toBe(before);
  });

  it('treats a change event on a known directory as structural', async () => {
    const mockReaddir = vi.mocked(window.lingua.fs.readdir);
    mockReaddir.mockResolvedValue([]);
    seedTree(baseTree());

    await useProjectStore.getState().applyWatchChanges([
      { relativePath: 'src', eventType: 'change', filename: 'src' },
    ]);

    expect(mockReaddir).toHaveBeenCalledTimes(1);
    expect(mockReaddir).toHaveBeenCalledWith('root-proj', 'src');
  });

  it('coalesces a burst into one readdir per changed directory', async () => {
    const mockReaddir = vi.mocked(window.lingua.fs.readdir);
    mockReaddir.mockResolvedValue([]);
    seedTree(baseTree());

    await useProjectStore.getState().applyWatchChanges([
      { relativePath: 'src/a.ts', eventType: 'rename', filename: 'a.ts' },
      { relativePath: 'src/b.ts', eventType: 'rename', filename: 'b.ts' },
      { relativePath: 'lib/c.ts', eventType: 'rename', filename: 'c.ts' },
    ]);

    // Two unique directories (src, lib) → two readdirs, not three events.
    expect(mockReaddir).toHaveBeenCalledTimes(2);
    expect(mockReaddir).toHaveBeenCalledWith('root-proj', 'src');
    expect(mockReaddir).toHaveBeenCalledWith('root-proj', 'lib');
  });

  it('keeps the node index consistent with the tree after a delta', async () => {
    const mockReaddir = vi.mocked(window.lingua.fs.readdir);
    mockReaddir.mockImplementation(async (_rootId, relativePath) => {
      if (relativePath === 'src') {
        return [
          { name: 'a.ts', isDirectory: false, relativePath: 'src/a.ts' },
          { name: 'new.ts', isDirectory: false, relativePath: 'src/new.ts' },
        ];
      }
      return [];
    });
    seedTree(baseTree());

    await useProjectStore.getState().applyWatchChanges([
      { relativePath: 'src/new.ts', eventType: 'rename', filename: 'new.ts' },
    ]);

    const { nodes, nodeIndex } = useProjectStore.getState();
    // Index is a pure derivation of the post-delta tree.
    expect(nodeIndex).toEqual(buildNodeIndex(nodes));
    expect(isLoadedDirectory(nodeIndex, 'src')).toBe(true);
    expect(nodeIndex.has('src/new.ts' as never)).toBe(true);
    expect(nodeIndex.has('src/b.ts' as never)).toBe(false);
  });

  it('commits an async directory refresh onto fresh state without clobbering concurrent tree changes', async () => {
    const mockReaddir = vi.mocked(window.lingua.fs.readdir);
    let resolveRead: ((entries: FsDirEntry[]) => void) | undefined;
    mockReaddir.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        })
    );
    seedTree(baseTree());

    const refresh = useProjectStore.getState().applyWatchChanges([
      { relativePath: 'src/new.ts', eventType: 'rename', filename: 'new.ts' },
    ]);
    await vi.waitFor(() => expect(resolveRead).toBeTypeOf('function'));

    // Simulate a concurrent UI/store mutation while readdir is in flight.
    // The watcher delta owns only `src`; the newer `lib` branch must survive.
    const concurrentNodes = useProjectStore.getState().nodes.map((node) =>
      node.path === 'lib'
        ? expandedDir('lib', 'lib', [
            makeFile('c.ts', 'lib/c.ts'),
            makeFile('concurrent.ts', 'lib/concurrent.ts'),
          ])
        : node
    );
    useProjectStore.setState({
      nodes: concurrentNodes,
      nodeIndex: buildNodeIndex(concurrentNodes),
    });

    resolveRead?.([
      { name: 'a.ts', isDirectory: false, relativePath: 'src/a.ts' },
      { name: 'new.ts', isDirectory: false, relativePath: 'src/new.ts' },
    ]);
    await refresh;

    const { nodes, nodeIndex } = useProjectStore.getState();
    expect(
      nodes.find((node) => node.path === 'src')?.children?.map((node) => node.path)
    ).toEqual(['src/a.ts', 'src/new.ts']);
    expect(
      nodes.find((node) => node.path === 'lib')?.children?.map((node) => node.path)
    ).toEqual(['lib/c.ts', 'lib/concurrent.ts']);
    expect(nodeIndex).toEqual(buildNodeIndex(nodes));
  });

  it('drops a late directory refresh after the active project switches', async () => {
    const mockReaddir = vi.mocked(window.lingua.fs.readdir);
    let resolveRead: ((entries: FsDirEntry[]) => void) | undefined;
    mockReaddir.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        })
    );
    seedTree(baseTree());

    const refresh = useProjectStore.getState().applyWatchChanges([
      { relativePath: 'src/new.ts', eventType: 'rename', filename: 'new.ts' },
    ]);
    await vi.waitFor(() => expect(resolveRead).toBeTypeOf('function'));

    const otherNodes = [makeFile('other.ts', 'other.ts')];
    useProjectStore.setState({
      currentProject: {
        id: '/other',
        name: 'other',
        rootId: 'root-other',
        rootPath: '/other',
        openedAt: 1,
      },
      nodes: otherNodes,
      nodeIndex: buildNodeIndex(otherNodes),
    });

    resolveRead?.([
      { name: 'new.ts', isDirectory: false, relativePath: 'src/new.ts' },
    ]);
    await refresh;

    expect(useProjectStore.getState().currentProject?.rootId).toBe('root-other');
    expect(useProjectStore.getState().nodes).toEqual(otherNodes);
  });

  it('no-ops without a current project', async () => {
    const mockReaddir = vi.mocked(window.lingua.fs.readdir);
    useProjectStore.setState({ currentProject: null, nodes: [] });

    await useProjectStore.getState().applyWatchChanges([
      { relativePath: 'src/a.ts', eventType: 'rename', filename: 'a.ts' },
    ]);

    expect(mockReaddir).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// updateChildrenAtPath — structural-sharing branch replace
// ---------------------------------------------------------------------------

describe('updateChildrenAtPath', () => {
  it('returns the original array reference when the target path is absent', () => {
    const nodes: FileTreeNode[] = [
      { ...makeDir('src', 'src', []), isExpanded: true },
    ];
    expect(updateChildrenAtPath(nodes, 'does/not/exist', [])).toBe(nodes);
  });

  it('rebuilds only the ancestor chain, sharing untouched siblings', () => {
    const deepChild = makeFile('deep.ts', 'src/nested/deep.ts');
    const nested = {
      ...makeDir('nested', 'src/nested', [deepChild]),
      isExpanded: true,
    };
    const sibling = {
      ...makeDir('lib', 'lib', [makeFile('c.ts', 'lib/c.ts')]),
      isExpanded: true,
    };
    const src = { ...makeDir('src', 'src', [nested]), isExpanded: true };
    const nodes: FileTreeNode[] = [src, sibling];

    const newChildren = [
      makeFile('deep.ts', 'src/nested/deep.ts'),
      makeFile('added.ts', 'src/nested/added.ts'),
    ];
    const next = updateChildrenAtPath(nodes, 'src/nested', newChildren);

    // Target branch rebuilt.
    expect(next).not.toBe(nodes);
    const nextSrc = next.find((n) => n.path === 'src');
    expect(nextSrc).not.toBe(src);
    expect(
      nextSrc?.children
        ?.find((c) => c.path === 'src/nested')
        ?.children?.map((c) => c.path)
    ).toEqual(['src/nested/deep.ts', 'src/nested/added.ts']);
    // Untouched sibling keeps identity.
    expect(next.find((n) => n.path === 'lib')).toBe(sibling);
  });
});

describe('projectStore create actions only add nodes the filesystem created', () => {
  const project = {
    id: '/proj',
    name: 'proj',
    rootId: 'root-proj',
    rootPath: '/proj',
    openedAt: Date.now(),
  };

  function seed(nodes: FileTreeNode[]): void {
    useProjectStore.setState({
      currentProject: project,
      nodes,
      nodeIndex: buildNodeIndex(nodes),
      watchId: null,
      recentProjects: [],
    });
  }

  function useFsMocks(touch: unknown, mkdir: unknown) {
    const fs = window.lingua.fs as unknown as Record<string, unknown>;
    fs.touch = vi.fn().mockResolvedValue(touch);
    fs.mkdir = vi.fn().mockResolvedValue(mkdir);
    return fs as { touch: ReturnType<typeof vi.fn>; mkdir: ReturnType<typeof vi.fn> };
  }

  it('refuses an existing sibling name without touching the disk', async () => {
    seed([makeFile('index.ts', 'index.ts')]);
    const fs = useFsMocks(true, true);

    expect(await useProjectStore.getState().createFile('', 'index.ts')).toBeNull();

    expect(fs.touch).not.toHaveBeenCalled();
    expect(useProjectStore.getState().nodes).toHaveLength(1);
    expect(useUIStore.getState().statusNotice).toMatchObject({
      messageKey: 'fileTree.create.alreadyExists',
      values: { name: 'index.ts' },
    });
  });

  it('adds no node when touch reports the file was not created', async () => {
    seed([]);
    useFsMocks(false, true);

    expect(await useProjectStore.getState().createFile('', 'Index.ts')).toBeNull();

    expect(useProjectStore.getState().nodes).toEqual([]);
    expect(useUIStore.getState().statusNotice?.messageKey).toBe('fileTree.create.alreadyExists');
  });

  it('adds the node after a successful touch', async () => {
    seed([]);
    useFsMocks(true, true);

    expect(await useProjectStore.getState().createFile('', 'new.ts')).toBe('new.ts');

    expect(useProjectStore.getState().nodes.map((node) => node.path)).toEqual(['new.ts']);
  });

  it('adds no folder node when mkdir fails or the folder is already listed', async () => {
    seed([makeDir('src', 'src')]);
    const fs = useFsMocks(true, false);

    await useProjectStore.getState().createDirectory('', 'lib');
    await useProjectStore.getState().createDirectory('', 'src');

    expect(fs.mkdir).toHaveBeenCalledTimes(1);
    expect(useProjectStore.getState().nodes.map((node) => node.path)).toEqual(['src']);
  });
});

describe('projectStore lifecycle and tree concurrency guards', () => {
  type Deferred<T> = {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (reason?: unknown) => void;
  };

  function deferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it('aborts an in-flight openProject and revokes its root/watch when closeProject runs mid-readdir or mid-watchStart', async () => {
    const fs = window.lingua.fs as unknown as Record<string, ReturnType<typeof vi.fn>>;
    const readdirGate = deferred<Array<{ name: string; relativePath: string; isDirectory: boolean }>>();
    fs.reopenRoot.mockResolvedValue({ ok: true, rootId: 'root-a', rootPath: '/proj-a' });
    fs.readdir.mockReturnValueOnce(readdirGate.promise);

    const openPromise = useProjectStore.getState().openProject('/proj-a');
    await vi.waitFor(() => expect(fs.readdir).toHaveBeenCalledTimes(1));

    useProjectStore.getState().closeProject();
    readdirGate.resolve([{ name: 'a.ts', relativePath: 'a.ts', isDirectory: false }]);
    await openPromise;

    expect(useProjectStore.getState().currentProject).toBeNull();
    expect(fs.watchStart).not.toHaveBeenCalled();
    expect(fs.revokeRoot).toHaveBeenCalledWith('root-a');

    // Now test closeProject mid-watchStart.
    fs.revokeRoot.mockClear();
    fs.watchStop.mockClear();
    const watchGate = deferred<string>();
    fs.reopenRoot.mockResolvedValue({ ok: true, rootId: 'root-b', rootPath: '/proj-b' });
    fs.readdir.mockResolvedValueOnce([{ name: 'b.ts', relativePath: 'b.ts', isDirectory: false }]);
    fs.watchStart.mockReturnValueOnce(watchGate.promise);

    const openB = useProjectStore.getState().openProject('/proj-b');
    await vi.waitFor(() => expect(fs.watchStart).toHaveBeenCalledTimes(1));

    useProjectStore.getState().closeProject();
    watchGate.resolve('watch-b');
    await openB;

    expect(useProjectStore.getState().currentProject).toBeNull();
    expect(fs.watchStop).toHaveBeenCalledWith('watch-b');
    expect(fs.revokeRoot).toHaveBeenCalledWith('root-b');
  });

  it('keeps the newer project active when a slow openProject(A) finishes after a fast openProject(B)', async () => {
    const fs = window.lingua.fs as unknown as Record<string, ReturnType<typeof vi.fn>>;
    const readdirA = deferred<Array<{ name: string; relativePath: string; isDirectory: boolean }>>();
    fs.reopenRoot.mockImplementation(async (rootPath: string) =>
      rootPath === '/proj-a'
        ? { ok: true, rootId: 'root-a', rootPath: '/proj-a' }
        : { ok: true, rootId: 'root-b', rootPath: '/proj-b' }
    );
    fs.readdir.mockImplementation((rootId: string) => {
      if (rootId === 'root-a') return readdirA.promise;
      return Promise.resolve([{ name: 'b.ts', relativePath: 'b.ts', isDirectory: false }]);
    });
    fs.watchStart.mockImplementation(async (rootId: string) => `watch-${rootId}`);

    const openA = useProjectStore.getState().openProject('/proj-a');
    await vi.waitFor(() => expect(fs.readdir).toHaveBeenCalledWith('root-a', ''));

    await useProjectStore.getState().openProject('/proj-b');
    expect(useProjectStore.getState().currentProject?.rootId).toBe('root-b');

    readdirA.resolve([{ name: 'a.ts', relativePath: 'a.ts', isDirectory: false }]);
    await openA;

    expect(useProjectStore.getState().currentProject?.rootId).toBe('root-b');
    expect(useProjectStore.getState().nodes.map((n) => n.path)).toEqual(['b.ts']);
    expect(fs.revokeRoot).toHaveBeenCalledWith('root-a');
    expect(fs.revokeRoot).not.toHaveBeenCalledWith('root-b');
  });

  it('commits synchronously before retiring the previous watcher so an immediate closeProject is never overwritten', async () => {
    const fs = window.lingua.fs as unknown as Record<string, ReturnType<typeof vi.fn>>;
    const stopOldWatch = deferred<boolean>();
    useProjectStore.setState({
      currentProject: { id: '/old', name: 'old', rootPath: '/old', rootId: 'root-old' as never, openedAt: 1 },
      watchId: 'watch-old' as never,
      nodes: [],
      nodeIndex: new Map(),
    });
    fs.reopenRoot.mockResolvedValue({ ok: true, rootId: 'root-new', rootPath: '/new' });
    fs.readdir.mockResolvedValue([{ name: 'n.ts', relativePath: 'n.ts', isDirectory: false }]);
    fs.watchStart.mockResolvedValue('watch-new');
    fs.watchStop.mockImplementation((id: string) => (id === 'watch-old' ? stopOldWatch.promise : Promise.resolve(true)));

    await useProjectStore.getState().openProject('/new');
    expect(useProjectStore.getState().currentProject?.rootId).toBe('root-new');
    expect(fs.watchStop).toHaveBeenCalledWith('watch-old');

    useProjectStore.getState().closeProject();
    stopOldWatch.resolve(true);
    await Promise.resolve();
    expect(useProjectStore.getState().currentProject).toBeNull();
  });

  it('does not abort an in-flight openProject when a directory picker in openProject or createProject is cancelled', async () => {
    const fs = window.lingua.fs as unknown as Record<string, ReturnType<typeof vi.fn>>;
    const readdirA = deferred<Array<{ name: string; relativePath: string; isDirectory: boolean }>>();
    fs.reopenRoot.mockResolvedValue({ ok: true, rootId: 'root-a', rootPath: '/proj-a' });
    fs.readdir.mockReturnValueOnce(readdirA.promise);
    fs.watchStart.mockResolvedValue('watch-a');
    fs.selectDirectory.mockResolvedValue({ canceled: true });

    const openA = useProjectStore.getState().openProject('/proj-a');
    await vi.waitFor(() => expect(fs.readdir).toHaveBeenCalledTimes(1));

    await useProjectStore.getState().openProject();
    await useProjectStore.getState().createProject();

    readdirA.resolve([{ name: 'a.ts', relativePath: 'a.ts', isDirectory: false }]);
    await openA;

    expect(useProjectStore.getState().currentProject?.rootId).toBe('root-a');
    expect(useProjectStore.getState().nodes.map((n) => n.path)).toEqual(['a.ts']);
  });

  it('discards stale refreshTree and expandDirectory results after a project closes or switches', async () => {
    const fs = window.lingua.fs as unknown as Record<string, ReturnType<typeof vi.fn>>;
    const refreshGate = deferred<Array<{ name: string; relativePath: string; isDirectory: boolean }>>();
    const expandGate = deferred<Array<{ name: string; relativePath: string; isDirectory: boolean }>>();

    useProjectStore.setState({
      currentProject: { id: '/a', name: 'a', rootPath: '/a', rootId: 'root-a' as never, openedAt: 1 },
      nodes: [makeDir('src', 'src')],
      nodeIndex: buildNodeIndex([makeDir('src', 'src')]),
      watchId: null,
    });

    fs.readdir.mockImplementation((_rootId: string, rel: string) =>
      rel === '' ? refreshGate.promise : expandGate.promise
    );

    const refreshPromise = useProjectStore.getState().refreshTree();
    const expandPromise = useProjectStore.getState().expandDirectory('src');
    await vi.waitFor(() => expect(fs.readdir).toHaveBeenCalledTimes(2));

    // Switch to project B before either read settles.
    useProjectStore.setState({
      currentProject: { id: '/b', name: 'b', rootPath: '/b', rootId: 'root-b' as never, openedAt: 2 },
      nodes: [makeFile('only-b.ts', 'only-b.ts')],
      nodeIndex: buildNodeIndex([makeFile('only-b.ts', 'only-b.ts')]),
      watchId: null,
    });

    refreshGate.resolve([{ name: 'stale-a.ts', relativePath: 'stale-a.ts', isDirectory: false }]);
    expandGate.resolve([{ name: 'nested-a.ts', relativePath: 'src/nested-a.ts', isDirectory: false }]);
    await Promise.all([refreshPromise, expandPromise]);

    expect(useProjectStore.getState().currentProject?.rootId).toBe('root-b');
    expect(useProjectStore.getState().nodes.map((n) => n.path)).toEqual(['only-b.ts']);
  });

  it('aborts a slow reopenRoot(A) if closeProject or openProject(B) completed before reopenRoot(A) resolved', async () => {
    const fs = window.lingua.fs as unknown as Record<string, ReturnType<typeof vi.fn>>;
    const reopenA = deferred<{ ok: true; rootId: string; rootPath: string }>();
    fs.reopenRoot.mockImplementation((rootPath: string) =>
      rootPath === '/proj-a'
        ? reopenA.promise
        : Promise.resolve({ ok: true, rootId: 'root-b', rootPath: '/proj-b' })
    );
    fs.readdir.mockResolvedValue([{ name: 'b.ts', relativePath: 'b.ts', isDirectory: false }]);
    fs.watchStart.mockResolvedValue('watch-b');

    const openA = useProjectStore.getState().openProject('/proj-a');
    await useProjectStore.getState().openProject('/proj-b');
    expect(useProjectStore.getState().currentProject?.rootId).toBe('root-b');

    reopenA.resolve({ ok: true, rootId: 'root-a', rootPath: '/proj-a' });
    await openA;

    expect(useProjectStore.getState().currentProject?.rootId).toBe('root-b');
    expect(fs.revokeRoot).toHaveBeenCalledWith('root-a');
    expect(fs.revokeRoot).not.toHaveBeenCalledWith('root-b');
  });

  it('drops out-of-order refreshTree, collapse-raced expandDirectory, and switched-project CRUD mutations', async () => {
    const fs = window.lingua.fs as unknown as Record<string, ReturnType<typeof vi.fn>>;
    const firstRefresh = deferred<Array<{ name: string; relativePath: string; isDirectory: boolean }>>();
    const expandGate = deferred<Array<{ name: string; relativePath: string; isDirectory: boolean }>>();
    const touchGate = deferred<boolean>();
    fs.touch = vi.fn().mockReturnValue(touchGate.promise);

    useProjectStore.setState({
      currentProject: { id: '/a', name: 'a', rootPath: '/a', rootId: 'root-a' as never, openedAt: 1 },
      nodes: [makeDir('src', 'src')],
      nodeIndex: buildNodeIndex([makeDir('src', 'src')]),
      watchId: null,
    });

    let refreshCall = 0;
    fs.readdir.mockImplementation((_rootId: string, rel: string) => {
      if (rel === '') {
        refreshCall += 1;
        return refreshCall === 1
          ? firstRefresh.promise
          : Promise.resolve([{ name: 'fresh.ts', relativePath: 'fresh.ts', isDirectory: false }]);
      }
      return expandGate.promise;
    });

    const slowRefresh = useProjectStore.getState().refreshTree();
    await useProjectStore.getState().refreshTree();
    expect(useProjectStore.getState().nodes.map((n) => n.path)).toEqual(['fresh.ts']);

    firstRefresh.resolve([{ name: 'stale.ts', relativePath: 'stale.ts', isDirectory: false }]);
    await slowRefresh;
    expect(useProjectStore.getState().nodes.map((n) => n.path)).toEqual(['fresh.ts']);

    // Collapse mid-expandDirectory must not force isExpanded back to true.
    useProjectStore.setState({
      nodes: [makeDir('src', 'src')],
      nodeIndex: buildNodeIndex([makeDir('src', 'src')]),
    });
    const expandPromise = useProjectStore.getState().expandDirectory('src');
    useProjectStore.getState().collapseDirectory('src');
    expandGate.resolve([{ name: 'child.ts', relativePath: 'src/child.ts', isDirectory: false }]);
    await expandPromise;
    expect(useProjectStore.getState().nodes[0]?.isExpanded).toBe(false);

    // Switching projects mid-createFile must not mutate the new project's tree.
    const createPromise = useProjectStore.getState().createFile('', 'new.ts');
    useProjectStore.setState({
      currentProject: { id: '/b', name: 'b', rootPath: '/b', rootId: 'root-b' as never, openedAt: 2 },
      nodes: [makeFile('b.ts', 'b.ts')],
      nodeIndex: buildNodeIndex([makeFile('b.ts', 'b.ts')]),
    });
    touchGate.resolve(true);
    expect(await createPromise).toBeNull();
    expect(useProjectStore.getState().nodes.map((n) => n.path)).toEqual(['b.ts']);
  });

  it('scopes expand/collapse races to the folder they touch', async () => {
    const fs = window.lingua.fs as unknown as Record<string, ReturnType<typeof vi.fn>>;
    const tree = [makeDir('docs', 'docs', [makeFile('a.md', 'docs/a.md')]), makeDir('src', 'src')];
    tree[0] = { ...tree[0]!, isExpanded: true };
    useProjectStore.setState({
      currentProject: { id: '/a', name: 'a', rootPath: '/a', rootId: 'root-a' as never, openedAt: 1 },
      nodes: tree,
      nodeIndex: buildNodeIndex(tree),
      watchId: null,
    });
    const isExpanded = (path: string) =>
      useProjectStore.getState().nodes.find((n) => n.path === path)?.isExpanded;
    const child = [{ name: 'main.ts', relativePath: 'src/main.ts', isDirectory: false }];

    // Collapsing another folder while src loads must not drop the src expand.
    const slow = deferred<typeof child>();
    fs.readdir.mockReturnValueOnce(slow.promise);
    const expandSrc = useProjectStore.getState().expandDirectory('src');
    useProjectStore.getState().collapseDirectory('docs');
    slow.resolve(child);
    await expandSrc;
    expect(isExpanded('src')).toBe(true);
    expect(isExpanded('docs')).toBe(false);

    // A slow expand that resolves after collapse + a newer expand must not collapse src.
    useProjectStore.getState().collapseDirectory('src');
    const stale = deferred<typeof child>();
    fs.readdir.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(child);
    const staleExpand = useProjectStore.getState().expandDirectory('src');
    useProjectStore.getState().collapseDirectory('src');
    await useProjectStore.getState().expandDirectory('src');
    expect(isExpanded('src')).toBe(true);
    stale.resolve(child);
    await staleExpand;
    expect(isExpanded('src')).toBe(true);
  });
});
