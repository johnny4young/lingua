import {
  FieldLabel,
  PanelSection,
  StatusMessage,
  UtilityToolbar,
  UtilityTextarea,
} from '../panelPrimitives';
import { JsonSyntaxOutput } from '../JsonSyntaxOutput';
import { useCallback, useMemo, useState } from 'react';
import { usePendingUtilityInput } from '../usePendingUtilityInput';
import { useTranslation } from 'react-i18next';
import { useRegisterUtilityOutput } from '../../../hooks/useRegisterUtilityOutput';
import { CopyButton } from '../CopyButton';
import { analyzeJson } from '../../../utils/developerUtilities';

export function JsonUtilityPanel() {
  const { t } = useTranslation();
  const [input, setInput] = useState('{\n  "name": "Lingua",\n  "tools": ["json", "base64"]\n}');
  // Seed from a smart-pasted JSON snippet.
  usePendingUtilityInput('json', setInput);
  const analysis = useMemo(() => analyzeJson(input), [input]);
  const displayOutput = analysis.formatted ?? analysis.minified ?? null;

  // Register the formatted (or minified fallback when indentation is capped)
  // JSON as the panel's canonical output for Cmd+Shift+C / Cmd+Alt+R.
  // Invalid in-progress edits surface null so the shortcut shows the
  // empty-output toast instead of copying malformed JSON.
  const registerOutput = useCallback(() => displayOutput, [displayOutput]);
  useRegisterUtilityOutput(registerOutput);

  // Apply re-formats the input. For valid JSON the
  // visible output is unchanged (the live memo already produced it),
  // but the success toast confirms the gesture from the keyboard.
  const runApply = useCallback(() => {
    if (analysis.formatted) setInput(analysis.formatted);
  }, [analysis.formatted]);

  return (
    <div className="grid gap-4 xl:grid-cols-[minmax(18rem,0.75fr)_minmax(32rem,1.45fr)] 2xl:grid-cols-[minmax(20rem,0.65fr)_minmax(42rem,1.7fr)]">
      <PanelSection
        title={t('utilities.tool.json.title')}
      >
        <div className="grid gap-2">
          <FieldLabel>{t('utilities.field.input')}</FieldLabel>
          <UtilityTextarea
            aria-label={t('utilities.field.input')}
            value={input}
            onChange={event => setInput(event.target.value)}
            className="min-h-[18rem] font-mono"
          />
        </div>
        {analysis.errorKey ? (
          <StatusMessage message={t(analysis.errorKey)} tone="error" />
        ) : (
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              className="button-secondary"
              disabled={analysis.formatted === null}
              onClick={() => setInput(analysis.formatted ?? input)}
            >
              {t('utilities.tool.json.actions.pretty')}
            </button>
            <button
              type="button"
              className="button-secondary"
              onClick={() => setInput(analysis.minified ?? input)}
            >
              {t('utilities.tool.json.actions.minify')}
            </button>
            <CopyButton value={input} testid="json-input-copy" disabled={!input} />
          </div>
        )}
        <UtilityToolbar utilityId="json" primary={input} run={runApply} setPrimary={setInput} />
      </PanelSection>

      <PanelSection
        title={t('utilities.tool.json.viewerTitle')}
      >
        {analysis.errorKey ? (
          <StatusMessage message={t('utilities.tool.json.invalid')} tone="error" />
        ) : analysis.parsed === null ? (
          <StatusMessage message={t('utilities.tool.json.empty')} />
        ) : (
          <JsonSyntaxOutput
            ariaLabel={t('utilities.tool.json.viewerTitle')}
            testid="json-viewer-output"
            value={displayOutput ?? ''}
            className="max-h-[34rem]"
          />
        )}
      </PanelSection>
    </div>
  );
}
