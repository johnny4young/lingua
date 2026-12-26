/**
 * `<ImportPreviewOverlay>` tests.
 *
 * Drives the overlay from the user-event perspective: empty state,
 * paste a valid cURL, confirm, see the new request in the workspace
 * store, ES locale render.
 */

import { StrictMode } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compressToEncodedURIComponent } from 'lz-string';
import i18next from 'i18next';
import { ImportPreviewOverlay } from '../../../src/renderer/components/ImportPreview/ImportPreviewOverlay';
import {
  setPendingImportSource,
  takePendingImportSource,
} from '../../../src/renderer/clipboard/pendingImportSource';
import { emitCommand } from '../../../src/renderer/stores/commandBus';
import { handleUniversalFileDropBatch } from '../../../src/renderer/runtime/universalFileDrop';
import { MAX_IPYNB_SOURCE_BYTES } from '../../../src/shared/importers/ipynbImporter';
import { useLicenseStore } from '../../../src/renderer/stores/licenseStore';
import { useSettingsStore } from '../../../src/renderer/stores/settingsStore';
import { useUIStore } from '../../../src/renderer/stores/uiStore';
import { useWorkspaceToolStore } from '../../../src/renderer/stores/workspaceToolStore';
import {
  useEditorStore,
  HTTP_WORKSPACE_TAB_ID,
} from '../../../src/renderer/stores/editorStore';

function seedProTier() {
  useLicenseStore.setState({
    token: 'test.token',
    status: {
      kind: 'active',
      verification: {
        ok: true,
        state: 'active',
        supportWindowEndsAt: Date.now() + 86_400_000,
        payload: {
          productId: 'lingua-desktop',
          tier: 'pro',
          issuedTo: 'test@example.com',
          issuedAt: new Date().toISOString(),
          supportWindowEndsAt: new Date(Date.now() + 86_400_000).toISOString(),
          entitlements: [],
        },
      },
    },
    lastVerifiedAt: Date.now(),
  });
}

const originalLingua = window.lingua;

function installLegacyImportClipboardGrant() {
  // A stale persisted object can still contain the retired key even though
  // the current SettingsState no longer declares it.
  const legacyState = {
    theme: useSettingsStore.getState().theme,
    importPreviewClipboardOnFocusConsent: 'granted' as const,
  };
  useSettingsStore.setState(legacyState);
}

function installBrunoDirectoryFs(options?: { missingManifest?: boolean }) {
  const files = options?.missingManifest
    ? [{ name: 'request.bru', relativePath: 'request.bru' as RelativePath }]
    : [
        { name: 'bruno.json', relativePath: 'bruno.json' as RelativePath },
        { name: 'list.bru', relativePath: 'users/list.bru' as RelativePath },
      ];
  const fs = {
    selectDirectory: vi.fn().mockResolvedValue({
      canceled: false,
      rootId: 'bruno-root' as RootId,
      rootPath: '/tmp/team-api',
    }),
    listAllFiles: vi.fn().mockResolvedValue(files),
    stat: vi.fn().mockResolvedValue({
      size: 100,
      isDirectory: false,
      isFile: true,
      mtime: '',
      ctime: '',
    }),
    read: vi
      .fn()
      .mockImplementation(async (_root: RootId, path: RelativePath) =>
        path === 'bruno.json'
          ? '{"name":"Team API"}'
          : 'meta {\n name: List users\n}\nget {\n url: https://api.example.com/users\n}\n'
      ),
    revokeRoot: vi.fn().mockResolvedValue(true),
  };
  window.lingua = { platform: 'web', fs } as unknown as LinguaAPI;
  return fs;
}

afterEach(() => {
  window.lingua = originalLingua;
});

beforeEach(() => {
  localStorage.clear();
  useWorkspaceToolStore.setState({
    requests: [],
    activeRequestId: null,
    responsesByRequestId: {},
    isExecutingActive: false,
  });
  // The cURL import now opens a full-screen HTTP
  // tab via the editor store, which enforces the tab budget. Reset
  // the editor tab list so a leaked tab from a prior test can't push
  // a fresh single-tab import past the Free ceiling.
  useEditorStore.setState({ tabs: [], activeTabId: null });
  useUIStore.setState({ activeBottomPanel: 'console', statusNotice: null });
  seedProTier();
  // Reset to EN before each test so a previous ES test doesn't bleed in.
  void i18next.changeLanguage('en');
});

