/**
 * Settings → AI "Detect local AI (Ollama)". Verifies the
 * zero-config path: a reachable local server fills the endpoint and lists
 * local models to pick while excluding Ollama cloud models; an unreachable
 * one shows the honest failure copy. All network is stubbed via fetchImpl.
 */

import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import i18next from 'i18next';
import { initI18n } from '../../../src/renderer/i18n';
import { AiSection } from '../../../src/renderer/components/Settings/AiSection';
import { useAiConfigStore } from '../../../src/renderer/stores/aiConfigStore';

let entitled = true;
vi.mock('../../../src/renderer/hooks/useEntitlement', () => ({
  useEntitlement: () => entitled,
}));

interface TagEntry {
  name?: string;
  model?: string;
  remote_host?: string;
  remote_model?: string;
}

function tagsResponse(models: readonly (string | TagEntry)[]): Response {
  return new Response(
    JSON.stringify({
      models: models.map((entry) =>
        typeof entry === 'string' ? { name: entry, model: entry } : entry
      ),
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

describe('AiSection — detect local AI', () => {
  beforeAll(async () => {
    await initI18n('en');
    await i18next.changeLanguage('en');
  });
  beforeEach(() => {
    entitled = true;
    useAiConfigStore.getState().clear();
  });

  it('queries /api/tags, switches to Local with no key, and lists only local models', async () => {
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
      expect(String(url)).toBe('http://localhost:11434/api/tags');
      return tagsResponse([
        'qwen3-coder:latest',
        'gpt-oss:20b',
        'gemma4:cloud',
        'gpt-oss:120b-cloud',
        { name: 'my-alias:latest', remote_host: 'https://ollama.com:443' },
        { model: 'remote-coder:latest', remote_model: 'qwen3-coder:480b' },
      ]);
    }) as unknown as typeof fetch;
    render(<AiSection fetchImpl={fetchImpl} />);

    fireEvent.click(screen.getByTestId('ai-settings-detect'));
    await waitFor(() =>
      expect(screen.getByTestId('ai-settings-detect-models')).toBeTruthy()
    );

    const state = useAiConfigStore.getState();
    expect(state.mode).toBe('local');
    expect(state.endpoint).toBe('http://localhost:11434/v1/chat/completions');
    expect(state.apiKey).toBe('');
    expect(screen.queryByTestId('ai-settings-key')).toBeNull();

    const chips = screen.getAllByTestId('ai-settings-detect-model');
    expect(chips.map((c) => c.textContent)).toEqual([
      'qwen3-coder:latest',
      'gpt-oss:20b',
    ]);
    expect(screen.getByTestId('ai-settings-detect-cloud-skipped')).toBeTruthy();
    fireEvent.click(chips[1]!);
    expect(useAiConfigStore.getState().model).toBe('gpt-oss:20b');
  });

  it('shows the only-cloud notice without changing stored config when Ollama has only cloud models', async () => {
    useAiConfigStore.getState().setEndpoint('https://api.example.com/v1/chat/completions');
    useAiConfigStore.getState().setModel('gpt-4o-mini');
    const fetchImpl = vi.fn(async () =>
      tagsResponse([
        'gemma4:cloud',
        { name: 'aliased:latest', remote_host: 'https://ollama.com:443' },
      ])
    ) as unknown as typeof fetch;
    render(<AiSection fetchImpl={fetchImpl} />);

    fireEvent.click(screen.getByTestId('ai-settings-detect'));
    await waitFor(() =>
      expect(screen.getByTestId('ai-settings-detect-only-cloud')).toBeTruthy()
    );
    expect(useAiConfigStore.getState().mode).toBe('remote');
    expect(useAiConfigStore.getState().endpoint).toBe('https://api.example.com/v1/chat/completions');
    expect(useAiConfigStore.getState().model).toBe('gpt-4o-mini');
  });

  it('keeps the My endpoint key and profile when Local is detected', async () => {
    useAiConfigStore.getState().setApiKey('sk-mine');
    const fetchImpl = vi.fn(async () =>
      tagsResponse(['llama3'])
    ) as unknown as typeof fetch;
    render(<AiSection fetchImpl={fetchImpl} />);
    fireEvent.click(screen.getByTestId('ai-settings-detect'));
    await waitFor(() =>
      expect(screen.getByTestId('ai-settings-detect-models')).toBeTruthy()
    );
    expect(screen.queryByTestId('ai-settings-detect-cloud-skipped')).toBeNull();
    expect(useAiConfigStore.getState().remoteApiKey).toBe('sk-mine');
    fireEvent.click(screen.getByTestId('ai-settings-mode-remote'));
    expect(useAiConfigStore.getState().apiKey).toBe('sk-mine');
    expect((screen.getByTestId('ai-settings-key') as HTMLInputElement).value).toBe('sk-mine');
  });

  it('shows the failure copy when no server answers', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof fetch;
    render(<AiSection fetchImpl={fetchImpl} />);
    fireEvent.click(screen.getByTestId('ai-settings-detect'));
    await waitFor(() =>
      expect(screen.getByTestId('ai-settings-detect-failed')).toBeTruthy()
    );
    expect(useAiConfigStore.getState().endpoint).toBe('');
  });

  it('shows failure and leaves stored config unchanged when /api/tags returns 404 or non-Ollama JSON without falling back to /v1/models', async () => {
    const fetch404 = vi.fn(async () => new Response('not found', { status: 404 })) as unknown as typeof fetch;
    const { unmount } = render(<AiSection fetchImpl={fetch404} />);
    fireEvent.click(screen.getByTestId('ai-settings-detect'));
    await waitFor(() =>
      expect(screen.getByTestId('ai-settings-detect-failed')).toBeTruthy()
    );
    expect(fetch404).toHaveBeenCalledTimes(1);
    expect(useAiConfigStore.getState().endpoint).toBe('');
    unmount();

    const fetchOpenAi = vi.fn(async () =>
      new Response(JSON.stringify({ object: 'list', data: [{ id: 'llama3' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    ) as unknown as typeof fetch;
    render(<AiSection fetchImpl={fetchOpenAi} />);
    fireEvent.click(screen.getByTestId('ai-settings-detect'));
    await waitFor(() =>
      expect(screen.getByTestId('ai-settings-detect-failed')).toBeTruthy()
    );
    expect(fetchOpenAi).toHaveBeenCalledTimes(1);
    expect(useAiConfigStore.getState().endpoint).toBe('');
  });

  it('treats an empty model list as a failure', async () => {
    const fetchImpl = vi.fn(async () =>
      tagsResponse([])
    ) as unknown as typeof fetch;
    render(<AiSection fetchImpl={fetchImpl} />);
    fireEvent.click(screen.getByTestId('ai-settings-detect'));
    await waitFor(() =>
      expect(screen.getByTestId('ai-settings-detect-failed')).toBeTruthy()
    );
  });

  it('shows an inline warning for a loopback cloud model in Local or My endpoint, but not for a remote HTTPS host', () => {
    render(<AiSection />);

    fireEvent.click(screen.getByTestId('ai-settings-mode-local'));
    fireEvent.change(screen.getByTestId('ai-settings-model'), { target: { value: 'gemma4:cloud' } });
    expect(screen.getByTestId('ai-settings-cloud-model-warning')).toBeTruthy();

    fireEvent.click(screen.getByTestId('ai-settings-mode-remote'));
    fireEvent.change(screen.getByTestId('ai-settings-endpoint'), {
      target: { value: 'http://localhost:11434/v1/chat/completions' },
    });
    fireEvent.change(screen.getByTestId('ai-settings-model'), { target: { value: 'gpt-oss:120b-cloud' } });
    expect(screen.getByTestId('ai-settings-cloud-model-warning')).toBeTruthy();

    fireEvent.change(screen.getByTestId('ai-settings-endpoint'), {
      target: { value: 'https://[::1]:11434/v1/chat/completions' },
    });
    expect(screen.getByTestId('ai-settings-cloud-model-warning')).toBeTruthy();

    fireEvent.change(screen.getByTestId('ai-settings-endpoint'), {
      target: { value: 'https://ollama.com/v1/chat/completions' },
    });
    expect(screen.queryByTestId('ai-settings-cloud-model-warning')).toBeNull();
  });

  it('fails closed without buffering unbounded bytes when /api/tags exceeds 2 MiB', async () => {
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    let pulled = 0;
    let cancelled = false;
    const fetchImpl = vi.fn(async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1;
          if (pulled > 100) {
            controller.close();
            return;
          }
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    render(<AiSection fetchImpl={fetchImpl} />);
    fireEvent.click(screen.getByTestId('ai-settings-detect'));
    await waitFor(() =>
      expect(screen.getByTestId('ai-settings-detect-failed')).toBeTruthy()
    );
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(50);
    expect(useAiConfigStore.getState().endpoint).toBe('');
  });
});
