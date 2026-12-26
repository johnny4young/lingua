/**
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FileSaveConflictDialog } from '@/components/Editor/FileSaveConflictDialog';
import { useEditorStore } from '@/stores/editorStore';
import { useSaveConflictStore, type FileSaveConflict } from '@/stores/saveConflictStore';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

const initialEditorState = useEditorStore.getState();

describe('FileSaveConflictDialog', () => {
  const sampleConflict: FileSaveConflict = {
    tabId: 'tab-1',
    tabName: 'demo.ts',
    rootId: 'root-1',
    relativePath: 'demo.ts',
    filePath: '/proj/demo.ts',
    pendingContent: 'const x = 2;\n',
    diskContent: 'const x = 99;\n',
    actualHash: 'b'.repeat(64),
    isSaveAs: false,
    mintedRootId: null,
  };

  beforeEach(() => {
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-1',
          name: 'demo.ts',
          language: 'typescript',
          content: 'const x = 2;\n',
          isDirty: true,
          rootId: 'root-1',
          relativePath: 'demo.ts',
          filePath: '/proj/demo.ts',
          diskHash: 'a'.repeat(64),
        },
      ],
      activeTabId: 'tab-1',
    });
    useSaveConflictStore.setState({
      conflict: sampleConflict,
      queue: [sampleConflict],
      lossySave: null,
      lossyQueue: [],
    });
  });

  afterEach(() => {
    useEditorStore.setState(initialEditorState, true);
    useSaveConflictStore.setState({ conflict: null, queue: [], lossySave: null, lossyQueue: [] });
  });

  it('toggles Compare diff view showing disk vs buffer lines', () => {
    render(<FileSaveConflictDialog conflict={sampleConflict} />);
    expect(screen.queryByTestId('file-save-conflict-diff')).toBeNull();

    fireEvent.click(screen.getByTestId('file-save-conflict-compare'));
    const diff = screen.getByTestId('file-save-conflict-diff');
    expect(diff.textContent).toContain('- const x = 99;');
    expect(diff.textContent).toContain('+ const x = 2;');
  });

  it('reloads disk content and hash into the tab on Reload from disk', async () => {
    render(<FileSaveConflictDialog conflict={sampleConflict} />);
    fireEvent.click(screen.getByTestId('file-save-conflict-reload'));

    await waitFor(() => {
      const tab = useEditorStore.getState().tabs[0]!;
      expect(tab.content).toBe('const x = 99;\n');
      expect(tab.diskHash).toMatch(/^[a-f0-9]{64}$/);
      expect(tab.isDirty).toBe(false);
    });
    expect(useSaveConflictStore.getState().conflict).toBeNull();
  });

  it('calls saveTabById with expectedHashOverride on Overwrite', async () => {
    const saveSpy = vi.fn().mockResolvedValue(true);
    useEditorStore.setState({ saveTabById: saveSpy });

    render(<FileSaveConflictDialog conflict={sampleConflict} />);
    fireEvent.click(screen.getByTestId('file-save-conflict-overwrite'));

    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledWith('tab-1', false, {
        expectedHashOverride: 'b'.repeat(64),
        confirmLossyUtf8: true,
      });
    });
    expect(useSaveConflictStore.getState().conflict).toBeNull();
  });

  it('distinguishes unreadable disk content from deleted files and hides Compare/Reload', () => {
    const unreadableConflict: FileSaveConflict = {
      ...sampleConflict,
      diskContent: null,
      actualHash: 'c'.repeat(64),
    };
    render(<FileSaveConflictDialog conflict={unreadableConflict} />);
    expect(screen.getByText('editor.saveConflict.bodyUnreadable')).toBeTruthy();
    expect(screen.queryByTestId('file-save-conflict-compare')).toBeNull();
    expect(screen.queryByTestId('file-save-conflict-reload')).toBeNull();
  });
});