describe('ImportPreviewOverlay', () => {
  it('renders the empty state with the description hint', () => {
    render(<ImportPreviewOverlay onClose={() => {}} />);
    expect(screen.getByTestId('import-preview-overlay')).toBeTruthy();
    expect(screen.getByTestId('import-preview-empty')).toBeTruthy();
    expect(screen.getByTestId('import-preview-empty').textContent).toMatch(
      /Postman/i
    );
    expect(screen.getByTestId('import-preview-empty').textContent).toMatch(
      /Bruno/i
    );
    expect(screen.getByTestId('import-preview-empty').textContent).toMatch(
      /Lingua/i
    );
    expect(screen.getByTestId('import-preview-pick-file').textContent).toMatch(
      /Postman/i
    );
    expect(screen.getByTestId('import-preview-pick-file').textContent).toMatch(
      /Bruno/i
    );
    expect(screen.getByTestId('import-preview-pick-file').textContent).toMatch(
      /\.linguanb/i
    );
    expect(
      screen.getByTestId('import-preview-file-input').className
    ).toContain('hidden');
    // Confirm starts disabled when nothing is parsed yet.
    const confirm = screen.getByTestId('import-preview-confirm') as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
  });

  it('shows the preview band after pasting a valid cURL', async () => {
    const user = userEvent.setup();
    render(<ImportPreviewOverlay onClose={() => {}} />);
    const paste = screen.getByTestId('import-preview-paste') as HTMLTextAreaElement;
    await user.click(paste);
    await user.paste('curl -X GET https://api.example.com/users');
    await waitFor(() => {
      expect(screen.queryByTestId('import-preview-body')).toBeTruthy();
    });
    expect(screen.getByTestId('import-preview-method').textContent).toContain('GET');
  });

  it('previews a Bruno collection selected from a directory', async () => {
    const fs = installBrunoDirectoryFs();
    let closed = false;
    const user = userEvent.setup();
    render(<ImportPreviewOverlay onClose={() => (closed = true)} />);
    await user.click(screen.getByTestId('import-preview-pick-bruno-directory'));
    await waitFor(() => {
      expect(screen.getByText('Team API')).toBeTruthy();
      expect(screen.getByText('users / List users')).toBeTruthy();
    });
    expect(screen.getByTestId('import-preview-confirm').textContent).toMatch(
      /Import 1 request/i
    );
    expect(fs.revokeRoot).toHaveBeenCalledWith('bruno-root');
    await user.click(screen.getByTestId('import-preview-confirm'));
    await waitFor(() => expect(closed).toBe(true));
    expect(useWorkspaceToolStore.getState().requests[0]).toMatchObject({
      name: 'users / List users',
      method: 'GET',
      url: 'https://api.example.com/users',
    });
  });

  it('shows a Bruno-specific error when the selected folder lacks a manifest', async () => {
    installBrunoDirectoryFs({ missingManifest: true });
    const user = userEvent.setup();
    render(<ImportPreviewOverlay onClose={() => {}} />);
    await user.click(screen.getByTestId('import-preview-pick-bruno-directory'));
    await waitFor(() => {
      expect(screen.getByTestId('import-preview-reject-detail').textContent).toMatch(
        /missing bruno\.json or opencollection\.yml/i
      );
    });
  });

  it('rejects a cURL body over the stored-request cap', async () => {
    render(<ImportPreviewOverlay onClose={() => {}} />);
    fireEvent.change(screen.getByTestId('import-preview-paste'), {
      target: { value: `curl -d '${'x'.repeat(1_048_577)}' https://a.b` },
    });
    expect((await screen.findByTestId('import-preview-reject-detail')).textContent).toMatch(
      /1 MiB/
    );
    expect(screen.getByTestId<HTMLButtonElement>('import-preview-confirm').disabled).toBe(true);
  });

  it('shows the reject band when source does not match any importer', async () => {
    const user = userEvent.setup();
    render(<ImportPreviewOverlay onClose={() => {}} />);
    const paste = screen.getByTestId('import-preview-paste') as HTMLTextAreaElement;
    await user.click(paste);
    await user.paste('not a curl command');
    await waitFor(() => {
      const reject = screen.queryByTestId('import-preview-reject');
      expect(reject).toBeTruthy();
      expect(reject?.getAttribute('data-reject-reason')).toBe('unrecognized-format');
    });
  });

  it('shows the warning band for lossy cURL flags', async () => {
    const user = userEvent.setup();
    render(<ImportPreviewOverlay onClose={() => {}} />);
    const paste = screen.getByTestId('import-preview-paste') as HTMLTextAreaElement;
    await user.click(paste);
    await user.paste('curl -u user:pass https://api.example.com/me');
    await waitFor(() => {
      expect(screen.queryByTestId('import-preview-warnings')).toBeTruthy();
    });
  });

  it('redacts sensitive headers in the preview', async () => {
    const user = userEvent.setup();
    render(<ImportPreviewOverlay onClose={() => {}} />);
    const paste = screen.getByTestId('import-preview-paste') as HTMLTextAreaElement;
    await user.click(paste);
    await user.paste(
      'curl -H "Authorization: Bearer xyz" https://api.example.com/me'
    );
    await waitFor(() => {
      expect(screen.queryByTestId('import-preview-redacted-hint')).toBeTruthy();
    });
    const headers = screen.getByTestId('import-preview-headers');
    expect(headers.textContent).toContain('<redacted>');
    expect(headers.textContent).not.toContain('Bearer xyz');
  });

  it('confirm writes the request + opens a full-screen HTTP tab + closes', async () => {
    let closed = false;
    const user = userEvent.setup();
    render(<ImportPreviewOverlay onClose={() => (closed = true)} />);
    const paste = screen.getByTestId('import-preview-paste') as HTMLTextAreaElement;
    await user.click(paste);
    await user.paste('curl -X POST https://api.example.com/items -d \'{"a":1}\'');
    await waitFor(() => {
      const btn = screen.getByTestId('import-preview-confirm') as HTMLButtonElement;
      expect(btn.disabled).toBe(false);
    });
    await user.click(screen.getByTestId('import-preview-confirm'));
    await waitFor(() => {
      expect(closed).toBe(true);
    });
    const requests = useWorkspaceToolStore.getState().requests;
    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe('POST');
    // SQL/HTTP MODEL rework — the imported request lands in the HTTP
    // collection (its own id); a single HTTP workspace tab (stable id)
    // is opened/focused and active. The rail selects the imported
    // request — the workspace tab id is NOT the request id.
    const { tabs, activeTabId } = useEditorStore.getState();
    const httpTabs = tabs.filter((tab) => tab.kind === 'http');
    expect(httpTabs).toHaveLength(1);
    expect(httpTabs[0]?.id).toBe(HTTP_WORKSPACE_TAB_ID);
    expect(activeTabId).toBe(HTTP_WORKSPACE_TAB_ID);
    expect(useWorkspaceToolStore.getState().activeRequestId).toBe(
      requests[0]?.id
    );
  });

  it('cancel button closes without writing to the workspace store', async () => {
    let closed = false;
    const user = userEvent.setup();
    render(<ImportPreviewOverlay onClose={() => (closed = true)} />);
    await user.click(screen.getByTestId('import-preview-cancel'));
    expect(closed).toBe(true);
    expect(useWorkspaceToolStore.getState().requests).toHaveLength(0);
  });

  it('renders Spanish copy when i18next is set to es (tuteo)', async () => {
    await i18next.changeLanguage('es');
    render(<ImportPreviewOverlay onClose={() => {}} />);
    // Title in ES: "Importar datos", never voseo "Importá datos".
    expect(screen.getByText(/Importar datos/i)).toBeTruthy();
    expect(screen.queryByText(/Importá datos/i)).toBeNull();
    // Cancel button copy.
    expect(screen.getByText(/^Cancelar$/i)).toBeTruthy();
  });
});

