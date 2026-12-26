/**
 * Settings → AI. BYO-API-key entry for the "Explain
 * this error" feature. Gated by `LOCAL_AI`. Values live in the isolated
 * `aiConfigStore` (persist boundary `lingua-ai`) — never in the settings blob,
 * exports, capsules, or telemetry.
 *
 * UX pack — "Detect local AI": one click probes the conventional Ollama
 * port (11434, `/api/tags`), fills the Local endpoint, and lists only local
 * installed models (excluding Ollama cloud models and remote aliases). This is
 * the zero-config path for the privacy-first user the feature is aimed at. On
 * web production builds the CSP blocks plain-http localhost — the failure
 * copy says so honestly (works in dev and on desktop).
 */

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { parseOllamaTags } from '../../../shared/ai/ollamaLocality';
import { SecretStorageNote } from '../ui/SecretStorageNote';
import { SettingsSection } from '../ui/SpecRow';
import { AI_MODES, DEFAULT_LOCAL_AI_ENDPOINT, useAiConfigStore } from '../../stores/aiConfigStore';
import { readAiResponseBody } from '../../runtime/aiResponseBody';
import { useEntitlement } from '../../hooks/useEntitlement';
import { isLoopbackCloudModel } from '../../utils/loopbackHost';

const OLLAMA_TAGS_URL = 'http://localhost:11434/api/tags';
/** A local server answers in milliseconds; don't hang the Settings pane. */
const DETECT_TIMEOUT_MS = 3000;

type DetectState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'detecting' }
  | { readonly kind: 'found'; readonly models: readonly string[]; readonly skippedCloud: boolean }
  | { readonly kind: 'only-cloud' }
  | { readonly kind: 'failed' };

export interface AiSectionProps {
  /** Test seam: override fetch so tests never touch the network. */
  readonly fetchImpl?: typeof fetch;
}

