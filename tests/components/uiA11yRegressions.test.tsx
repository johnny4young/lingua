import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { initI18n } from '@/i18n';
import { EditorTabs } from '@/components/Editor/EditorTabs';
import { HttpRequestList } from '@/components/HttpWorkspace/HttpRequestList';
import { SqlQueryList } from '@/components/SqlWorkspace/SqlQueryList';
import { LayoutSection } from '@/components/Settings/LayoutSection';
import { useEditorStore, createDefaultTab } from '@/stores/editorStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { createBlankHttpRequest } from '../../src/shared/httpWorkspace';
import type { SqlQueryV1 } from '../../src/shared/sqlWorkspace';

describe('UI keyboard accessibility regressions', () => {
  beforeEach(() => {
    initI18n('en');
  });

  it('allows typing Space and Arrow keys inside inline editor tab rename without switching tabs', () => {
    const t1 = { ...createDefaultTab('javascript'), id: 'tab-1', name: 'one.js' };
    const t2 = { ...createDefaultTab('javascript'), id: 'tab-2', name: 'two.js' };
    useEditorStore.setState({ tabs: [t1, t2], activeTabId: 'tab-1' });

    render(<EditorTabs />);
    fireEvent.doubleClick(screen.getByText('one.js'));
    const input = screen.getByTestId('editor-tab-rename-input') as HTMLInputElement;

    fireEvent.keyDown(input, { key: 'ArrowRight' });
    fireEvent.keyDown(input, { key: ' ' });
    fireEvent.keyDown(input, { key: 'End' });
    fireEvent.change(input, { target: { value: 'my script.js' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(useEditorStore.getState().activeTabId).toBe('tab-1');
    expect(useEditorStore.getState().tabs[0]?.name).toBe('my script.js');
  });

  it('does not hijack Enter or Space on action buttons inside HttpRequestList rows', () => {
    const req = createBlankHttpRequest({ id: 'r1', name: 'Get users' });
    const onSelect = vi.fn();
    render(
      <HttpRequestList
        requests={[req]}
        activeRequestId="r1"
        onSelect={onSelect}
        onAdd={vi.fn()}
        onDuplicate={vi.fn()}
        onDelete={vi.fn()}
        onRename={vi.fn()}
      />
    );
    const deleteBtn = screen.getByTestId('http-request-list-delete');
    fireEvent.keyDown(deleteBtn, { key: 'Enter' });
    fireEvent.keyDown(deleteBtn, { key: ' ' });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('does not hijack Enter or Space on action buttons inside SqlQueryList rows', () => {
    const query: SqlQueryV1 = {
      version: 1,
      id: 'q1',
      name: 'Users',
      query: 'SELECT 1',
      connectionId: 'local',
      kind: 'saved',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const onSelect = vi.fn();
    render(
      <SqlQueryList
        queries={[query]}
        activeQueryId="q1"
        onSelect={onSelect}
        onAdd={vi.fn()}
        onDuplicate={vi.fn()}
        onDelete={vi.fn()}
        onRename={vi.fn()}
      />
    );
    const deleteBtn = screen.getByTestId('sql-query-list-delete');
    fireEvent.keyDown(deleteBtn, { key: 'Enter' });
    fireEvent.keyDown(deleteBtn, { key: ' ' });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('exposes aria-pressed on LayoutSection preset buttons', () => {
    useSettingsStore.setState({ layoutPreset: 'horizontal' });
    render(<LayoutSection />);
    const buttons = screen.getAllByRole('button');
    expect(buttons.some(button => button.getAttribute('aria-pressed') === 'true')).toBe(true);
    expect(buttons.some(button => button.getAttribute('aria-pressed') === 'false')).toBe(true);
  });
});