describe('ImportPreviewOverlay — playground URL flow', () => {
  it('clears an existing file preview as soon as the playground URL changes', async () => {
    const user = userEvent.setup();
    render(<ImportPreviewOverlay onClose={() => {}} />);

    await user.type(
      screen.getByTestId('import-preview-paste'),
      'curl https://api.example.com/ready'
    );
    expect(
      (screen.getByTestId('import-preview-confirm') as HTMLButtonElement).disabled
    ).toBe(false);

    await user.type(
      screen.getByTestId('import-preview-playground-url'),
      'https://www.typescriptlang.org/play/#code/example'
    );

    expect(
      (screen.getByTestId('import-preview-confirm') as HTMLButtonElement).disabled
    ).toBe(true);
    expect(screen.queryByTestId('import-preview-body')).toBeNull();
  });

  it('previews a TypeScript link before opening one code tab', async () => {
    const user = userEvent.setup();
    const source = 'const imported: number = 42;\nconsole.log(imported);';
    const encoded = compressToEncodedURIComponent(source);
    let closed = false;
    render(<ImportPreviewOverlay onClose={() => (closed = true)} />);

    await user.type(
      screen.getByTestId('import-preview-playground-url'),
      `https://www.typescriptlang.org/play/#code/${encoded}`
    );
    await user.click(screen.getByTestId('import-preview-playground-preview'));

    expect(
      (await screen.findByTestId('import-preview-playground-source')).textContent
    ).toContain('const imported: number = 42;');
    expect(screen.getByTestId('import-preview-detected').textContent).toContain(
      'Playground URL'
    );
    expect(screen.getByTestId('import-preview-confirm').textContent).toContain(
      'Open source in a tab'
    );

    await user.click(screen.getByTestId('import-preview-confirm'));
    await waitFor(() => expect(closed).toBe(true));
    expect(useEditorStore.getState().tabs).toHaveLength(1);
    expect(useEditorStore.getState().tabs[0]).toMatchObject({
      language: 'typescript',
      content: source,
    });
  });

  it('explains the unsupported CodePen contract in neutral Spanish', async () => {
    await i18next.changeLanguage('es');
    const user = userEvent.setup();
    render(<ImportPreviewOverlay onClose={() => {}} />);
    await user.type(
      screen.getByTestId('import-preview-playground-url'),
      'https://codepen.io/example/pen/abc123'
    );
    await user.click(screen.getByTestId('import-preview-playground-preview'));

    expect(
      (await screen.findByTestId('import-preview-reject-detail')).textContent
    ).toMatch(/no exponen una API pública de lectura estable/i);
    expect(
      (screen.getByTestId('import-preview-confirm') as HTMLButtonElement).disabled
    ).toBe(true);
  });
});

