import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import i18next from 'i18next';
import { initI18n } from '../../../src/renderer/i18n';
import { JsonUtilityPanel } from '../../../src/renderer/components/DeveloperUtilities/panels/JsonUtilityPanel';
import { useUtilityOutputStore } from '../../../src/renderer/stores/utilityOutputStore';
import { useUtilityWorkspaceStore } from '../../../src/renderer/stores/utilityWorkspaceStore';

describe('JsonUtilityPanel', () => {
  beforeEach(async () => {
    initI18n('en');
    await i18next.changeLanguage('en');
    useUtilityOutputStore.getState().clearProvider();
    useUtilityWorkspaceStore.setState({
      activeUtilityId: 'json',
      pendingUtilityInput: null,
      toolListOpen: true,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('falls back to minified output and disables Pretty when indentation exceeds the cap', () => {
    render(<JsonUtilityPanel />);
    const input = screen.getByRole('textbox', { name: 'Input' });
    const prettyButton = screen.getByRole('button', { name: 'Pretty print' }) as HTMLButtonElement;
    const minifyButton = screen.getByRole('button', { name: 'Minify' }) as HTMLButtonElement;

    expect(prettyButton.disabled).toBe(false);

    const deepJson = '['.repeat(15_000) + '1' + ']'.repeat(15_000);
    fireEvent.change(input, { target: { value: deepJson } });

    const viewer = screen.getByTestId('json-viewer-output');
    expect(viewer.textContent).toBe(deepJson);
    expect(prettyButton.disabled).toBe(true);
    expect(minifyButton.disabled).toBe(false);
    expect(useUtilityOutputStore.getState().provider?.()).toBe(deepJson);
  });

  it('registers null output on invalid JSON and formatted output on valid JSON', () => {
    render(<JsonUtilityPanel />);
    const input = screen.getByRole('textbox', { name: 'Input' });

    expect(useUtilityOutputStore.getState().provider?.()).toContain('"name": "Lingua"');

    fireEvent.change(input, { target: { value: '{"broken":' } });
    expect(useUtilityOutputStore.getState().provider?.()).toBeNull();
  });
});
