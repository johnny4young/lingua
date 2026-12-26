import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { computeBytesHash, computeContentHash } from '@/../shared/contentHash';
import { asRelativePath, asRootId } from '@/../shared/fs/brandedIds';
import { decodeUtf8Bytes } from '@/../shared/utf8';
import { FileLossySaveDialog } from '@/components/Editor/FileLossySaveDialog';
import { FileSaveConflictDialog } from '@/components/Editor/FileSaveConflictDialog';
import { FileSaveConflictHost } from '@/components/Editor/FileSaveConflictHost';
import { reloadTabFromDisk } from '@/hooks/projectWatchReload';
import { useEditorStore } from '@/stores/editorStore';
import { useSaveConflictStore } from '@/stores/saveConflictStore';
import { saveTabsBeforeQuit } from '@/stores/saveTabsBeforeQuit';
import { useSessionStore } from '@/stores/sessionStore';
import { useSettingsStore } from '@/stores/settingsStore';

// ISO-8859-1 "café\n" (0xe9 is invalid standalone UTF-8 and decodes to U+FFFD).
const LATIN1_CAFE_BYTES = new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a]);
const EXTERNAL_LATIN1_BYTES = new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x21, 0x0a]);
const UTF8_FFFD_CAFE_BYTES = new Uint8Array([0x63, 0x61, 0x66, 0xef, 0xbf, 0xbd, 0x0a]);
const UTF8_BOM_CAFE_BYTES = new Uint8Array([0xef, 0xbb, 0xbf, 0x63, 0x61, 0x66, 0xc3, 0xa9, 0x0a]);