describe('ImportPreviewOverlay — ipynb arm ', () => {
  const sampleIpynb = JSON.stringify({
    nbformat: 4,
    nbformat_minor: 5,
    metadata: { kernelspec: { language: 'python' } },
    cells: [
      { cell_type: 'markdown', source: ['# Hello'] },
      { cell_type: 'code', source: ["print('hi')"], outputs: [] },
    ],
  });

  it('renders the notebook preview band on paste', async () => {
    const user = userEvent.setup();
    render(<ImportPreviewOverlay onClose={() => {}} />);
    const paste = screen.getByTestId('import-preview-paste') as HTMLTextAreaElement;
    await user.click(paste);
    await user.paste(sampleIpynb);
    await waitFor(() => {
      const body = screen.getByTestId('import-preview-body');
      expect(body.getAttribute('data-preview-kind')).toBe('ipynb-notebook');
    });
    expect(screen.getByTestId('import-preview-notebook-summary').textContent).toMatch(
      /2 cells/
    );
  });

  it('flips the confirm button label to the notebook variant', async () => {
    const user = userEvent.setup();
    render(<ImportPreviewOverlay onClose={() => {}} />);
    const paste = screen.getByTestId('import-preview-paste') as HTMLTextAreaElement;
    await user.click(paste);
    await user.paste(sampleIpynb);
    await waitFor(() => {
      const btn = screen.getByTestId('import-preview-confirm');
      expect(btn.textContent).toMatch(/Import as notebook/i);
    });
  });

  it('shows the ipynb-specific reject hint for nbformat: 3', async () => {
    const user = userEvent.setup();
    render(<ImportPreviewOverlay onClose={() => {}} />);
    const paste = screen.getByTestId('import-preview-paste') as HTMLTextAreaElement;
    await user.click(paste);
    await user.paste(JSON.stringify({ nbformat: 3, cells: [] }));
    await waitFor(() => {
      expect(screen.getByTestId('import-preview-reject-detail')).toBeTruthy();
    });
    expect(
      screen.getByTestId('import-preview-reject-detail').textContent
    ).toMatch(/v4/i);
  });

  it('does not read the clipboard on open even with a legacy grant', () => {
    const readText = vi.fn().mockResolvedValue('{"hello":"world"}');
    Object.defineProperty(navigator, 'clipboard', {
      value: { readText },
      configurable: true,
    });
    installLegacyImportClipboardGrant();

    render(<ImportPreviewOverlay onClose={() => {}} />);

    expect(readText).not.toHaveBeenCalled();
    expect((screen.getByTestId('import-preview-paste') as HTMLTextAreaElement).value).toBe('');
    expect(screen.getByTestId('import-preview-empty')).toBeTruthy();
    expect(useUIStore.getState().statusNotice).toBeNull();
  });

  it('shows the language picker above warnings for no-kernelspec notebooks and updates badges on change', async () => {
    const user = userEvent.setup();
    const noKernelspec = JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [{ cell_type: 'code', source: ['print("hi")'], outputs: [] }],
    });
    render(<ImportPreviewOverlay onClose={() => {}} />);
    const paste = screen.getByTestId('import-preview-paste') as HTMLTextAreaElement;
    fireEvent.change(paste, { target: { value: noKernelspec } });

    const picker = await screen.findByTestId('import-preview-notebook-language-picker');
    const warnings = screen.getByTestId('import-preview-warnings');
    expect(picker.compareDocumentPosition(warnings) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const select = screen.getByTestId('import-preview-notebook-language-select') as HTMLSelectElement;
    expect(select.value).toBe('javascript');
    await user.selectOptions(select, 'python');

    await waitFor(() => {
      expect(screen.getByTestId('import-preview-notebook-language').textContent).toMatch(/Mostly PY/i);
    });
    expect(screen.getByTestId('import-preview-notebook-snippets').textContent).toMatch(/PY/);
    expect(screen.queryByTestId('import-preview-warnings')).toBeNull();
  });

  it('hides the language picker for Colab notebooks resolved via language_info', async () => {
    const colab = JSON.stringify({
      nbformat: 4,
      nbformat_minor: 0,
      metadata: {
        colab: { provenance: [] },
        kernelspec: { name: 'python3', display_name: 'Python 3' },
        language_info: { name: 'python' },
      },
      cells: [{ cell_type: 'code', source: ['print(1)'], outputs: [] }],
    });
    render(<ImportPreviewOverlay onClose={() => {}} />);
    const paste = screen.getByTestId('import-preview-paste') as HTMLTextAreaElement;
    fireEvent.change(paste, { target: { value: colab } });

    await waitFor(() => {
      expect(screen.getByTestId('import-preview-notebook-language').textContent).toMatch(/Mostly PY/i);
    });
    expect(screen.queryByTestId('import-preview-notebook-language-picker')).toBeNull();
  });

  it('shows magic command warnings for Python cells and source-oversized hints above 4 MiB', async () => {
    render(<ImportPreviewOverlay onClose={() => {}} />);
    const paste = screen.getByTestId('import-preview-paste') as HTMLTextAreaElement;

    const magicNotebook = JSON.stringify({
      nbformat: 4,
      metadata: { kernelspec: { language: 'python' } },
      cells: [{ cell_type: 'code', source: ['!pip install numpy'], outputs: [] }],
    });
    fireEvent.change(paste, { target: { value: magicNotebook } });

    await waitFor(() => {
      expect(screen.getByTestId('import-preview-warnings').textContent).toMatch(/Jupyter magics/i);
    });

    const over4MiB = JSON.stringify({
      nbformat: 4,
      metadata: { pad: 'a'.repeat(MAX_IPYNB_SOURCE_BYTES + 128) },
      cells: [],
    });
    fireEvent.change(paste, { target: { value: over4MiB } });

    await waitFor(() => {
      expect(screen.getByTestId('import-preview-reject-detail').textContent).toMatch(/4 MiB/i);
    });
  });

  it('consumes a pending dropped notebook under StrictMode and reloads on subsequent overlay.openImport', async () => {
    takePendingImportSource();
    const first = JSON.stringify({
      nbformat: 4,
      metadata: { title: 'First Dropped' },
      cells: [{ cell_type: 'code', source: ['print(1)'], outputs: [] }],
    });
    setPendingImportSource(first, 'first.ipynb');

    render(
      <StrictMode>
        <ImportPreviewOverlay onClose={() => {}} />
      </StrictMode>
    );

    await waitFor(() => {
      expect(screen.getByTestId('import-preview-notebook-title').textContent).toBe('First Dropped');
    });
    expect(takePendingImportSource()).toBeNull();
    expect(screen.getByTestId('import-preview-notebook-language-picker')).toBeTruthy();

    const second = JSON.stringify({
      nbformat: 4,
      metadata: { title: 'Second Dropped' },
      cells: [{ cell_type: 'code', source: ['print(2)'], outputs: [] }],
    });
    setPendingImportSource(second, 'second.ipynb');
    act(() => {
      emitCommand('overlay.openImport');
    });

    await waitFor(() => {
      expect(screen.getByTestId('import-preview-notebook-title').textContent).toBe('Second Dropped');
    });
    expect(takePendingImportSource()).toBeNull();
  });

  it('keeps the first unresolved notebook when a multi-file batch drops while the overlay is already mounted', async () => {
    takePendingImportSource();
    const first = JSON.stringify({
      nbformat: 4,
      metadata: { title: 'First Mounted Drop' },
      cells: [{ cell_type: 'code', source: ['print(1)'], outputs: [] }],
    });
    const second = JSON.stringify({
      nbformat: 4,
      metadata: { title: 'Second Mounted Drop' },
      cells: [{ cell_type: 'code', source: ['print(2)'], outputs: [] }],
    });

    render(<ImportPreviewOverlay onClose={() => {}} />);

    let outcomes: Awaited<ReturnType<typeof handleUniversalFileDropBatch>> = [];
    await act(async () => {
      outcomes = await handleUniversalFileDropBatch([
        new File([first], 'first.ipynb', { type: 'application/octet-stream' }),
        new File([second], 'second.ipynb', { type: 'application/octet-stream' }),
      ]);
    });

    expect(outcomes).toEqual([
      { handled: true, target: 'notebook' },
      { handled: false },
    ]);
    await waitFor(() => {
      expect(screen.getByTestId('import-preview-notebook-title').textContent).toBe(
        'First Mounted Drop'
      );
    });
    expect(useUIStore.getState().statusNotice).toEqual(
      expect.objectContaining({
        tone: 'info',
        messageKey: 'importPreview.notice.multipleFilesIgnored',
        values: { filename: 'first.ipynb' },
      })
    );
  });
});

