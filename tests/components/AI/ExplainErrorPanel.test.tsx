import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import i18next from 'i18next';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { initI18n } from '../../../src/renderer/i18n';
import { ExplainErrorPanel } from '../../../src/renderer/components/AI/ExplainErrorPanel';
import { useAiConfigStore } from '../../../src/renderer/stores/aiConfigStore';
import { useEditorStore } from '../../../src/renderer/stores/editorStore';
import { useExplainPanelStore, type ExplainTarget } from '../../../src/renderer/stores/explainPanelStore';
import { useResultStore } from '../../../src/renderer/stores/resultStore';
import { previewOf } from '../../../src/shared/ai/explainError';

const run = vi.fn();
vi.mock('../../../src/renderer/hooks/useEntitlement', () => ({ useEntitlement: () => true }));
vi.mock('../../../src/renderer/hooks/useRunner', () => ({ useRunner: () => ({ run, isRunning: false }) }));

const CODE = "const user = null;\nconst name = user.name;";
const FIX = "const user = null;\nconst name = user?.name;";
const target: ExplainTarget = { tabId: 't1', errorMessage: "TypeError: Cannot read properties of null (reading 'name')", line: 2, column: 19 };
const answer = (content: string) => vi.fn(async () => ({ ok: true as const, content }));

beforeAll(async () => {
  await initI18n('en');
  await i18next.changeLanguage('en');
});

beforeEach(() => {
  run.mockClear();
  localStorage.clear();
  const ai = useAiConfigStore.getState();
  ai.clear();
  ai.setMode('remote');
  ai.setEndpoint('https://api.example.com/v1/chat/completions');
  ai.setModel('m');
  ai.setApiKey('k');
  useEditorStore.getState().restoreTabs([{ id: 't1', name: 'greeting.js', language: 'javascript', content: CODE }] as never, 't1');
  useExplainPanelStore.setState({ target, pinned: false, threads: {} });
  useResultStore.setState({ scopeSnapshot: null });
});

