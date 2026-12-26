import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeBytesHash } from '@/../shared/contentHash';
import { asRelativePath, asRootId } from '@/../shared/fs/brandedIds';
import { serializeNotebookDocument } from '@/../shared/notebookDocument';
import type { NotebookV1 } from '@/../shared/notebook';
import { decodeUtf8Bytes } from '@/../shared/utf8';
import { applyNotebookReloadCandidate } from '@/hooks/notebookDocumentExternalReload';
import {
  clearReloadBatchState,
  createReloadBatchState,
  reloadTabFromDisk,
  scheduleReloadNotice,
} from '@/hooks/projectWatchReload';
import { useEditorStore } from '@/stores/editorStore';
import { useLicenseStore } from '@/stores/licenseStore';
import { notebookDocumentSnapshot } from '@/stores/notebookDocumentPersistence';
import { restoreNotebookDocument } from '@/stores/notebookDocumentRecovery';
import { persistNotebookDocument } from '@/stores/notebookDocumentWrite';
import { resetNotebookStoreForTests, useNotebookStore } from '@/stores/notebookStore';
import { useUIStore } from '@/stores/uiStore';
import type { FileTab } from '@/types/editor';

const validNotebook: NotebookV1 = {
  version: 1,
  id: 'nb-1',
  title: 'Notes',
  cells: [{ kind: 'code', id: 'c1', language: 'javascript', source: 'const x = 1;', outputs: [] }],
};
const validNotebookJson = serializeNotebookDocument(validNotebook);
// Replace "1" with invalid Latin-1 byte 0xe9 inside JSON string so lenient decode still parses as valid JSON.
const latin1NotebookBytes = (() => {
  const bytes = new TextEncoder().encode(validNotebookJson);
  const idx = validNotebookJson.indexOf('const x = 1;');
  bytes[idx + 10] = 0xe9;
  return bytes;
})();

