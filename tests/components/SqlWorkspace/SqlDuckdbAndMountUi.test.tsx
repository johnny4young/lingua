import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { SqlExplorerFolderMount } from '../../../src/renderer/components/SqlWorkspace/SqlExplorerFolderMount';
import '../../../src/renderer/i18n';

describe('SqlExplorerFolderMount UI', () => {
  it('renders Mount folder and optional open project pill when unmounted', async () => {
    const user = userEvent.setup();
    const onPickFolder = vi.fn();
    const onMountProject = vi.fn();
    render(
      <SqlExplorerFolderMount
        mounted={null}
        isBusy={false}
        projectName="analytics-repo"
        onMountProject={onMountProject}
        onPickFolder={onPickFolder}
        onUnmount={vi.fn()}
      />
    );

    await user.click(screen.getByTestId('sql-explorer-mount-folder'));
    expect(onPickFolder).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId('sql-explorer-mount-project'));
    expect(onMountProject).toHaveBeenCalledTimes(1);
  });

  it('renders mounted folder name with RO badge, change, and unmount actions', async () => {
    const user = userEvent.setup();
    const onPickFolder = vi.fn();
    const onUnmount = vi.fn();
    render(
      <SqlExplorerFolderMount
        mounted={{ name: 'lakehouse', readOnly: true }}
        isBusy={false}
        onPickFolder={onPickFolder}
        onUnmount={onUnmount}
      />
    );

    expect(screen.getByTestId('sql-explorer-mounted-folder-name').textContent).toBe('lakehouse');
    await user.click(screen.getByTestId('sql-explorer-change-folder'));
    expect(onPickFolder).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId('sql-explorer-unmount-folder'));
    expect(onUnmount).toHaveBeenCalledTimes(1);
  });
});