describe('ImportPreviewOverlay — .linguanb arm ', () => {
  const sampleLinguanb = JSON.stringify({
    format: 'linguanb',
    documentVersion: 1,
    notebook: {
      version: 1,
      id: 'nb-x',
      title: 'Saved',
      createdAt: '2026-06-20T00:00:00.000Z',
      cells: [
        { kind: 'markdown', id: 'm1', source: '# Hello' },
        { kind: 'code', id: 'c1', language: 'typescript', source: 'const a = 1;', outputs: [] },
      ],
    },
  });

  it('renders the notebook band with the lossless badge on paste', async () => {
    const user = userEvent.setup();
    render(<ImportPreviewOverlay onClose={() => {}} />);
    const paste = screen.getByTestId('import-preview-paste') as HTMLTextAreaElement;
    await user.click(paste);
    await user.paste(sampleLinguanb);
    await waitFor(() => {
      const body = screen.getByTestId('import-preview-body');
      expect(body.getAttribute('data-preview-kind')).toBe('linguanb-notebook');
    });
    // The native lossless badge, not the Jupyter badge.
    expect(screen.getByTestId('import-preview-ipynb-badge').textContent).toMatch(/lossless/i);
    expect(screen.getByTestId('import-preview-notebook-summary').textContent).toMatch(/2 cells/);
  });

  it('uses the notebook confirm label and success toast on confirm', async () => {
    let closed = false;
    const user = userEvent.setup();
    render(<ImportPreviewOverlay onClose={() => (closed = true)} />);
    const paste = screen.getByTestId('import-preview-paste') as HTMLTextAreaElement;
    await user.click(paste);
    await user.paste(sampleLinguanb);
    await waitFor(() => {
      const btn = screen.getByTestId('import-preview-confirm');
      expect(btn.textContent).toMatch(/Import as notebook/i);
    });
    await user.click(screen.getByTestId('import-preview-confirm'));
    expect(closed).toBe(true);
    expect(useUIStore.getState().statusNotice?.messageKey).toBe(
      'importPreview.success.notebookOpened'
    );
  });
});

