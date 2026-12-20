import { act, render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useDeepLinks } from '@/hooks/useDeepLinks';
import { useEditorStore } from '@/stores/editorStore';
import { useProjectStore } from '@/stores/projectStore';
import { useSnippetsStore } from '@/stores/snippetsStore';
import { takePendingCapsuleImport } from '@/clipboard/pendingCapsuleImport';

function Harness({
  openOverlay,
}: {
  openOverlay: (overlay: 'snippets' | 'capsule-import' | 'settings') => void;
}) {
  useDeepLinks({ openOverlay });
  return null;
}

describe('useDeepLinks', () => {
  const onLinkHandlers: Array<(target: DeepLinkTarget) => void> = [];
  const markReady = vi.fn();
  const consumePending = vi.fn<() => Promise<DeepLinkTarget | null>>();
  const openOverlay = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    onLinkHandlers.length = 0;

    useEditorStore.setState({ tabs: [], activeTabId: null });
    useSnippetsStore.setState({ snippets: [], pendingLinkedSnippetId: null });
    takePendingCapsuleImport();

    Object.defineProperty(window, 'lingua', {
      value: {
        fs: {
          read: vi.fn().mockResolvedValue('const deep = true;\n'),
          reopenFile: vi.fn().mockResolvedValue({
            ok: true,
            rootId: 'root-deep',
            rootPath: '/tmp',
            fileRelativePath: 'demo.ts',
          }),
          reopenRoot: vi.fn(),
          revokeRoot: vi.fn().mockResolvedValue(true),
        },
        deepLinks: {
          markReady,
          consumePending,
          onLink: (callback: (target: DeepLinkTarget) => void) => {
            onLinkHandlers.push(callback);
            return () => {
              const index = onLinkHandlers.indexOf(callback);
              if (index >= 0) {
                onLinkHandlers.splice(index, 1);
              }
            };
          },
        },
      },
      configurable: true,
      writable: true,
    });
  });

  it('opens a pending file deep link on mount', async () => {
    consumePending.mockResolvedValue({
      kind: 'open-file',
      filePath: '/tmp/demo.ts',
      rawUrl: 'lingua://open?file=/tmp/demo.ts',
    });

    render(<Harness openOverlay={openOverlay} />);

    await waitFor(() => {
      expect(markReady).toHaveBeenCalled();
      expect(useEditorStore.getState().tabs[0]).toEqual(
        expect.objectContaining({
          filePath: '/tmp/demo.ts',
          name: 'demo.ts',
          language: 'typescript',
          content: 'const deep = true;\n',
        })
      );
    });
  });

  it('creates a new tab for pending new-file links', async () => {
    consumePending.mockResolvedValue({
      kind: 'new-file',
      language: 'python',
      rawUrl: 'lingua://new?lang=python',
    });

    render(<Harness openOverlay={openOverlay} />);

    await waitFor(() => {
      expect(useEditorStore.getState().tabs[0]).toEqual(
        expect.objectContaining({
          language: 'python',
          name: expect.stringMatching(/^untitled-.*\.py$/),
        })
      );
    });
  });

  it('opens the snippets overlay for runtime snippet links', async () => {
    consumePending.mockResolvedValue(null);

    render(<Harness openOverlay={openOverlay} />);

    await act(async () => {
      onLinkHandlers[0]?.({
        kind: 'open-snippet',
        snippetId: 'snippet-99',
        rawUrl: 'lingua://snippet?id=snippet-99',
      });
    });

    await waitFor(() => {
      expect(openOverlay).toHaveBeenCalledWith('snippets');
      expect(useSnippetsStore.getState().pendingLinkedSnippetId).toBe('snippet-99');
    });
  });

  it('pre-fills the license paste field and opens Settings on Account without applying', async () => {
    const { peekPendingLicenseToken, subscribeLicenseTokenPrefill } = await import(
      '@/components/Settings/pendingLicenseToken'
    );
    const { peekPendingSettingsTab, peekPendingSettingsTarget, clearPendingSettingsTab } =
      await import('@/components/Settings/pendingSettingsTab');
    consumePending.mockResolvedValue({ kind: 'license-token', token: 'payload.signature' });

    render(<Harness openOverlay={openOverlay} />);

    await waitFor(() => expect(openOverlay).toHaveBeenCalledWith('settings'));
    expect(peekPendingSettingsTab()).toBe('account');
    expect(peekPendingSettingsTarget()).toBe('license-token-input');
    expect(peekPendingLicenseToken()).toBe('payload.signature');
    subscribeLicenseTokenPrefill(() => {}).unsubscribe();
    clearPendingSettingsTab();
  });

  it('stages a capsule deep link for confirm-first import and revokes its capability', async () => {
    const capsuleText = '{"schemaVersion":1,"kind":"run-capsule"}';
    window.lingua.fs.reopenFile = vi.fn().mockResolvedValue({
      ok: true,
      rootId: 'root-cap',
      rootPath: '/tmp',
      fileRelativePath: 'run.capsule.json',
    });
    window.lingua.fs.read = vi.fn().mockResolvedValue(capsuleText);
    consumePending.mockResolvedValue({
      kind: 'open-capsule',
      filePath: '/tmp/run.capsule.json',
      rawUrl: 'lingua://capsule?file=%2Ftmp%2Frun.capsule.json',
    });

    render(<Harness openOverlay={openOverlay} />);

    await waitFor(() => {
      expect(openOverlay).toHaveBeenCalledWith('capsule-import');
      expect(window.lingua.fs.revokeRoot).toHaveBeenCalledWith('root-cap');
    });
    expect(window.lingua.fs.reopenFile).toHaveBeenCalledWith('/tmp/run.capsule.json');
    expect(takePendingCapsuleImport()).toEqual({ text: capsuleText });
  });

  it.each(['not-approved', 'blocked'] as const)(
    'does not open capsule import when reopenFile rejects with %s',
    async error => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      window.lingua.fs.reopenFile = vi.fn().mockResolvedValue({ ok: false, error });
      consumePending.mockResolvedValue({
        kind: 'open-capsule',
        filePath: '/tmp/denied.capsule.json',
        rawUrl: 'lingua://capsule?file=%2Ftmp%2Fdenied.capsule.json',
      });

      render(<Harness openOverlay={openOverlay} />);

      await waitFor(() => {
        expect(window.lingua.fs.reopenFile).toHaveBeenCalledWith('/tmp/denied.capsule.json');
        expect(warn).toHaveBeenCalled();
      });
      expect(openOverlay).not.toHaveBeenCalled();
      expect(takePendingCapsuleImport()).toBeNull();
      warn.mockRestore();
    }
  );

  it('revokes capability when capsule fs.read throws and omits raw path in warnings', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    window.lingua.fs.reopenFile = vi.fn().mockResolvedValue({
      ok: true,
      rootId: 'root-cap-err',
      rootPath: '/tmp',
      fileRelativePath: 'bad.capsule.json',
    });
    window.lingua.fs.read = vi.fn().mockRejectedValue(new Error('read failed'));
    consumePending.mockResolvedValue({
      kind: 'open-capsule',
      filePath: '/tmp/secret/bad.capsule.json',
      rawUrl: 'lingua://capsule?file=%2Ftmp%2Fsecret%2Fbad.capsule.json',
    });

    render(<Harness openOverlay={openOverlay} />);

    await waitFor(() => {
      expect(window.lingua.fs.revokeRoot).toHaveBeenCalledWith('root-cap-err');
    });
    expect(openOverlay).not.toHaveBeenCalled();
    expect(takePendingCapsuleImport()).toBeNull();
    warn.mockRestore();
    consoleError.mockRestore();
  });

  it('drops superseded concurrent open-capsule completions and refuses oversized capsules', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let resolveFirst!: (value: string) => void;
    let resolveSecond!: (value: string) => void;
    window.lingua.fs.reopenFile = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        rootId: 'root-first',
        rootPath: '/tmp',
        fileRelativePath: 'first.capsule.json',
      })
      .mockResolvedValueOnce({
        ok: true,
        rootId: 'root-second',
        rootPath: '/tmp',
        fileRelativePath: 'second.capsule.json',
      });
    window.lingua.fs.read = vi
      .fn()
      .mockImplementationOnce(() => new Promise<string>(resolve => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise<string>(resolve => { resolveSecond = resolve; }));
    consumePending.mockResolvedValue(null);

    render(<Harness openOverlay={openOverlay} />);

    await act(async () => {
      onLinkHandlers[0]?.({
        kind: 'open-capsule',
        filePath: '/tmp/first.capsule.json',
        rawUrl: 'lingua://capsule?file=%2Ftmp%2Ffirst.capsule.json',
      });
      onLinkHandlers[0]?.({
        kind: 'open-capsule',
        filePath: '/tmp/second.capsule.json',
        rawUrl: 'lingua://capsule?file=%2Ftmp%2Fsecond.capsule.json',
      });
    });

    await act(async () => {
      resolveSecond('{"id":"second"}');
      await Promise.resolve();
    });
    await act(async () => {
      resolveFirst('{"id":"first"}');
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(window.lingua.fs.revokeRoot).toHaveBeenCalledWith('root-first');
      expect(window.lingua.fs.revokeRoot).toHaveBeenCalledWith('root-second');
    });
    expect(takePendingCapsuleImport()).toEqual({ text: '{"id":"second"}' });
    expect(openOverlay).toHaveBeenCalledTimes(1);

    // Oversized capsule refused before fs.read via stat
    window.lingua.fs.reopenFile = vi.fn().mockResolvedValue({
      ok: true,
      rootId: 'root-big',
      rootPath: '/tmp',
      fileRelativePath: 'big.capsule.json',
    });
    window.lingua.fs.stat = vi.fn().mockResolvedValue({ size: 50 * 1024 * 1024 });
    const readSpy = vi.fn();
    window.lingua.fs.read = readSpy;
    await act(async () => {
      onLinkHandlers[0]?.({
        kind: 'open-capsule',
        filePath: '/tmp/big.capsule.json',
        rawUrl: 'lingua://capsule?file=%2Ftmp%2Fbig.capsule.json',
      });
    });
    await waitFor(() => {
      expect(window.lingua.fs.revokeRoot).toHaveBeenCalledWith('root-big');
    });
    expect(readSpy).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('routes open-project deep links through useProjectStore.openProject', async () => {
    const openProject = vi.spyOn(useProjectStore.getState(), 'openProject').mockResolvedValue();
    consumePending.mockResolvedValue({
      kind: 'open-project',
      projectPath: '/tmp/demo-project',
      rawUrl: 'lingua://project?path=%2Ftmp%2Fdemo-project',
    });

    render(<Harness openOverlay={openOverlay} />);

    await waitFor(() => {
      expect(openProject).toHaveBeenCalledWith('/tmp/demo-project');
    });
    openProject.mockRestore();
  });

  it('does not open an unapproved project when fs.reopenRoot rejects', async () => {
    useProjectStore.setState({ currentProject: null });
    window.lingua.fs.reopenRoot = vi.fn().mockResolvedValue({ ok: false, error: 'not-approved' });
    consumePending.mockResolvedValue({
      kind: 'open-project',
      projectPath: '/tmp/unapproved-project',
      rawUrl: 'lingua://project?path=%2Ftmp%2Funapproved-project',
    });

    render(<Harness openOverlay={openOverlay} />);

    await waitFor(() => {
      expect(window.lingua.fs.reopenRoot).toHaveBeenCalledWith('/tmp/unapproved-project');
    });
    expect(useProjectStore.getState().currentProject).toBeNull();
  });

  it('swallows file-open failures without leaving unhandled deep-link state', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    consumePending.mockResolvedValue({
      kind: 'open-file',
      filePath: '/tmp/missing.ts',
      rawUrl: 'lingua://open?file=/tmp/missing.ts',
    });
    window.lingua.fs.read = vi.fn().mockRejectedValue(new Error('missing'));

    render(<Harness openOverlay={openOverlay} />);

    await waitFor(() => {
      expect(consoleError).toHaveBeenCalledWith(
        '[deep-links] Failed to handle deep link',
        {
          kind: 'open-file',
          filePath: '/tmp/missing.ts',
          rawUrl: 'lingua://open?file=/tmp/missing.ts',
        },
        expect.any(Error)
      );
    });

    consoleError.mockRestore();
  });
});