describe('non-UTF-8 notebook (.linguanb) protection', () => {
  const initialEditor = useEditorStore.getState();
  const initialLicense = useLicenseStore.getState();
  const initialUI = useUIStore.getState();
  const bridge = Object.getOwnPropertyDescriptor(window, 'lingua');
  let revokeRoot: ReturnType<typeof vi.fn>;
  let writeDocument: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    resetNotebookStoreForTests();
    useEditorStore.setState({ tabs: [], activeTabId: null });
    useLicenseStore.setState({
      status: {
        kind: 'active',
        verification: {
          ok: true,
          state: 'active',
          payload: {
            v: 1,
            tier: 'pro_lifetime',
            sub: 'test@example.com',
            iat: 0,
            exp: null,
            updatesIncludedUntil: null,
            jti: 'test-jti',
          },
          supportWindowEndsAt: Number.POSITIVE_INFINITY,
        },
      },
    });
    useUIStore.setState({ statusNotice: null });
    revokeRoot = vi.fn().mockResolvedValue(true);
    writeDocument = vi.fn();

    Object.defineProperty(window, 'lingua', {
      configurable: true,
      writable: true,
      value: {
        platform: 'darwin',
        fs: {
          read: vi.fn(async () => new TextDecoder('utf-8').decode(latin1NotebookBytes)),
          readBytes: vi.fn(async () => latin1NotebookBytes.slice()),
          stat: vi.fn(async () => ({
            size: latin1NotebookBytes.byteLength,
            isFile: true,
            isDirectory: false,
            mtime: '',
            ctime: '',
          })),
          selectFile: vi.fn(async () => {
            const { text, lossyCount } = decodeUtf8Bytes(latin1NotebookBytes);
            return {
              canceled: false,
              rootId: asRootId('root-nb-pick'),
              rootPath: '/tmp',
              fileRelativePath: asRelativePath('latin1.linguanb'),
              fileName: 'latin1.linguanb',
              content: text,
              diskHash: await computeBytesHash(latin1NotebookBytes),
              lossyUtf8Count: lossyCount,
            };
          }),
          saveDialog: vi.fn(async () => ({
            canceled: false,
            rootId: asRootId('root-nb-saveas'),
            rootPath: '/tmp',
            fileRelativePath: asRelativePath('target.linguanb'),
          })),
          revokeRoot,
          writeDocument,
        },
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    resetNotebookStoreForTests();
    useEditorStore.setState(initialEditor, true);
    useLicenseStore.setState(initialLicense, true);
    useUIStore.setState(initialUI, true);
    if (bridge) Object.defineProperty(window, 'lingua', bridge);
    else Reflect.deleteProperty(window, 'lingua');
  });

  it('rejects non-UTF-8 notebooks in openFile and openFileFromDisk (revoking picked root)', async () => {
    await useEditorStore
      .getState()
      .openFile(
        asRootId('root-proj'),
        asRelativePath('latin1.linguanb'),
        'latin1.linguanb',
        'javascript'
      );
    expect(useEditorStore.getState().tabs).toHaveLength(0);
    expect(useUIStore.getState().statusNotice?.messageKey).toBe('notebook.document.invalid');

    useUIStore.setState({ statusNotice: null });
    await useEditorStore.getState().openFileFromDisk();
    expect(useEditorStore.getState().tabs).toHaveLength(0);
    expect(revokeRoot).toHaveBeenCalledWith('root-nb-pick');
    expect(useUIStore.getState().statusNotice?.messageKey).toBe('notebook.document.invalid');
  });

  it('rejects Save As onto a non-UTF-8 notebook target and revokes the minted root', async () => {
    const tab: FileTab = {
      id: 'nb-tab',
      name: 'notes.linguanb',
      language: 'javascript',
      kind: 'notebook',
      content: validNotebookJson,
      isDirty: true,
    };

    const result = await persistNotebookDocument(tab, true, () => true, validNotebookJson);
    expect(result).toBeNull();
    expect(writeDocument).not.toHaveBeenCalled();
    expect(revokeRoot).toHaveBeenCalledWith('root-nb-saveas');
    expect(useUIStore.getState().statusNotice?.messageKey).toBe('notebook.document.invalid');
  });

  it('rejects non-UTF-8 notebooks in restoreNotebookDocument without adopting a baseline hash', async () => {
    const recovered = await restoreNotebookDocument(
      'nb-restore',
      {
        filePath: '/tmp/latin1.linguanb',
        content: validNotebookJson,
        notebookDocumentHash: 'old-hash',
      },
      true,
      decodeUtf8Bytes(latin1NotebookBytes).text,
      await computeBytesHash(latin1NotebookBytes),
      true
    );
    expect(recovered).toEqual({ content: validNotebookJson, notebookDocumentHash: null });
    expect(useUIStore.getState().statusNotice?.messageKey).toBe('notebook.document.invalid');
  });

  it('keeps passive watch silent on non-UTF-8 notebook changes, warns on explicit reload, and aborts apply on lossy disk bytes', async () => {
    useNotebookStore.getState().installImportedNotebook('nb-watch', validNotebook);
    const baseline = notebookDocumentSnapshot('nb-watch')!;
    const tab: FileTab = {
      id: 'nb-watch',
      name: 'notes.linguanb',
      language: 'javascript',
      kind: 'notebook',
      content: baseline,
      rootId: 'root-proj',
      relativePath: 'notes.linguanb',
      isDirty: false,
    };
    useEditorStore.setState({ tabs: [tab], activeTabId: tab.id });

    // Passive watch stays silent when disk bytes are non-UTF-8.
    vi.useFakeTimers();
    const batchRef = { current: createReloadBatchState() };
    scheduleReloadNotice(
      {
        watchId: 'w1' as never,
        rootId: asRootId('root-proj'),
        eventType: 'change',
        filename: 'notes.linguanb',
        relativePath: asRelativePath('notes.linguanb'),
      },
      batchRef
    );
    await vi.advanceTimersByTimeAsync(600);
    clearReloadBatchState(batchRef.current);
    vi.useRealTimers();
    expect(useUIStore.getState().statusNotice).toBeNull();

    // Explicit reload surfaces invalid notice and returns false.
    await expect(reloadTabFromDisk(tab.id)).resolves.toBe(false);
    expect(useUIStore.getState().statusNotice?.messageKey).toBe('notebook.document.invalid');

    // applyNotebookReloadCandidate aborts if disk turns lossy before applying.
    const applied = await applyNotebookReloadCandidate(
      tab,
      {
        tabId: tab.id,
        tabName: tab.name,
        diskSnapshot: decodeUtf8Bytes(latin1NotebookBytes).text,
        isDirty: false,
        notebookSnapshot: baseline,
        rootId: 'root-proj',
        relativePath: 'notes.linguanb',
      },
      () => true
    );
    expect(applied).toBe(false);
  });
});