describe('ImportPreviewOverlay — collection arm ', () => {
  const samplePostman = JSON.stringify({
    info: {
      name: 'Demo API',
      schema:
        'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
    },
    item: [
      { name: 'List', request: { method: 'GET', url: 'https://x.dev/items' } },
      { name: 'Create', request: { method: 'POST', url: 'https://x.dev/items' } },
    ],
  });

  it('renders the collection preview band + summary on paste', async () => {
    const user = userEvent.setup();
    render(<ImportPreviewOverlay onClose={() => {}} />);
    const paste = screen.getByTestId('import-preview-paste') as HTMLTextAreaElement;
    await user.click(paste);
    await user.paste(samplePostman);
    await waitFor(() => {
      const body = screen.getByTestId('import-preview-body');
      expect(body.getAttribute('data-preview-kind')).toBe('http-collection');
      expect(body.getAttribute('data-collection-source')).toBe('postman');
    });
    expect(
      screen.getByTestId('import-preview-collection-summary').textContent
    ).toMatch(/2 requests/);
    expect(
      screen.getByTestId('import-preview-collection-requests').children.length
    ).toBe(2);
  });

  it('surfaces a resolved-variables chip when collection vars are substituted', async () => {
    const withVars = JSON.stringify({
      info: {
        name: 'Var API',
        schema:
          'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
      },
      variable: [{ key: 'base_url', value: 'api.example.com' }],
      item: [
        { name: 'List', request: { method: 'GET', url: 'https://{{base_url}}/items' } },
      ],
    });
    const user = userEvent.setup();
    render(<ImportPreviewOverlay onClose={() => {}} />);
    const paste = screen.getByTestId('import-preview-paste') as HTMLTextAreaElement;
    await user.click(paste);
    await user.paste(withVars);
    await waitFor(() => {
      const chip = screen.getByTestId('import-preview-collection-variables');
      expect(chip.textContent).toMatch(/1 variable resolved/i);
    });
    // The substituted URL reaches the request row, not the placeholder.
    expect(
      screen.getByTestId('import-preview-collection-requests').textContent
    ).toMatch(/api\.example\.com/);
  });

  it('flips the confirm label to the collection variant with the count', async () => {
    const user = userEvent.setup();
    render(<ImportPreviewOverlay onClose={() => {}} />);
    const paste = screen.getByTestId('import-preview-paste') as HTMLTextAreaElement;
    await user.click(paste);
    await user.paste(samplePostman);
    await waitFor(() => {
      const btn = screen.getByTestId('import-preview-confirm');
      expect(btn.textContent).toMatch(/Import 2 requests/i);
    });
  });

  it('shows the postman-specific reject hint for a v2.0 schema', async () => {
    const user = userEvent.setup();
    render(<ImportPreviewOverlay onClose={() => {}} />);
    const paste = screen.getByTestId('import-preview-paste') as HTMLTextAreaElement;
    await user.click(paste);
    await user.paste(
      JSON.stringify({
        info: { name: 'Old', schema: 'v1.0.0' },
        item: [],
      })
    );
    await waitFor(() => {
      expect(screen.getByTestId('import-preview-reject-detail')).toBeTruthy();
    });
    expect(
      screen.getByTestId('import-preview-reject-detail').textContent
    ).toMatch(/v2\.1/i);
  });

  it('does not auto-preview a Postman collection from a legacy clipboard grant', () => {
    const readText = vi.fn().mockResolvedValue(samplePostman);
    Object.defineProperty(navigator, 'clipboard', {
      value: { readText },
      configurable: true,
    });
    installLegacyImportClipboardGrant();

    render(<ImportPreviewOverlay onClose={() => {}} />);

    expect(readText).not.toHaveBeenCalled();
    expect((screen.getByTestId('import-preview-paste') as HTMLTextAreaElement).value).toBe('');
    expect(useUIStore.getState().statusNotice).toBeNull();
  });
});

