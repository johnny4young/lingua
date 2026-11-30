import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { createDefaultTab, useEditorStore } from '../../stores/editorStore';
import { useUIStore } from '../../stores/uiStore';
import { BUILT_IN_TEMPLATES, resolveTemplateDescription, resolveTemplateFileStem, type Template } from '../../data/templates';
import type { Language } from '../../types/language';
import { extensionForLanguage, languageCapabilityBadgeKey, languageLabel } from '../../utils/languageMeta';
import { openDownloadsPage } from '../../utils/openPricingPage';
import { cn } from '../../utils/cn';
import { emitCommand } from '../../stores/commandBus';
import { LanguageSquare } from '../ui/LanguageSquare';
import { SectionHeading } from './StartParts';
import { DotLeader } from '../ui/answer';
import { isWebShell, templateLanguages, templateRows } from './startModel';

const FILTER_LANGUAGES = templateLanguages(BUILT_IN_TEMPLATES);

function openTemplate(template: Template, isWeb: boolean, uiLanguage: string): void {
  if (isWeb && languageCapabilityBadgeKey(template.language) === 'language.capability.desktopOnly') {
    useUIStore.getState().pushStatusNotice({
      tone: 'info',
      priority: 'high',
      messageKey: 'desktopOnly.notice',
      values: { language: languageLabel(template.language) },
      actions: [{ labelKey: 'desktopOnly.downloadAction', onClick: () => void openDownloadsPage(uiLanguage) }],
    });
    return;
  }
  const tab = createDefaultTab(template.language);
  useEditorStore.getState().addTab({
    ...tab,
    content: template.code,
    name: `${resolveTemplateFileStem(template)}.${extensionForLanguage(template.language)}`,
  });
}

/** The built-in templates as a contents list: one row per title, a badge per language. */
export function StartTemplates() {
  const { t, i18n } = useTranslation();
  const [filter, setFilter] = useState<Language | null>(null);
  const rows = useMemo(() => templateRows(BUILT_IN_TEMPLATES, t, filter), [t, filter]);
  const isWeb = isWebShell();
  const filters: Array<{ value: Language | null; label: string }> = [
    { value: null, label: t('start.templates.all') },
    ...FILTER_LANGUAGES.map(language => ({ value: language, label: languageLabel(language) })),
  ];

  return (
    <section className="start-section" aria-labelledby="start-templates-title" data-testid="start-templates">
      <SectionHeading
        id="start-templates-title"
        title={t('start.templates.title')}
        detail={String(BUILT_IN_TEMPLATES.length)}
        action={
          <span className="flex flex-wrap items-baseline justify-end gap-x-3 gap-y-1 text-[12.5px]">
            <span role="group" aria-label={t('start.templates.filter')} className="flex flex-wrap justify-end gap-x-3">
              {filters.map(option => {
                const active = option.value === filter;
                return (
                  <button
                    key={option.value ?? 'all'}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setFilter(option.value)}
                    data-testid={`start-templates-filter-${option.value ?? 'all'}`}
                    className={cn(
                      'rounded-sm transition-colors focus-ring',
                      active ? 'font-semibold text-fg-base' : 'text-fg-muted hover:text-fg-base'
                    )}
                  >
                    {option.label}
                  </button>
                );
              })}
            </span>
            {isWeb ? null : (
              <span className="flex items-baseline gap-x-3">
                <span aria-hidden className="text-fg-subtle">
                  ·
                </span>
                <button
                  type="button"
                  aria-haspopup="dialog"
                  onClick={() => emitCommand('overlay.openProjectTemplates')}
                  data-testid="start-templates-projects"
                  className="whitespace-nowrap rounded-sm text-fg-muted transition-colors hover:text-fg-base focus-ring"
                >
                  {t('start.templates.projects')}
                </button>
              </span>
            )}
          </span>
        }
      />
      <ul className="start-templates-list start-rule" data-testid="start-templates-list">
        {rows.map(row => (
          <li key={row.label} className="start-template flex h-[34px] min-w-0 items-center whitespace-nowrap">
            <span className="min-w-0 truncate font-medium text-fg-base" title={resolveTemplateDescription(row.templates[0]!, t)}>
              {row.label}
            </span>
            <DotLeader />
            <span className="flex shrink-0 gap-1">
              {row.templates.map(template => (
                <button
                  key={template.id}
                  type="button"
                  onClick={() => openTemplate(template, isWeb, i18n.language)}
                  aria-label={t('start.templates.open', { name: row.label, language: languageLabel(template.language) })}
                  data-testid={`start-template-${template.id}`}
                  className="focus-ring rounded-md"
                >
                  <LanguageSquare language={template.language} />
                </button>
              ))}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
