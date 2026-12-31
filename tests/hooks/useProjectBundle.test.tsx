import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useProjectBundle } from '../../src/renderer/hooks/useProjectBundle';
import {
  MAX_BUNDLE_ENTRY_BYTES,
  unpackBundle,
} from '../../src/shared/projectBundle';
import { useEditorStore } from '../../src/renderer/stores/editorStore';
import { useProjectStore } from '../../src/renderer/stores/projectStore';
import { useUIStore } from '../../src/renderer/stores/uiStore';

const initialProjectState = useProjectStore.getState();
const initialEditorState = useEditorStore.getState();
const initialUiState = useUIStore.getState();

describe('useProjectBundle', () => {
  let originalLingua: typeof window.lingua;

  beforeEach(() => {
    originalLingua = window.lingua;
    useProjectStore.setState(initialProjectState, true);
    useEditorStore.setState(initialEditorState, true);
    useUIStore.setState(initialUiState, true);
  });

  afterEach(() => {
    window.lingua = originalLingua;
    useProjectStore.setState(initialProjectState, true);
    useEditorStore.setState(initialEditorState, true);
    useUIStore.setState(initialUiState, true);
    vi.restoreAllMocks();
  });

  function installImportBundle(
    importBundle: ReturnType<typeof vi.fn>
  ): void {
    window.lingua = {
      ...(originalLingua ?? {}),
      platform: 'desktop',
      fs: {
        ...(originalLingua?.fs ?? {}),
        importBundle,
      } as typeof window.lingua.fs,
    } as typeof window.lingua;
  }

  function installWebExport(
    listAllFiles: ReturnType<typeof vi.fn>,
    readBytes: ReturnType<typeof vi.fn>,
    stat: ReturnType<typeof vi.fn> = vi.fn().mockResolvedValue({ size: 1 })
  ): void {
    window.lingua = {
      ...(originalLingua ?? {}),
      platform: 'web',
      fs: {
        ...(originalLingua?.fs ?? {}),
        listAllFiles,
        readBytes,
        stat,
      } as typeof window.lingua.fs,
    } as typeof window.lingua;
  }

  it('packs the loaded web project only after export is requested', async () => {
    const listAllFiles = vi.fn().mockResolvedValue([
      { relativePath: 'src/index.js' },
      { relativePath: 'README.md' },
      { relativePath: 'assets/pixel.bin' },
    ]);
    const readBytes = vi.fn(async (_rootId: string, relativePath: string) =>
      relativePath === 'src/index.js'
        ? new TextEncoder().encode('console.log("Lingua");')
        : relativePath === 'README.md'
          ? new TextEncoder().encode('# Demo')
          : new Uint8Array([0, 1, 2, 250, 255])
    );
    installWebExport(listAllFiles, readBytes);
    useProjectStore.setState({
      currentProject: {
        id: 'web-demo',
        name: 'demo',
        rootId: 'web-root',
        rootPath: '/demo',
        openedAt: 1,
      },
    });

    const createObjectUrl = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:lingua-project');
    const revokeObjectUrl = vi
      .spyOn(URL, 'revokeObjectURL')
      .mockImplementation(() => undefined);
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);

    const { result } = renderHook(() => useProjectBundle());
    await act(async () => {
      await result.current.exportProjectBundle();
    });

    expect(listAllFiles).toHaveBeenCalledWith('web-root');
    expect(readBytes).toHaveBeenCalledTimes(3);
    expect(createObjectUrl).toHaveBeenCalledTimes(1);
    const archive = createObjectUrl.mock.calls[0]?.[0];
    expect(archive).toBeInstanceOf(Blob);
    expect((archive as Blob).size).toBeGreaterThan(0);
    const unpacked = unpackBundle(
      new Uint8Array(await (archive as Blob).arrayBuffer())
    );
    expect(unpacked.ok).toBe(true);
    if (unpacked.ok) {
      expect(Array.from(unpacked.files.find((file) => file.path === 'assets/pixel.bin')!.bytes))
        .toEqual([0, 1, 2, 250, 255]);
    }
    expect(click).toHaveBeenCalledTimes(1);
    expect(revokeObjectUrl).toHaveBeenCalledWith('blob:lingua-project');
    expect(useUIStore.getState().statusNotice?.messageKey).toBe(
      'projectBundle.export.success'
    );
  });

  it('fails closed instead of silently omitting an unreadable web file', async () => {
    const listAllFiles = vi.fn().mockResolvedValue([
      { relativePath: 'src/index.js' },
      { relativePath: 'private.bin' },
    ]);
    const readBytes = vi
      .fn()
      .mockResolvedValueOnce(new TextEncoder().encode('console.log(1)'))
      .mockRejectedValueOnce(new DOMException('Permission denied'));
    installWebExport(listAllFiles, readBytes);
    useProjectStore.setState({
      currentProject: {
        id: 'web-demo',
        name: 'demo',
        rootId: 'web-root',
        rootPath: '/demo',
        openedAt: 1,
      },
    });
    const createObjectUrl = vi.spyOn(URL, 'createObjectURL');

    const { result } = renderHook(() => useProjectBundle());
    await act(async () => {
      await result.current.exportProjectBundle();
    });

    expect(createObjectUrl).not.toHaveBeenCalled();
    expect(useUIStore.getState().statusNotice).toMatchObject({
      tone: 'error',
      messageKey: 'projectBundle.export.read-failed',
    });
  });

  it('names the reserved file when a web project has one', async () => {
    installWebExport(
      vi.fn().mockResolvedValue([{ relativePath: 'lingua-bundle.json' }]),
      vi.fn().mockResolvedValue(new TextEncoder().encode('{}'))
    );
    useProjectStore.setState({
      currentProject: {
        id: 'web-demo',
        name: 'demo',
        rootId: 'web-root',
        rootPath: '/demo',
        openedAt: 1,
      },
    });

    const { result } = renderHook(() => useProjectBundle());
    await act(async () => {
      await result.current.exportProjectBundle();
    });

    expect(useUIStore.getState().statusNotice).toMatchObject({
      tone: 'error',
      messageKey: 'projectBundle.export.reserved-name',
    });
  });

  it('rejects an oversized web file before reading its bytes', async () => {
    const listAllFiles = vi
      .fn()
      .mockResolvedValue([{ relativePath: 'large.bin' }]);
    const readBytes = vi.fn();
    const stat = vi
      .fn()
      .mockResolvedValue({ size: MAX_BUNDLE_ENTRY_BYTES + 1 });
    installWebExport(listAllFiles, readBytes, stat);
    useProjectStore.setState({
      currentProject: {
        id: 'web-demo',
        name: 'demo',
        rootId: 'web-root',
        rootPath: '/demo',
        openedAt: 1,
      },
    });

    const { result } = renderHook(() => useProjectBundle());
    await act(async () => {
      await result.current.exportProjectBundle();
    });

    expect(readBytes).not.toHaveBeenCalled();
    expect(useUIStore.getState().statusNotice).toMatchObject({
      tone: 'error',
      messageKey: 'projectBundle.export.entry-too-large',
    });
  });

  it('opens the manifest entry only after the imported root is adopted', async () => {
    installImportBundle(
      vi.fn().mockResolvedValue({
        ok: true,
        rootPath: '/imported',
        fileCount: 1,
        entryFile: 'index.js',
      })
    );

    const openProject = vi.fn(async () => {
      useProjectStore.setState({
        currentProject: {
          id: '/imported',
          name: 'imported',
          rootId: 'root-imported',
          rootPath: '/imported',
          openedAt: 1,
        },
      });
    });
    const openFile = vi.fn().mockResolvedValue(undefined);
    useProjectStore.setState({ openProject });
    useEditorStore.setState({ openFile });

    const { result } = renderHook(() => useProjectBundle());
    await act(async () => {
      await result.current.importProjectBundle(new Uint8Array([1]));
    });

    expect(openProject).toHaveBeenCalledWith('/imported');
    expect(openFile).toHaveBeenCalledWith(
      'root-imported',
      'index.js',
      'index.js',
      'javascript',
      '/imported/index.js'
    );
    expect(useUIStore.getState().statusNotice?.messageKey).toBe(
      'projectBundle.import.success'
    );
  });

  it('does not open a same-named entry from a stale previous project', async () => {
    installImportBundle(
      vi.fn().mockResolvedValue({
        ok: true,
        rootPath: '/imported',
        fileCount: 1,
        entryFile: 'index.js',
      })
    );

    const openProject = vi.fn().mockResolvedValue(undefined);
    const openFile = vi.fn().mockResolvedValue(undefined);
    useProjectStore.setState({
      currentProject: {
        id: '/previous',
        name: 'previous',
        rootId: 'root-previous',
        rootPath: '/previous',
        openedAt: 1,
      },
      openProject,
    });
    useEditorStore.setState({ openFile });

    const { result } = renderHook(() => useProjectBundle());
    await act(async () => {
      await result.current.importProjectBundle(new Uint8Array([1]));
    });

    expect(openProject).toHaveBeenCalledWith('/imported');
    expect(openFile).not.toHaveBeenCalled();
    expect(useUIStore.getState().statusNotice?.messageKey).toBe(
      'projectBundle.import.failed'
    );
  });
});