describe('ImportPreviewOverlay — Postman variables ', () => {
  const postmanColl = JSON.stringify({
    info: {
      name: 'Demo',
      schema:
        'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
    },
    item: [
      {
        name: 'List',
        request: { method: 'GET', url: '{{baseUrl}}/users?key={{apiKey}}' },
      },
    ],
  });
  const envSource = JSON.stringify({
    _postman_variable_scope: 'environment',
    values: [
      { key: 'baseUrl', value: 'https://api.dev', enabled: true },
      { key: 'apiKey', value: 'supersecret', enabled: true },
    ],
  });

  it('renders the variables section for a Postman collection', async () => {
    const user = userEvent.setup();
    render(<ImportPreviewOverlay onClose={() => {}} />);
    await user.click(screen.getByTestId('import-preview-paste'));
    await user.paste(postmanColl);
    await waitFor(() => {
      expect(screen.queryByTestId('import-preview-variables')).toBeTruthy();
    });
    expect(screen.getByTestId('import-preview-variables-environment')).toBeTruthy();
    expect(screen.getByTestId('import-preview-variables-globals')).toBeTruthy();
    expect(screen.getByLabelText('Environment')).toBeTruthy();
    expect(screen.getByLabelText('Globals')).toBeTruthy();
    expect(
      screen.getByTestId('import-preview-variables-environment-file-input')
        .className
    ).toContain('hidden');
    expect(
      screen.getByTestId('import-preview-variables-globals-file-input').className
    ).toContain('hidden');
  });

  it('does not render the variables section for a cURL import', async () => {
    const user = userEvent.setup();
    render(<ImportPreviewOverlay onClose={() => {}} />);
    await user.click(screen.getByTestId('import-preview-paste'));
    await user.paste('curl https://example.com');
    await waitFor(() => {
      expect(screen.queryByTestId('import-preview-body')).toBeTruthy();
    });
    expect(screen.queryByTestId('import-preview-variables')).toBeNull();
  });

  it('resolves variables from a pasted environment, redacting secrets', async () => {
    const user = userEvent.setup();
    render(<ImportPreviewOverlay onClose={() => {}} />);
    await user.click(screen.getByTestId('import-preview-paste'));
    await user.paste(postmanColl);
    await waitFor(() => {
      expect(screen.queryByTestId('import-preview-variables')).toBeTruthy();
    });
    await user.click(
      screen.getByTestId('import-preview-variables-environment-paste')
    );
    await user.paste(envSource);
    await waitFor(() => {
      expect(
        screen.queryByTestId('import-preview-collection-variables-env')
      ).toBeTruthy();
    });
    expect(
      screen.getByTestId('import-preview-variables-environment-ok')
    ).toBeTruthy();
    const requests = screen.getByTestId('import-preview-collection-requests');
    expect(requests.textContent).toContain('<redacted>');
    expect(requests.textContent).not.toContain('supersecret');
  });

  it('shows a per-slot parse error for a malformed environment source', async () => {
    const user = userEvent.setup();
    render(<ImportPreviewOverlay onClose={() => {}} />);
    await user.click(screen.getByTestId('import-preview-paste'));
    await user.paste(postmanColl);
    await waitFor(() => {
      expect(screen.queryByTestId('import-preview-variables')).toBeTruthy();
    });
    await user.click(
      screen.getByTestId('import-preview-variables-globals-paste')
    );
    await user.paste('not json');
    await waitFor(() => {
      expect(
        screen.queryByTestId('import-preview-variables-globals-error')
      ).toBeTruthy();
    });
    // The collection preview itself stays intact.
    expect(screen.getByTestId('import-preview-body')).toBeTruthy();
  });

  it('renders the variables section in Spanish with tuteo copy', async () => {
    await i18next.changeLanguage('es');
    const user = userEvent.setup();
    render(<ImportPreviewOverlay onClose={() => {}} />);
    await user.click(screen.getByTestId('import-preview-paste'));
    await user.paste(postmanColl);
    await waitFor(() => {
      expect(screen.queryByTestId('import-preview-variables')).toBeTruthy();
    });
    const section = screen.getByTestId('import-preview-variables');
    expect(section.textContent).toMatch(/agrega/i); // tuteo, not "agregá"
    expect(section.textContent).not.toMatch(/agregá/);
  });
});