describe('anchored explain panel', () => {
  it('switches between the two profiles and restarts from the consent preview', async () => {
    const impl = answer('Remote answer.');
    impl.mockResolvedValueOnce({ ok: true, content: 'Remote answer.' }).mockResolvedValueOnce({ ok: true, content: 'Local answer.' });
    render(<ExplainErrorPanel target={target} runChatCompletionImpl={impl} />);
    expect(screen.getByTestId('ai-explain-mode-caption').textContent).toBe('m at api.example.com');
    expect(screen.getByTestId('ai-explain-mode-local')).toHaveProperty('disabled', true);
    expect(screen.getByTestId('ai-explain-mode-local').getAttribute('title')).toContain('Pick a local model');
    fireEvent.click(screen.getByTestId('ai-explain-send'));
    await screen.findByText('Remote answer.');

    act(() => useAiConfigStore.getState().setProfile('local', { model: 'qwen' }));
    fireEvent.click(screen.getByTestId('ai-explain-mode-local'));
    expect(useAiConfigStore.getState().endpoint).toBe('http://localhost:11434/v1/chat/completions');
    expect(screen.getByTestId('ai-explain-mode-caption').textContent).toBe('qwen on localhost:11434 · nothing leaves this machine');
    expect(screen.getByTestId('ai-explain-send')).toBeTruthy();
    expect(screen.queryByText('Remote answer.')).toBeNull();
    fireEvent.click(screen.getByTestId('ai-explain-send'));
    await screen.findByText('Local answer.');

    // Each mode keeps its own thread.
    fireEvent.click(screen.getByTestId('ai-explain-mode-remote'));
    expect(screen.getByText('Remote answer.')).toBeTruthy();
    fireEvent.click(screen.getByTestId('ai-explain-mode-local'));
    expect(screen.getByText('Local answer.')).toBeTruthy();
    expect(impl).toHaveBeenCalledTimes(2);
  });

  it('says Local reaches only this machine when its endpoint is another host', () => {
    act(() => {
      useAiConfigStore.getState().setMode('local');
      useAiConfigStore.getState().setEndpoint('http://192.168.1.20:11434/v1/chat/completions');
      useAiConfigStore.getState().setModel('qwen');
    });
    render(<ExplainErrorPanel target={target} runChatCompletionImpl={answer('x')} />);
    expect(screen.getByTestId('ai-explain-unconfigured').textContent).toContain('Local reaches only localhost or 127.0.0.1');
  });

  it('names what the active profile is missing', () => {
    act(() => useAiConfigStore.getState().setMode('local'));
    render(<ExplainErrorPanel target={target} runChatCompletionImpl={answer('x')} />);
    expect(screen.getByTestId('ai-explain-unconfigured').textContent).toContain('Pick a local model');
    expect(screen.queryByTestId('ai-explain-mode-caption')).toBeNull();
    expect(screen.getByTestId('ai-explain-mode-remote')).toHaveProperty('disabled', false);
  });

  it('explains why an Ollama cloud model on loopback is blocked and hides the local-only caption', () => {
    act(() => {
      useAiConfigStore.getState().setMode('local');
      useAiConfigStore.getState().setModel('gemma4:cloud');
    });
    const { unmount } = render(<ExplainErrorPanel target={target} runChatCompletionImpl={answer('x')} />);
    expect(screen.getByTestId('ai-explain-unconfigured').textContent).toContain('Ollama cloud');
    expect(screen.queryByTestId('ai-explain-mode-caption')).toBeNull();
    unmount();

    act(() => {
      useAiConfigStore.getState().setMode('remote');
      useAiConfigStore.getState().setEndpoint('http://localhost:11434/v1/chat/completions');
      useAiConfigStore.getState().setApiKey('sk-test');
      useAiConfigStore.getState().setModel('gemma4:cloud');
    });
    render(<ExplainErrorPanel target={target} runChatCompletionImpl={answer('x')} />);
    expect(screen.getByTestId('ai-explain-unconfigured').textContent).toContain('Ollama cloud');
    expect(screen.queryByTestId('ai-explain-mode-caption')).toBeNull();
  });

  it('retries a failed first attempt from a preview of the current code', async () => {
    const edited = "const user = { name: 'Ada' };\nconst name = user.name;";
    const impl = vi.fn()
      .mockResolvedValueOnce({ ok: false, kind: 'network', message: 'Synthetic failure' })
      .mockResolvedValue({ ok: true, content: 'Synthetic answer.' });
    render(<ExplainErrorPanel target={target} runChatCompletionImpl={impl} />);
    fireEvent.click(screen.getByTestId('ai-explain-send'));
    await screen.findByTestId('ai-explain-error');
    expect(useExplainPanelStore.getState().threadFor('t1', target.errorMessage, useAiConfigStore.getState().endpoint)).toEqual([]);
    expect(screen.queryByTestId('ai-explain-followup-input')).toBeNull();
    act(() => useEditorStore.getState().updateContent('t1', edited));
    fireEvent.click(screen.getByTestId('ai-explain-retry'));
    const preview = screen.getByTestId('ai-explain-preview').textContent;
    expect(preview).toContain(edited);
    expect(preview).not.toContain(CODE);
    expect(impl).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('ai-explain-send'));
    await screen.findByText('Synthetic answer.');
    const messages = impl.mock.calls[1]![0].messages;
    expect(preview).toBe(previewOf(messages));
    expect(useExplainPanelStore.getState().threadFor('t1', target.errorMessage, useAiConfigStore.getState().endpoint)).toEqual([
      ...messages, { role: 'assistant', content: 'Synthetic answer.' },
    ]);
  });

  it('reopens a failed first attempt at the consent preview', async () => {
    const impl = vi.fn().mockResolvedValue({ ok: false, kind: 'network', message: 'Synthetic failure' });
    const { unmount } = render(<ExplainErrorPanel target={target} runChatCompletionImpl={impl} />);
    fireEvent.click(screen.getByTestId('ai-explain-send'));
    await screen.findByTestId('ai-explain-error');
    unmount();
    render(<ExplainErrorPanel target={target} runChatCompletionImpl={impl} />);
    expect(screen.getByTestId('ai-explain-send')).toBeTruthy();
    expect(screen.getByTestId('ai-explain-preview').textContent).toContain(CODE);
  });

  it('names the file and line and sends nothing until Send', () => {
    const impl = answer('x');
    render(<ExplainErrorPanel target={target} runChatCompletionImpl={impl} />);
    expect(screen.getByRole('complementary', { name: 'Explain this error' }).textContent).toContain('greeting.js:2');
    expect(screen.getByTestId('ai-explain-preview').textContent).toContain('user.name');
    expect(impl).not.toHaveBeenCalled();
  });

  it('adds the last run values only when asked, with secret names redacted', () => {
    useResultStore.setState({
      scopeSnapshot: {
        language: 'javascript',
        capturedAt: 1,
        variables: [
          { name: 'user', value: { kind: 'primitive', type: 'null', repr: 'null' } },
          { name: 'apiToken', value: { kind: 'primitive', type: 'string', repr: '"abc"' } },
        ],
      },
    });
    render(<ExplainErrorPanel target={target} runChatCompletionImpl={answer('x')} />);
    expect(screen.getByTestId('ai-explain-preview').textContent).not.toContain('Runtime values');
    fireEvent.click(screen.getByTestId('ai-explain-include-values'));
    expect(screen.getByTestId('ai-explain-preview').textContent).toContain('Runtime values:\nuser = null\napiToken = <redacted>');
    expect(screen.getByTestId('ai-explain-redacted').textContent).toBe('· 1 secret redacted');
  });

  it('keeps the thread with the tab, so reopening shows the answer without sending again', async () => {
    const impl = answer('Use optional chaining.');
    const { unmount } = render(<ExplainErrorPanel target={target} runChatCompletionImpl={impl} />);
    fireEvent.click(screen.getByTestId('ai-explain-send'));
    await screen.findByText('Use optional chaining.');
    unmount();
    render(<ExplainErrorPanel target={target} runChatCompletionImpl={impl} />);
    expect(screen.getByText('Use optional chaining.')).toBeTruthy();
    expect(screen.queryByTestId('ai-explain-send')).toBeNull();
    expect(impl).toHaveBeenCalledTimes(1);
  });

  it('shows the payload that was sent once the code changes after Send', async () => {
    render(<ExplainErrorPanel target={target} runChatCompletionImpl={answer('Answer.')} />);
    fireEvent.click(screen.getByTestId('ai-explain-send'));
    await screen.findByText('Answer.');
    act(() => useEditorStore.getState().updateContent('t1', 'const totallyNew = 1;'));
    expect(screen.getByTestId('ai-explain-preview').textContent).toContain('user.name');
    expect(screen.getByTestId('ai-explain-preview').textContent).not.toContain('totallyNew');
  });

  it('applies a fix with or without a re-run', async () => {
    render(<ExplainErrorPanel target={target} runChatCompletionImpl={answer(`Fix:\n\n\`\`\`javascript\n${FIX}\n\`\`\``)} />);
    fireEvent.click(screen.getByTestId('ai-explain-send'));
    fireEvent.click(await screen.findByTestId('ai-explain-apply-only'));
    expect(screen.getByText(/without running it/)).toBeTruthy();
    fireEvent.click(screen.getByTestId('ai-explain-apply-confirm'));
    expect(useEditorStore.getState().tabs[0]!.content).toBe(FIX);
    expect(run).not.toHaveBeenCalled();
    act(() => useEditorStore.getState().updateContent('t1', CODE));
    fireEvent.click(screen.getByTestId('ai-explain-apply'));
    fireEvent.click(screen.getByTestId('ai-explain-apply-confirm'));
    expect(run).toHaveBeenCalledTimes(1);    // The code now matches the suggestion, so there is nothing left to apply.
    expect(screen.queryByTestId('ai-explain-apply')).toBeNull();
  });

  it('keeps only the vote and the error kind on this device', async () => {
    render(<ExplainErrorPanel target={target} runChatCompletionImpl={answer('Answer.')} />);
    fireEvent.click(screen.getByTestId('ai-explain-send'));
    fireEvent.click(await screen.findByTestId('ai-explain-not-helpful'));
    expect(screen.getByTestId('ai-explain-not-helpful').getAttribute('aria-pressed')).toBe('true');
    const stored = JSON.parse(localStorage.getItem('lingua-explain-ratings') ?? '[]') as Record<string, unknown>[];
    expect(stored).toEqual([{ at: expect.any(Number), kind: 'TypeError', vote: 'not-helpful' }]);
  });

  it('asks a suggested follow-up with the conversation so far', async () => {
    const impl = answer('Answer.');
    render(<ExplainErrorPanel target={target} runChatCompletionImpl={impl} />);
    fireEvent.click(screen.getByTestId('ai-explain-send'));
    fireEvent.click((await screen.findAllByTestId('ai-explain-chip'))[0]!);
    await waitFor(() => expect(impl).toHaveBeenCalledTimes(2));
    const second = (impl.mock.calls[1] as unknown as [{ messages: { content: string }[] }])[0].messages;
    expect(second.at(-1)?.content).toBe('Why does this happen?');
  });

  it('pins and closes with Escape', () => {
    render(<ExplainErrorPanel target={target} runChatCompletionImpl={answer('x')} />);
    fireEvent.click(screen.getByTestId('ai-explain-panel-pin'));
    expect(useExplainPanelStore.getState().pinned).toBe(true);
    fireEvent.keyDown(screen.getByTestId('ai-explain-panel'), { key: 'Escape' });
    expect(useExplainPanelStore.getState().target).toBeNull();
  });
});
