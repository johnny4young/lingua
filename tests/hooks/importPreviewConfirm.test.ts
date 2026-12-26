import { beforeEach, describe, expect, it, vi } from 'vitest';
import { confirmImportPreview } from '@/hooks/importPreviewConfirm';
import { previewImportSource } from '@/hooks/importPreviewModel';
import {
  HTTP_WORKSPACE_TAB_ID,
  useEditorStore,
} from '@/stores/editorStore';
import { useWorkspaceToolStore } from '@/stores/workspaceToolStore';

const trackEventMock = vi.hoisted(() => vi.fn());

vi.mock('../../src/renderer/utils/telemetry', () => ({
  trackEvent: trackEventMock,
}));

beforeEach(() => {
  trackEventMock.mockClear();
  useWorkspaceToolStore.setState({
    requests: [],
    activeRequestId: null,
    responsesByRequestId: {},
    isExecutingActive: false,
  });
  useEditorStore.setState({ tabs: [], activeTabId: null });
});

describe('importPreviewConfirm', () => {
  it('does not complete an idle or invalid confirmation', () => {
    expect(
      confirmImportPreview({ phase: 'idle', sourceBytes: 0 })
    ).toEqual({ completed: false, result: null });
  });

  it('completes a cURL confirmation and writes the HTTP workspace', () => {
    const state = previewImportSource(
      'curl -X PUT https://api.example.com/items/42 -d "{}"'
    );
    const outcome = confirmImportPreview(state);

    expect(outcome.completed).toBe(true);
    expect(outcome.result).toMatchObject({
      kind: 'curl-http',
      request: {
        method: 'PUT',
        url: 'https://api.example.com/items/42',
      },
    });
    expect(useWorkspaceToolStore.getState().requests).toHaveLength(1);
    expect(useWorkspaceToolStore.getState().activeRequestId).toBe(
      outcome.result?.kind === 'curl-http' ? outcome.result.request.id : null
    );
    expect(useEditorStore.getState().activeTabId).toBe(HTTP_WORKSPACE_TAB_ID);
  });

  it('marks a notebook entitlement rejection complete while returning null', () => {
    const state = previewImportSource(
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: { kernelspec: { language: 'python' } },
        cells: [
          { cell_type: 'code', source: ['print(1)'], outputs: [] },
        ],
      })
    );
    const addNotebookTab = vi
      .spyOn(useEditorStore.getState(), 'addNotebookTab')
      .mockReturnValue(null);

    expect(confirmImportPreview(state)).toEqual({
      completed: true,
      result: null,
    });
    expect(trackEventMock).toHaveBeenCalledWith('import.applied', {
      importerId: 'ipynb-notebook',
      status: 'cancelled',
      sizeBucket: expect.any(String),
    });
    addNotebookTab.mockRestore();
  });

  it('assigns worker runtimeMode on web shell or missing window.lingua and deno on desktop for Val Town imports', () => {
    const valTownPayload = JSON.stringify({
      id: 'val_rt',
      name: 'hello',
      type: 'http',
      author: { username: 'alice' },
      code: 'export default () => new Response("ok");',
    });
    const originalLingua = window.lingua;

    try {
      // Web shell: window.lingua is defined with platform: 'web'
      window.lingua = { platform: 'web' } as unknown as LinguaAPI;
      useEditorStore.setState({ tabs: [], activeTabId: null });
      const addTabSpy = vi.spyOn(useEditorStore.getState(), 'addTab');
      const webOutcome = confirmImportPreview(previewImportSource(valTownPayload));
      expect(webOutcome.completed).toBe(true);
      expect(addTabSpy).toHaveBeenCalledWith(expect.objectContaining({ runtimeMode: 'worker' }));
      expect(useEditorStore.getState().tabs[0]?.runtimeMode).toBe('worker');
      addTabSpy.mockRestore();

      // Undefined window.lingua
      // @ts-expect-error testing undefined preload bridge
      window.lingua = undefined;
      useEditorStore.setState({ tabs: [], activeTabId: null });
      const undefOutcome = confirmImportPreview(previewImportSource(valTownPayload));
      expect(undefOutcome.completed).toBe(true);
      expect(useEditorStore.getState().tabs[0]?.runtimeMode).toBe('worker');

      // Desktop shell
      window.lingua = { platform: 'darwin' } as unknown as LinguaAPI;
      useEditorStore.setState({ tabs: [], activeTabId: null });
      const desktopOutcome = confirmImportPreview(previewImportSource(valTownPayload));
      expect(desktopOutcome.completed).toBe(true);
      expect(useEditorStore.getState().tabs[0]?.runtimeMode).toBe('deno');
    } finally {
      window.lingua = originalLingua;
    }
  });
});