export function AiSection({ fetchImpl }: AiSectionProps = {}) {
  const { t } = useTranslation();
  const entitled = useEntitlement('LOCAL_AI');
  const mode = useAiConfigStore((s) => s.mode);
  const setMode = useAiConfigStore((s) => s.setMode);
  const endpoint = useAiConfigStore((s) => s.endpoint);
  const apiKey = useAiConfigStore((s) => s.remoteApiKey);
  const model = useAiConfigStore((s) => s.model);
  const setEndpoint = useAiConfigStore((s) => s.setEndpoint);
  const setApiKey = useAiConfigStore((s) => s.setApiKey);
  const setModel = useAiConfigStore((s) => s.setModel);
  const clear = useAiConfigStore((s) => s.clear);
  const [detect, setDetect] = useState<DetectState>({ kind: 'idle' });

  async function handleDetect(): Promise<void> {
    setDetect({ kind: 'detecting' });
    const doFetch = fetchImpl ?? globalThis.fetch.bind(globalThis);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DETECT_TIMEOUT_MS);
    try {
      const response = await doFetch(OLLAMA_TAGS_URL, {
        cache: 'no-store',
        redirect: 'error',
        signal: controller.signal,
      });
      if (!response.ok) {
        setDetect({ kind: 'failed' });
        return;
      }
      const rawBody = await readAiResponseBody(response, controller.signal, () => {});
      const parsed = parseOllamaTags(JSON.parse(rawBody));
      if (parsed === null) {
        setDetect({ kind: 'failed' });
        return;
      }
      const localModels = parsed.filter((entry) => !entry.isRemote).map((entry) => entry.id);
      const skippedCloud = parsed.some((entry) => entry.isRemote);
      if (localModels.length > 0) {
        // A reachable server is the Local profile; the model stays the user's pick.
        setMode('local');
        setEndpoint(DEFAULT_LOCAL_AI_ENDPOINT);
        setDetect({ kind: 'found', models: localModels, skippedCloud });
      } else if (skippedCloud) {
        setDetect({ kind: 'only-cloud' });
      } else {
        setDetect({ kind: 'failed' });
      }
    } catch {
      setDetect({ kind: 'failed' });
    } finally {
      clearTimeout(timer);
    }
  }

  return (
    <SettingsSection
      eyebrow={t('ai.settings.title')}
      description={t('ai.settings.description')}
    >
      {!entitled ? (
        <p data-testid="ai-settings-upsell" className="text-caption text-fg-muted">
          {t('ai.settings.upsell')}
        </p>
      ) : (
        <div className="grid gap-3" data-testid="ai-settings-form">
          <div className="grid gap-1">
            <span className="text-caption font-medium text-fg-base">{t('ai.settings.mode.label')}</span>
            <div role="radiogroup" aria-label={t('ai.settings.mode.label')} className="inline-flex w-fit rounded-lg border border-border-subtle bg-bg-inset p-0.5">
              {AI_MODES.map((option) => (
                <button
                  key={option}
                  type="button"
                  role="radio"
                  aria-checked={mode === option}
                  data-testid={`ai-settings-mode-${option}`}
                  onClick={() => setMode(option)}
                  className={`focus-ring h-6 rounded-md px-2.5 text-caption font-medium ${
                    mode === option ? 'bg-bg-panel text-fg-base shadow-e1' : 'text-fg-muted hover:text-fg-base'
                  }`}
                >
                  {t(`ai.settings.mode.${option}`)}
                </button>
              ))}
            </div>
            <p className="text-caption text-fg-subtle">{t(`ai.settings.mode.${mode}Hint`)}</p>
          </div>
          <label className="grid gap-1 text-caption font-medium text-fg-base">
            <span>{t('ai.settings.endpointLabel')}</span>
            <input
              type="url"
              className="field-shell"
              placeholder={mode === 'local' ? DEFAULT_LOCAL_AI_ENDPOINT : t('ai.settings.endpointPlaceholder')}
              value={endpoint}
              onChange={(e) => setEndpoint(e.target.value)}
              data-testid="ai-settings-endpoint"
            />
          </label>
          {mode === 'remote' ? (
            <label className="grid gap-1 text-caption font-medium text-fg-base">
              <span>{t('ai.settings.apiKeyLabel')}</span>
              <input
                type="password"
                autoComplete="off"
                className="field-shell"
                placeholder={t('ai.settings.apiKeyPlaceholder')}
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                data-testid="ai-settings-key"
              />
            </label>
          ) : null}
          <label className="grid gap-1 text-caption font-medium text-fg-base">
            <span>{t('ai.settings.modelLabel')}</span>
            <input
              type="text"
              className="field-shell"
              placeholder={t('ai.settings.modelPlaceholder')}
              value={model}
              onChange={(e) => setModel(e.target.value)}
              data-testid="ai-settings-model"
            />
          </label>
          {isLoopbackCloudModel(endpoint, model) ? (
            <p
              role="alert"
              data-testid="ai-settings-cloud-model-warning"
              className="text-caption text-warning"
            >
              {t('ai.settings.cloudModelRefused')}
            </p>
          ) : null}
          <div className="space-y-2">
            <button
              type="button"
              onClick={() => void handleDetect()}
              disabled={detect.kind === 'detecting'}
              data-testid="ai-settings-detect"
              className="focus-ring rounded border border-border px-3 py-1.5 text-caption text-fg-muted hover:text-fg-base disabled:opacity-40"
            >
              {detect.kind === 'detecting'
                ? t('ai.settings.detecting')
                : t('ai.settings.detect')}
            </button>
            {detect.kind === 'failed' ? (
              <p
                data-testid="ai-settings-detect-failed"
                className="text-caption text-warning"
              >
                {t('ai.settings.detectFailed')}
              </p>
            ) : null}
            {detect.kind === 'only-cloud' ? (
              <p
                data-testid="ai-settings-detect-only-cloud"
                className="text-caption text-warning"
              >
                {t('ai.settings.detectOnlyCloud')}
              </p>
            ) : null}
            {detect.kind === 'found' ? (
              <div data-testid="ai-settings-detect-models" className="space-y-1">
                <p className="text-caption text-fg-subtle">
                  {t('ai.settings.detectFound')}
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {detect.models.map((id) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setModel(id)}
                      data-testid="ai-settings-detect-model"
                      aria-pressed={model === id}
                      className={`focus-ring rounded border px-2 py-1 font-mono text-micro ${
                        model === id
                          ? 'border-accent text-fg-base'
                          : 'border-border text-fg-muted hover:text-fg-base'
                      }`}
                    >
                      {id}
                    </button>
                  ))}
                </div>
                {detect.skippedCloud ? (
                  <p
                    data-testid="ai-settings-detect-cloud-skipped"
                    className="text-caption text-fg-subtle"
                  >
                    {t('ai.settings.detectCloudSkipped')}
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
          {mode === 'remote' ? <SecretStorageNote testId="ai-settings-secret-storage" /> : null}
          <p className="text-caption text-fg-subtle">
            {t('ai.settings.storedLocally')}
          </p>
          <p className="text-caption text-fg-subtle">{t('ai.settings.corsNote')}</p>
          <div>
            <button
              type="button"
              onClick={clear}
              data-testid="ai-settings-clear"
              className="focus-ring rounded border border-border px-3 py-1.5 text-caption text-fg-muted hover:text-fg-base"
            >
              {t('ai.settings.clear')}
            </button>
          </div>
        </div>
      )}
    </SettingsSection>
  );
}