describe('non-UTF-8 file open, restore, lossy-save confirmation, and hash parity', () => {
  const initialEditor = useEditorStore.getState();
  const initialSession = useSessionStore.getState();
  const initialSettings = useSettingsStore.getState();
  const initialConflict = useSaveConflictStore.getState();

  const bridge = Object.getOwnPropertyDescriptor(window, 'lingua');
  let diskFiles: Map<string, Uint8Array>;
  let saveDialogMock: ReturnType<typeof vi.fn>;
  let revokeRootMock: ReturnType<typeof vi.fn>;
  let confirmCloseTabMock: ReturnType<typeof vi.fn>;

  const keyFor = (rootId: string, rel: string) => `${rootId}:${rel}`;

  function getDiskBytes(key = keyFor('root-proj', 'legacy.txt')): Uint8Array {
    return diskFiles.get(key) ?? diskFiles.get('default')!;
  }

  function setDiskBytes(bytes: Uint8Array, key = 'default') {
    diskFiles.set(key, bytes.slice());
  }

  beforeEach(() => {
    diskFiles = new Map([['default', LATIN1_CAFE_BYTES.slice()]]);
    saveDialogMock = vi.fn().mockResolvedValue({ canceled: true });
    revokeRootMock = vi.fn().mockResolvedValue(true);
    confirmCloseTabMock = vi.fn().mockResolvedValue(0);

    useEditorStore.setState({ tabs: [], activeTabId: null });
    useSessionStore.setState({ savedTabs: [], savedActiveIndex: -1 });
    useSettingsStore.setState({ formatOnSave: false });
    useSaveConflictStore.setState({
      conflict: null,
      queue: [],
      lossySave: null,
      lossyQueue: [],
    });

    Object.defineProperty(window, 'lingua', {
      configurable: true,
      writable: true,
      value: {
        platform: 'darwin',
        confirmCloseTab: confirmCloseTabMock,
        fs: {
          read: vi.fn(async (rootId: string, rel: string) =>
            new TextDecoder('utf-8', { ignoreBOM: true }).decode(
              diskFiles.get(keyFor(rootId, rel)) ?? getDiskBytes()
            )
          ),
          readBytes: vi.fn(async (rootId: string, rel: string) => {
            const bytes = diskFiles.get(keyFor(rootId, rel)) ?? diskFiles.get('default');
            if (!bytes) throw new Error('ENOENT');
            return bytes.slice();
          }),
          selectFile: vi.fn(async () => {
            const bytes = getDiskBytes();
            const { text, lossyCount } = decodeUtf8Bytes(bytes);
            return {
              canceled: false,
              rootId: asRootId('root-single'),
              rootPath: '/tmp',
              fileRelativePath: asRelativePath('legacy.txt'),
              fileName: 'legacy.txt',
              content: text,
              diskHash: await computeBytesHash(bytes),
              ...(lossyCount > 0 ? { lossyUtf8Count: lossyCount } : {}),
            };
          }),
          saveDialog: saveDialogMock,
          reopenFile: vi.fn(async () => ({
            ok: true,
            rootId: asRootId('root-reopen'),
            rootPath: '/tmp',
            fileRelativePath: asRelativePath('legacy.txt'),
          })),
          revokeRoot: revokeRootMock,
          writeDocument: vi.fn(
            async (
              rootId: string,
              rel: string,
              nextContent: string,
              expectedHash: string | null
            ) => {
              const targetKey = diskFiles.has(keyFor(rootId, rel)) ? keyFor(rootId, rel) : 'default';
              const existing = diskFiles.get(targetKey);
              const actualHash = existing ? await computeBytesHash(existing) : null;
              if (expectedHash !== actualHash) {
                return { status: 'conflict' as const, actualHash };
              }
              const encoded = new TextEncoder().encode(nextContent);
              diskFiles.set(targetKey, encoded);
              return {
                status: 'saved' as const,
                hash: await computeBytesHash(encoded),
              };
            }
          ),
        },
      },
    });
  });

  afterEach(() => {
    useEditorStore.setState(initialEditor, true);
    useSessionStore.setState(initialSession, true);
    useSettingsStore.setState(initialSettings, true);
    useSaveConflictStore.setState(initialConflict, true);
    if (bridge) Object.defineProperty(window, 'lingua', bridge);
    else Reflect.deleteProperty(window, 'lingua');
  });

  it('blocks unconfirmed save on a non-UTF-8 project file, saves after confirmation, and does not re-prompt', async () => {
    const rawHash = await computeBytesHash(LATIN1_CAFE_BYTES);
    const decodedTextHash = await computeContentHash(
      new TextDecoder('utf-8').decode(LATIN1_CAFE_BYTES)
    );
    expect(rawHash).not.toBe(decodedTextHash);

    await useEditorStore
      .getState()
      .openFile(asRootId('root-proj'), asRelativePath('legacy.txt'), 'legacy.txt', 'plaintext');

    const opened = useEditorStore.getState().tabs[0]!;
    expect(opened.diskHash).toBe(rawHash);
    expect(opened.lossyUtf8Count).toBe(1);

    useEditorStore.getState().updateContent(opened.id, 'café\n');
    await expect(useEditorStore.getState().saveTabById(opened.id)).resolves.toBe(false);
    expect(getDiskBytes()).toEqual(LATIN1_CAFE_BYTES);
    const prompt = useSaveConflictStore.getState().lossySave;
    expect(prompt).toMatchObject({ tabId: opened.id, lossyUtf8Count: 1, isSaveAs: false });

    const { unmount } = render(<FileLossySaveDialog prompt={prompt!} />);
    fireEvent.click(screen.getByTestId('file-lossy-save-dialog-confirm'));

    await vi.waitFor(() => {
      expect(useSaveConflictStore.getState().lossySave).toBeNull();
      expect(new TextDecoder('utf-8').decode(getDiskBytes())).toBe('café\n');
    });
    unmount();

    const saved = useEditorStore.getState().tabs[0]!;
    expect(saved.lossyUtf8Count).toBeUndefined();
    expect(saved.isDirty).toBe(false);
    expect(useSaveConflictStore.getState().conflict).toBeNull();

    // Subsequent edit and save succeeds immediately without prompting again.
    useEditorStore.getState().updateContent(saved.id, 'café again\n');
    await expect(useEditorStore.getState().saveTabById(saved.id)).resolves.toBe(true);
    expect(useSaveConflictStore.getState().lossySave).toBeNull();
    expect(new TextDecoder('utf-8').decode(getDiskBytes())).toBe('café again\n');
  });

  it('cancels lossy save via Cancel or Escape without touching disk and revokes minted Save As root', async () => {
    await useEditorStore.getState().openFileFromDisk();
    const picked = useEditorStore.getState().tabs[0]!;
    expect(picked.lossyUtf8Count).toBe(1);

    await expect(useEditorStore.getState().saveTabById(picked.id)).resolves.toBe(false);
    const prompt = useSaveConflictStore.getState().lossySave!;
    const { unmount } = render(<FileLossySaveDialog prompt={prompt} />);
    expect(document.activeElement).toBe(screen.getByTestId('file-lossy-save-dialog-cancel'));
    fireEvent.keyDown(screen.getByTestId('file-lossy-save-dialog'), { key: 'Escape' });

    expect(useSaveConflictStore.getState().lossySave).toBeNull();
    expect(getDiskBytes()).toEqual(LATIN1_CAFE_BYTES);
    unmount();

    // Save As over the tab's own original file prompts with isSaveAs=true, hides alternative, and revokes minted root on Cancel.
    saveDialogMock.mockResolvedValueOnce({
      canceled: false,
      rootId: asRootId('root-saveas-own'),
      rootPath: '/tmp',
      fileRelativePath: asRelativePath('legacy.txt'),
    });
    await expect(useEditorStore.getState().saveTabById(picked.id, true)).resolves.toBe(false);
    const saveAsPrompt = useSaveConflictStore.getState().lossySave!;
    expect(saveAsPrompt.isSaveAs).toBe(true);
    expect(saveAsPrompt.mintedRootId).toBe('root-saveas-own');

    render(<FileLossySaveDialog prompt={saveAsPrompt} />);
    expect(screen.queryByTestId('file-lossy-save-dialog-alternative')).toBeNull();
    fireEvent.click(screen.getByTestId('file-lossy-save-dialog-cancel'));
    expect(revokeRootMock).toHaveBeenCalledWith('root-saveas-own');
    expect(getDiskBytes()).toEqual(LATIN1_CAFE_BYTES);
  });

  it('supports Save as copy onto a new file and does not prompt when saving a valid UTF-8 tab over an unrelated Latin-1 file', async () => {
    await useEditorStore
      .getState()
      .openFile(asRootId('root-proj'), asRelativePath('legacy.txt'), 'legacy.txt', 'plaintext');
    const lossyTab = useEditorStore.getState().tabs[0]!;
    useEditorStore.getState().updateContent(lossyTab.id, 'café copy\n');

    await expect(useEditorStore.getState().saveTabById(lossyTab.id)).resolves.toBe(false);
    const prompt = useSaveConflictStore.getState().lossySave!;

    saveDialogMock.mockResolvedValueOnce({
      canceled: false,
      rootId: asRootId('root-copy'),
      rootPath: '/tmp',
      fileRelativePath: asRelativePath('copy.txt'),
    });
    diskFiles.set(keyFor('root-copy', 'copy.txt'), new Uint8Array());
    diskFiles.delete(keyFor('root-copy', 'copy.txt'));
    window.lingua.fs.readBytes = vi.fn(async (rootId: string, rel: string) => {
      if (rootId === 'root-copy') throw new Error('ENOENT');
      return (diskFiles.get(keyFor(rootId, rel)) ?? getDiskBytes()).slice();
    });
    window.lingua.fs.read = vi.fn(async (rootId: string, rel: string) => {
      if (rootId === 'root-copy') throw new Error('ENOENT');
      return new TextDecoder('utf-8').decode(diskFiles.get(keyFor(rootId, rel)) ?? getDiskBytes());
    });
    window.lingua.fs.writeDocument = vi.fn(
      async (rootId: string, rel: string, nextContent: string, expectedHash: string | null) => {
        const k = keyFor(rootId, rel);
        const existing = diskFiles.get(k);
        const actualHash = existing ? await computeBytesHash(existing) : null;
        if (expectedHash !== actualHash) return { status: 'conflict' as const, actualHash };
        const encoded = new TextEncoder().encode(nextContent);
        diskFiles.set(k, encoded);
        return { status: 'saved' as const, hash: await computeBytesHash(encoded) };
      }
    );

    render(<FileLossySaveDialog prompt={prompt} />);
    fireEvent.click(screen.getByTestId('file-lossy-save-dialog-alternative'));

    await vi.waitFor(() => {
      expect(diskFiles.has(keyFor('root-copy', 'copy.txt'))).toBe(true);
    });
    expect(new TextDecoder('utf-8').decode(diskFiles.get(keyFor('root-copy', 'copy.txt'))!)).toBe(
      'café copy\n'
    );
    expect(getDiskBytes()).toEqual(LATIN1_CAFE_BYTES);

    // Save As over an existing non-UTF-8 file must prompt FileLossySaveDialog and wait for confirmation.
    diskFiles.set(keyFor('root-unrelated', 'other.txt'), LATIN1_CAFE_BYTES.slice());
    useEditorStore.setState(state => ({
      tabs: [
        ...state.tabs,
        {
          id: 'utf8-tab',
          name: 'fresh.txt',
          language: 'plaintext',
          content: 'clean utf8\n',
          isDirty: true,
        },
      ],
      activeTabId: 'utf8-tab',
    }));
    saveDialogMock.mockResolvedValueOnce({
      canceled: false,
      rootId: asRootId('root-unrelated'),
      rootPath: '/other',
      fileRelativePath: asRelativePath('other.txt'),
    });
    await expect(useEditorStore.getState().saveTabById('utf8-tab', true)).resolves.toBe(false);
    const otherPrompt = useSaveConflictStore.getState().lossySave;
    expect(otherPrompt).toMatchObject({
      tabId: 'utf8-tab',
      filePath: '/other/other.txt',
      lossyUtf8Count: 1,
      isSaveAs: true,
    });
    expect(diskFiles.get(keyFor('root-unrelated', 'other.txt'))).toEqual(LATIN1_CAFE_BYTES);
    useSaveConflictStore.getState().closeLossySave(false);
    await expect(
      useEditorStore.getState().saveTabById('utf8-tab', false, {
        confirmLossyUtf8: true,
        expectedHashOverride: otherPrompt!.expectedHash,
        targetOverride: {
          rootId: otherPrompt!.rootId,
          relativePath: otherPrompt!.relativePath,
          filePath: otherPrompt!.filePath,
          mintedRootId: otherPrompt!.mintedRootId,
        },
      })
    ).resolves.toBe(true);
    expect(
      new TextDecoder('utf-8').decode(diskFiles.get(keyFor('root-unrelated', 'other.txt'))!)
    ).toBe('clean utf8\n');
  });

  it('queues multiple lossy save prompts in FileSaveConflictHost and guards closed/rebound tabs', async () => {
    diskFiles.set(keyFor('root-proj', 'a.txt'), LATIN1_CAFE_BYTES.slice());
    diskFiles.set(keyFor('root-proj', 'b.txt'), LATIN1_CAFE_BYTES.slice());
    await useEditorStore
      .getState()
      .openFile(asRootId('root-proj'), asRelativePath('a.txt'), 'a.txt', 'plaintext');
    await useEditorStore
      .getState()
      .openFile(asRootId('root-proj'), asRelativePath('b.txt'), 'b.txt', 'plaintext');
    const [tabA, tabB] = useEditorStore.getState().tabs;

    await expect(useEditorStore.getState().saveTabById(tabA!.id)).resolves.toBe(false);
    await expect(useEditorStore.getState().saveTabById(tabB!.id)).resolves.toBe(false);
    expect(useSaveConflictStore.getState().lossyQueue).toHaveLength(2);

    render(<FileSaveConflictHost />);
    await screen.findByTestId('file-lossy-save-dialog');
    expect(screen.getByTestId('file-lossy-save-dialog').textContent).toContain('a.txt');

    // Close tabA before confirming: confirming must not write a.txt and should advance to b.txt.
    useEditorStore.getState().removeTab(tabA!.id);
    fireEvent.click(screen.getByTestId('file-lossy-save-dialog-confirm'));

    await vi.waitFor(() => {
      expect(screen.getByTestId('file-lossy-save-dialog').textContent).toContain('b.txt');
    });
    expect(diskFiles.get(keyFor('root-proj', 'a.txt'))).toEqual(LATIN1_CAFE_BYTES);
    expect(document.activeElement).toBe(screen.getByTestId('file-lossy-save-dialog-cancel'));

    fireEvent.click(screen.getByTestId('file-lossy-save-dialog-confirm'));
    await vi.waitFor(() => {
      expect(useSaveConflictStore.getState().lossySave).toBeNull();
    });
    expect(new TextDecoder('utf-8').decode(diskFiles.get(keyFor('root-proj', 'b.txt'))!)).toBe(
      'caf\uFFFD\n'
    );
  });

  it('blocks closeTab Save and saveTabsBeforeQuit on a dirty lossy tab and clears lossyUtf8Count on renameTab', async () => {
    await useEditorStore
      .getState()
      .openFile(asRootId('root-proj'), asRelativePath('legacy.txt'), 'legacy.txt', 'plaintext');
    const tab = useEditorStore.getState().tabs[0]!;
    useEditorStore.getState().updateContent(tab.id, 'edited\n');

    await expect(useEditorStore.getState().closeTab(tab.id)).resolves.toBe(false);
    expect(useEditorStore.getState().tabs).toHaveLength(1);
    expect(getDiskBytes()).toEqual(LATIN1_CAFE_BYTES);

    useSaveConflictStore.getState().closeLossySave(true);
    await expect(saveTabsBeforeQuit([tab.id])).resolves.toBe(false);
    expect(getDiskBytes()).toEqual(LATIN1_CAFE_BYTES);

    useEditorStore.getState().renameTab(tab.id, 'renamed.txt');
    expect(useEditorStore.getState().tabs[0]?.lossyUtf8Count).toBeUndefined();
  });

  it('preserves lossyUtf8Count on session restore (clean and dirty) and blocks unconfirmed save', async () => {
    useSessionStore.setState({
      savedTabs: [
        {
          name: 'legacy.txt',
          language: 'plaintext',
          content: '',
          filePath: '/tmp/legacy.txt',
          dirtyContent: 'dirty draft\n',
          diskHash: await computeBytesHash(LATIN1_CAFE_BYTES),
        },
      ],
      savedActiveIndex: 0,
    });
    await useSessionStore.getState().restoreSession();

    const restored = useEditorStore.getState().tabs[0]!;
    expect(restored.isDirty).toBe(true);
    expect(restored.lossyUtf8Count).toBe(1);
    expect(restored.diskHash).toBe(await computeBytesHash(LATIN1_CAFE_BYTES));

    await expect(useEditorStore.getState().saveTabById(restored.id)).resolves.toBe(false);
    expect(getDiskBytes()).toEqual(LATIN1_CAFE_BYTES);
    expect(useSaveConflictStore.getState().lossySave?.tabId).toBe(restored.id);

    await expect(
      useEditorStore.getState().saveTabById(restored.id, false, { confirmLossyUtf8: true })
    ).resolves.toBe(true);
    expect(useSaveConflictStore.getState().conflict).toBeNull();
    expect(new TextDecoder('utf-8').decode(getDiskBytes())).toBe('dirty draft\n');
  });

  it('preserves lossy state across conflict Reload, avoids Overwrite loop, and detects re-encoding on watch reload', async () => {
    await useEditorStore
      .getState()
      .openFile(asRootId('root-proj'), asRelativePath('legacy.txt'), 'legacy.txt', 'plaintext');
    const tab = useEditorStore.getState().tabs[0]!;

    // External writer modifies the file with new non-UTF-8 Latin-1 bytes.
    setDiskBytes(EXTERNAL_LATIN1_BYTES);
    const externalRawHash = await computeBytesHash(EXTERNAL_LATIN1_BYTES);

    useEditorStore.getState().updateContent(tab.id, 'local edit\n');
    // Confirming lossy save hits the real disk conflict instead of silently overwriting.
    await expect(
      useEditorStore.getState().saveTabById(tab.id, false, { confirmLossyUtf8: true })
    ).resolves.toBe(false);

    const conflict = useSaveConflictStore.getState().conflict;
    expect(conflict).not.toBeNull();
    expect(conflict?.actualHash).toBe(externalRawHash);
    expect(conflict?.lossyUtf8Count).toBe(1);

    const { unmount } = render(<FileSaveConflictDialog conflict={conflict!} />);
    fireEvent.click(screen.getByTestId('file-save-conflict-reload'));

    await vi.waitFor(() => {
      expect(useSaveConflictStore.getState().conflict).toBeNull();
    });
    unmount();

    const reloaded = useEditorStore.getState().tabs[0]!;
    expect(reloaded.diskHash).toBe(externalRawHash);
    expect(reloaded.lossyUtf8Count).toBe(1);

    // External tool re-encodes 0xE9 -> UTF-8 U+FFFD with identical decoded text ("caf\uFFFD\n"): watch reload detects it and clears lossyUtf8Count.
    setDiskBytes(LATIN1_CAFE_BYTES);
    await expect(reloadTabFromDisk(reloaded.id)).resolves.toBe(true);
    expect(useEditorStore.getState().tabs[0]?.lossyUtf8Count).toBe(1);

    setDiskBytes(UTF8_FFFD_CAFE_BYTES);
    await expect(reloadTabFromDisk(reloaded.id)).resolves.toBe(true);
    expect(useEditorStore.getState().tabs[0]?.lossyUtf8Count).toBeUndefined();

    // Now simulate Overwrite from FileSaveConflictDialog on a lossy tab: must NOT loop back to FileLossySaveDialog.
    setDiskBytes(LATIN1_CAFE_BYTES);
    await expect(reloadTabFromDisk(reloaded.id)).resolves.toBe(true);
    setDiskBytes(EXTERNAL_LATIN1_BYTES);
    useEditorStore.getState().updateContent(reloaded.id, 'overwrite win\n');
    await expect(
      useEditorStore.getState().saveTabById(reloaded.id, false, { confirmLossyUtf8: true })
    ).resolves.toBe(false);
    const conflict2 = useSaveConflictStore.getState().conflict!;
    render(<FileSaveConflictDialog conflict={conflict2} />);
    fireEvent.click(screen.getByTestId('file-save-conflict-overwrite'));

    await vi.waitFor(() => {
      expect(new TextDecoder('utf-8').decode(getDiskBytes())).toBe('overwrite win\n');
    });
    expect(useSaveConflictStore.getState().lossySave).toBeNull();
    expect(useSaveConflictStore.getState().conflict).toBeNull();
  });

  it('saves valid UTF-8 files with BOM or genuine U+FFFD immediately without prompting', async () => {
    for (const [name, bytes] of [
      ['bom.txt', UTF8_BOM_CAFE_BYTES],
      ['fffd.txt', UTF8_FFFD_CAFE_BYTES],
    ] as const) {
      useEditorStore.setState({ tabs: [], activeTabId: null });
      setDiskBytes(bytes);
      await useEditorStore
        .getState()
        .openFile(asRootId('root-proj'), asRelativePath(name), name, 'plaintext');
      const tab = useEditorStore.getState().tabs[0]!;
      expect(tab.lossyUtf8Count).toBeUndefined();

      useEditorStore.getState().updateContent(tab.id, `${tab.content}more\n`);
      await expect(useEditorStore.getState().saveTabById(tab.id)).resolves.toBe(true);
      expect(useSaveConflictStore.getState().lossySave).toBeNull();
    }
  });

  it('hashes cross-realm ArrayBuffer instances accurately instead of collapsing to empty SHA-256', async () => {
    const crossRealmBuffer = vm.runInNewContext(
      'new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a]).buffer'
    ) as ArrayBuffer;
    expect(crossRealmBuffer instanceof ArrayBuffer).toBe(false);
    expect(await computeBytesHash(crossRealmBuffer)).toBe(
      await computeBytesHash(LATIN1_CAFE_BYTES)
    );
  });

  it('falls back to fs.read when a partial fs override leaves readBytes rejecting for synthetic roots', async () => {
    window.lingua.fs.readBytes = vi.fn(async () => {
      throw new Error('Unknown capability rootId');
    });
    window.lingua.fs.read = vi.fn(
      async () => 'export const sum = (a: number, b: number) => a + b;\n'
    );

    await useEditorStore
      .getState()
      .openFile(asRootId('synthetic-e2e'), asRelativePath('src/math.ts'), 'math.ts', 'typescript');

    const tab = useEditorStore.getState().tabs[0];
    expect(tab?.content).toContain('export const sum');
    expect(tab?.lossyUtf8Count).toBeUndefined();
    expect(tab?.diskHash).toBe(
      await computeContentHash('export const sum = (a: number, b: number) => a + b;\n')
    );
  });

  it('prompts FileLossySaveDialog on Save As over a non-UTF-8 file across path variants, edits, renameTab, or different targets', async () => {
    diskFiles.set(keyFor('root-proj', 'legacy.txt'), LATIN1_CAFE_BYTES.slice());
    await useEditorStore
      .getState()
      .openFile(asRootId('root-proj'), asRelativePath('legacy.txt'), 'legacy.txt', 'plaintext');
    useEditorStore.setState((state) => ({
      tabs: state.tabs.map((t) => ({ ...t, filePath: '/proj/legacy.txt' })),
    }));
    const tab = useEditorStore.getState().tabs[0]!;

    // (a) Web/path-variant Save As onto the same file after an external non-UTF-8 edit.
    diskFiles.set(keyFor('root-saveas-same', 'legacy.txt'), EXTERNAL_LATIN1_BYTES.slice());
    saveDialogMock.mockResolvedValueOnce({
      canceled: false,
      rootId: asRootId('root-saveas-same'),
      rootPath: '/',
      fileRelativePath: asRelativePath('legacy.txt'),
    });
    await expect(useEditorStore.getState().saveTabById(tab.id, true)).resolves.toBe(false);
    expect(useSaveConflictStore.getState().lossySave).toMatchObject({
      tabId: tab.id,
      filePath: '/legacy.txt',
      lossyUtf8Count: 1,
      isSaveAs: true,
    });
    expect(diskFiles.get(keyFor('root-saveas-same', 'legacy.txt'))).toEqual(EXTERNAL_LATIN1_BYTES);
    useSaveConflictStore.getState().closeLossySave(true);

    // (b) Save As from a lossy tab onto a different existing non-UTF-8 file.
    diskFiles.set(keyFor('root-other', 'other.txt'), EXTERNAL_LATIN1_BYTES.slice());
    saveDialogMock.mockResolvedValueOnce({
      canceled: false,
      rootId: asRootId('root-other'),
      rootPath: '/other',
      fileRelativePath: asRelativePath('other.txt'),
    });
    await expect(useEditorStore.getState().saveTabById(tab.id, true)).resolves.toBe(false);
    expect(useSaveConflictStore.getState().lossySave).toMatchObject({
      tabId: tab.id,
      filePath: '/other/other.txt',
      lossyUtf8Count: 1,
      isSaveAs: true,
    });
    expect(diskFiles.get(keyFor('root-other', 'other.txt'))).toEqual(EXTERNAL_LATIN1_BYTES);
    useSaveConflictStore.getState().closeLossySave(true);

    // (c) After renameTab strips lossyUtf8Count/filePath/diskHash, Save picking a non-UTF-8 file still prompts.
    useEditorStore.getState().renameTab(tab.id, 'renamed.txt');
    saveDialogMock.mockResolvedValueOnce({
      canceled: false,
      rootId: asRootId('root-other'),
      rootPath: '/other',
      fileRelativePath: asRelativePath('other.txt'),
    });
    await expect(useEditorStore.getState().saveTabById(tab.id)).resolves.toBe(false);
    expect(useSaveConflictStore.getState().lossySave).toMatchObject({
      tabId: tab.id,
      filePath: '/other/other.txt',
      lossyUtf8Count: 1,
      isSaveAs: true,
    });
    expect(diskFiles.get(keyFor('root-other', 'other.txt'))).toEqual(EXTERNAL_LATIN1_BYTES);
  });
});
