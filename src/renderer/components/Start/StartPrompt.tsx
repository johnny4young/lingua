import { useCallback, useRef, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { isJavaScriptFamily } from '../../../shared/languageFamilies';
import { SEEDED_SCRATCHPAD_NAME, seededScratchpadTab } from '../../onboarding/seedScratchpad';
import { openHttpWorkspaceTab, openSqlWorkspaceTab } from '../../runtime/openWorkspaceTab';
import { useEditorStore } from '../../stores/editorStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { NEW_SCRATCH_LANGUAGE } from '../../stores/editorTabUtils';
import type { Language } from '../../types/language';
import { requestSqlQuery, requestSqlSample } from '../SqlWorkspace/pendingSqlSample';
import { Kbd } from '../ui/chrome';
import { AnswerPicture } from './AnswerPicture';
import { DotLeader } from '../ui/answer';
import { StartPromptEditor } from './StartPromptEditor';
import { answerFallback } from './answerLabels';
import { runsOnPause, type PromptAnswer } from './startPromptModel';
import { useStartPromptRun, type PromptRun } from './useStartPromptRun';

type PromptLanguage = 'javascript' | 'typescript' | 'python' | 'sql';

const PROMPT_LANGUAGES: readonly { readonly id: PromptLanguage; readonly short: string; readonly label: string }[] = [
  { id: 'javascript', short: 'JS', label: 'JavaScript' },
  { id: 'typescript', short: 'TS', label: 'TypeScript' },
  { id: 'python', short: 'Py', label: 'Python' },
  { id: 'sql', short: 'SQL', label: 'SQL' },
];

function placeholderFor(language: PromptLanguage, t: TFunction): string {
  if (language === 'sql') return t('start.prompt.placeholderSql');
  if (isJavaScriptFamily(language)) return t('start.prompt.placeholder');
  return t('start.prompt.placeholderPython');
}

const SAMPLE_REQUEST_URL = 'https://jsonplaceholder.typicode.com/todos/1';

function openSampleTable(): void {
  requestSqlSample();
  openSqlWorkspaceTab();
}

async function openSampleRequest(name: string): Promise<void> {
  const [{ useWorkspaceToolStore }, { createBlankHttpRequest }] = await Promise.all([
    import('../../stores/workspaceToolStore'),
    import('../../../shared/httpWorkspaceSchema'),
  ]);
  useWorkspaceToolStore.getState().createRequest({
    ...createBlankHttpRequest({ id: crypto.randomUUID(), name }),
    url: SAMPLE_REQUEST_URL,
  });
  openHttpWorkspaceTab();
}

function StarterChips() {
  const { t } = useTranslation();
  const starters = [
    { id: 'welcome', label: SEEDED_SCRATCHPAD_NAME, open: () => useEditorStore.getState().addTab(seededScratchpadTab()) },
    { id: 'sample-table', label: t('start.try.sampleTable'), open: openSampleTable },
    { id: 'sample-request', label: t('start.try.sampleRequest'), open: () => void openSampleRequest(t('start.try.sampleRequestName')) },
  ];
  return (
    <span className="flex flex-wrap items-center gap-2">
      <span>{t('start.try.label')}</span>
      {starters.map(starter => (
        <button
          key={starter.id}
          type="button"
          onClick={starter.open}
          data-testid={`start-try-${starter.id}`}
          className="start-chip focus-ring inline-flex items-center rounded-md bg-bg-panel-alt text-fg-muted transition-colors hover:text-fg-base"
        >
          {starter.label}
        </button>
      ))}
    </span>
  );
}

function valueTag({ answer, valueKind }: PromptAnswer, t: TFunction): string | undefined {
  if (!valueKind) return undefined;
  if (valueKind === 'array' && answer.total) return t('start.prompt.type.arrayCount', { count: answer.total });
  return t(`start.prompt.type.${valueKind}`);
}

/** `stale`: the line changed since this answer, so it reads dimmed; its text is unchanged, so it is not announced again. */
function PromptAnswerView({ shown, stale }: { shown: PromptAnswer; stale: boolean }) {
  const { t } = useTranslation();
  const { answer, valueKind } = shown;
  const tag = valueTag(shown, t);
  return (
    <span
      className="start-prompt-answer"
      role="status"
      data-testid="start-prompt-answer"
      data-status={answer.status}
      data-kind={valueKind}
      data-stale={stale ? '' : undefined}
    >
      <DotLeader />
      {tag ? <span className="start-prompt-tag">{tag}</span> : null}
      {answer.picture ? (
        <span className="start-prompt-picture">
          <AnswerPicture picture={answer.picture} barHeight={30} />
        </span>
      ) : null}
      <span className="start-prompt-value truncate font-mono">{answer.numeral || answerFallback(answer, t)}</span>
    </span>
  );
}

function hintKey(run: PromptRun, onPause: boolean, current: boolean): string | undefined {
  if (run.phase === 'busy') return 'start.prompt.busy';
  if (run.phase === 'running') return 'start.prompt.running';
  return onPause && current ? 'start.prompt.ranOnPause' : undefined;
}

/** One line that answers as you pause; Enter keeps it as a scratch file or opens SQL. */
export function StartPrompt() {
  const { t } = useTranslation();
  const [language, setLanguage] = useState<PromptLanguage>(
    NEW_SCRATCH_LANGUAGE === 'typescript'
      ? 'typescript'
      : NEW_SCRATCH_LANGUAGE === 'python'
        ? 'python'
        : 'javascript'
  );
  const [value, setValue] = useState('');
  const [textWidth, setTextWidth] = useState(0);
  const focusRef = useRef<(() => void) | null>(null);
  const isSql = language === 'sql';
  const runnerLanguage: Language = isSql ? NEW_SCRATCH_LANGUAGE : language;
  const { run, shown, edit, submit } = useStartPromptRun(runnerLanguage);
  const runPolicies = useSettingsStore(state => state.runPolicyByGroup);
  const onPause = !isSql && runsOnPause(runnerLanguage, runPolicies);
  const current = !isSql && run.phase === 'answered' && run.code === value;
  const visibleAnswer = isSql ? undefined : shown;
  const hint = isSql ? undefined : hintKey(run, onPause, current);

  const handleChange = useCallback(
    (next: string) => {
      setValue(next);
      if (!isSql) edit(next);
    },
    [edit, isSql]
  );
  const handleSubmit = useCallback(() => {
    if (isSql) {
      const trimmed = value.trim();
      if (!trimmed) return;
      requestSqlQuery(trimmed);
      openSqlWorkspaceTab();
      return;
    }
    submit(value);
  }, [isSql, submit, value]);
  const handleReady = useCallback((focus: () => void) => {
    focusRef.current = focus;
  }, []);
  // The whole card is the field's target, apart from its interactive controls.
  const focusField = (event: MouseEvent) => {
    if ((event.target as Element).closest('.monaco-editor, button, select')) return;
    event.preventDefault();
    focusRef.current?.();
  };

  return (
    <div className="start-prompt" data-testid="start-prompt" onMouseDown={focusField}>
      <div className="start-prompt-line">
        <span className="start-prompt-caret font-mono" aria-hidden>
          ›
        </span>
        <select
          aria-label={t('start.prompt.languageLabel')}
          data-testid="start-prompt-language"
          value={language}
          onChange={event => {
            setLanguage(event.target.value as PromptLanguage);
            focusRef.current?.();
          }}
          className="start-prompt-lang focus-ring shrink-0 rounded-md border border-border-subtle bg-bg-panel-alt px-1.5 py-0.5 font-mono text-[11.5px] font-semibold text-fg-muted transition-colors hover:border-border-strong hover:text-fg-base"
        >
          {PROMPT_LANGUAGES.map(option => (
            <option key={option.id} value={option.id} aria-label={option.label}>
              {option.short}
            </option>
          ))}
        </select>
        <div
          className="start-prompt-field"
          data-testid="start-prompt-input"
          data-sized={visibleAnswer ? '' : undefined}
          style={visibleAnswer ? { width: textWidth + 12 } : undefined}
        >
          <StartPromptEditor
            language={language}
            value={value}
            ariaLabel={t('start.prompt.label')}
            placeholder={placeholderFor(language, t)}
            onChange={handleChange}
            onSubmit={handleSubmit}
            onTextWidth={setTextWidth}
            onReady={handleReady}
          />
        </div>
        {visibleAnswer ? <PromptAnswerView shown={visibleAnswer} stale={!current} /> : null}
      </div>
      <div className="start-prompt-hints start-small text-fg-muted">
        {hint ? <span data-testid="start-prompt-hint">{t(hint)}</span> : null}
        {value.trim() ? (
          <span className="inline-flex items-center gap-2" data-testid="start-prompt-enter">
            <Kbd className="bg-transparent">↵</Kbd>
            {t(isSql ? 'start.prompt.openSql' : onPause || current ? 'start.prompt.keep' : 'start.prompt.run')}
          </span>
        ) : null}
        <span className="flex-1" />
        <StarterChips />
      </div>
    </div>
  );
}
