import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { computeBytesHash, computeContentHash } from '@/../shared/contentHash';
import { asRelativePath, asRootId } from '@/../shared/fs/brandedIds';
import { FileSaveConflictDialog } from '@/components/Editor/FileSaveConflictDialog';
import { reloadTabFromDisk } from '@/hooks/projectWatchReload';
import { useEditorStore } from '@/stores/editorStore';
import { useSaveConflictStore } from '@/stores/saveConflictStore';
import { useSessionStore } from '@/stores/sessionStore';
import { useSettingsStore } from '@/stores/settingsStore';

// ISO-8859-1 "café\n" (0xe9 is invalid standalone UTF-8 and decodes to U+FFFD).
const LATIN1_CAFE_BYTES = new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a]);
const EXTERNAL_LATIN1_BYTES = new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x21, 0x0a]);

describe('non-UTF-8 file open, restore, and first-save hash parity', () => {
  const initialEditor = useEditorStore.getState();
  const initialSession = useSessionStore.getState();
  const initialSettings = useSettingsStore.getState();
  const initialConflict = useSaveConflictStore.getState();

  const bridge = Object.getOwnPropertyDescriptor(window, 'lingua');
  let diskBytes: Uint8Array;

  beforeEach(() => {
    diskBytes = LATIN1_CAFE_BYTES.slice();
    useEditorStore.setState({ tabs: [], activeTabId: null });
    useSessionStore.setState({ savedTabs: [], savedActiveIndex: -1 });
    useSettingsStore.setState({ formatOnSave: false });
    useSaveConflictStore.setState({ conflict: null, queue: [] });

    Object.defineProperty(window, 'lingua', {
      configurable: true,
      writable: true,
      value: {
        platform: 'darwin',
        fs: {
          read: vi.fn(async () => new TextDecoder('utf-8').decode(diskBytes)),
          readBytes: vi.fn(async () => diskBytes.slice()),
          selectFile: vi.fn(async () => ({
            canceled: false,
            rootId: asRootId('root-single'),
            rootPath: '/tmp',
            fileRelativePath: asRelativePath('legacy.txt'),
            fileName: 'legacy.txt',
            content: new TextDecoder('utf-8').decode(diskBytes),
            diskHash: await computeBytesHash(diskBytes),
          })),
          reopenFile: vi.fn(async () => ({
            ok: true,
            rootId: asRootId('root-reopen'),
            rootPath: '/tmp',
            fileRelativePath: asRelativePath('legacy.txt'),
          })),
          revokeRoot: vi.fn().mockResolvedValue(true),
          // Mirrors main's writeAtomicDocument: hashes raw on-disk bytes, never decoded text.
          writeDocument: vi.fn(
            async (
              _rootId: string,
              _rel: string,
              nextContent: string,
              expectedHash: string | null
            ) => {
              const actualHash = await computeBytesHash(diskBytes);
              if (expectedHash !== actualHash) {
                return { status: 'conflict' as const, actualHash };
              }
              diskBytes = new TextEncoder().encode(nextContent);
              return {
                status: 'saved' as const,
                hash: await computeBytesHash(diskBytes),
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

  it('saves a non-UTF-8 project file opened via openFile without a false conflict', async () => {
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

    useEditorStore.getState().updateContent(opened.id, 'café\n');
    await expect(useEditorStore.getState().saveTabById(opened.id)).resolves.toBe(true);
    expect(useSaveConflictStore.getState().conflict).toBeNull();
    expect(new TextDecoder('utf-8').decode(diskBytes)).toBe('café\n');
  });

  it('saves a non-UTF-8 file picked via openFileFromDisk and restored via restoreSession without a false conflict', async () => {
    await useEditorStore.getState().openFileFromDisk();
    const picked = useEditorStore.getState().tabs[0]!;
    expect(picked.diskHash).toBe(await computeBytesHash(LATIN1_CAFE_BYTES));

    // Also verify session restore re-hashes raw bytes before saving.
    useEditorStore.setState({ tabs: [], activeTabId: null });
    useSessionStore.setState({
      savedTabs: [
        {
          name: 'legacy.txt',
          language: 'plaintext',
          content: '',
          filePath: '/tmp/legacy.txt',
        },
      ],
      savedActiveIndex: 0,
    });
    await useSessionStore.getState().restoreSession();

    const restored = useEditorStore.getState().tabs[0]!;
    expect(restored.diskHash).toBe(await computeBytesHash(LATIN1_CAFE_BYTES));
    useEditorStore.getState().updateContent(restored.id, 'café fixed\n');
    await expect(useEditorStore.getState().saveTabById(restored.id)).resolves.toBe(true);
    expect(useSaveConflictStore.getState().conflict).toBeNull();
  });

  it('detects a real external non-UTF-8 modification and preserves actualHash on Reload from disk', async () => {
    await useEditorStore
      .getState()
      .openFile(asRootId('root-proj'), asRelativePath('legacy.txt'), 'legacy.txt', 'plaintext');
    const tab = useEditorStore.getState().tabs[0]!;

    // External writer modifies the file with new non-UTF-8 Latin-1 bytes.
    diskBytes = EXTERNAL_LATIN1_BYTES.slice();
    const externalRawHash = await computeBytesHash(EXTERNAL_LATIN1_BYTES);

    useEditorStore.getState().updateContent(tab.id, 'local edit\n');
    await expect(useEditorStore.getState().saveTabById(tab.id)).resolves.toBe(false);

    const conflict = useSaveConflictStore.getState().conflict;
    expect(conflict).not.toBeNull();
    expect(conflict?.actualHash).toBe(externalRawHash);

    render(<FileSaveConflictDialog conflict={conflict!} />);
    fireEvent.click(screen.getByTestId('file-save-conflict-reload'));

    await vi.waitFor(() => {
      expect(useSaveConflictStore.getState().conflict).toBeNull();
    });
    const reloaded = useEditorStore.getState().tabs[0]!;
    expect(reloaded.diskHash).toBe(externalRawHash);

    // Editing and saving after Reload from disk succeeds with no second false conflict.
    useEditorStore.getState().updateContent(reloaded.id, 'café merged!\n');
    await expect(useEditorStore.getState().saveTabById(reloaded.id)).resolves.toBe(true);
    expect(useSaveConflictStore.getState().conflict).toBeNull();
  });

  it('keeps raw-byte diskHash parity across projectWatchReload reloadTabFromDisk on non-UTF-8 files', async () => {
    await useEditorStore
      .getState()
      .openFile(asRootId('root-proj'), asRelativePath('legacy.txt'), 'legacy.txt', 'plaintext');
    const tab = useEditorStore.getState().tabs[0]!;

    diskBytes = EXTERNAL_LATIN1_BYTES.slice();
    const externalRawHash = await computeBytesHash(EXTERNAL_LATIN1_BYTES);

    await expect(reloadTabFromDisk(tab.id)).resolves.toBe(true);
    const reloaded = useEditorStore.getState().tabs[0]!;
    expect(reloaded.diskHash).toBe(externalRawHash);

    useEditorStore.getState().updateContent(reloaded.id, 'café after watch reload\n');
    await expect(useEditorStore.getState().saveTabById(reloaded.id)).resolves.toBe(true);
    expect(useSaveConflictStore.getState().conflict).toBeNull();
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
    window.lingua.fs.read = vi.fn(async () => 'export const sum = (a: number, b: number) => a + b;\n');

    await useEditorStore
      .getState()
      .openFile(asRootId('synthetic-e2e'), asRelativePath('src/math.ts'), 'math.ts', 'typescript');

    const tab = useEditorStore.getState().tabs[0];
    expect(tab?.content).toContain('export const sum');
    expect(tab?.diskHash).toBe(
      await computeContentHash('export const sum = (a: number, b: number) => a + b;\n')
    );
  });
});
