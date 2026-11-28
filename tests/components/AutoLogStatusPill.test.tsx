import { cleanup, render, screen } from '@testing-library/react';
import i18next from 'i18next';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initI18n } from '@/i18n';
import { AutoLogStatusPill } from '@/components/Editor/AutoLogStatusPill';

describe('AutoLogStatusPill', () => {
  beforeEach(async () => {
    initI18n('en');
    await i18next.changeLanguage('en');
  });
  afterEach(() => cleanup());

  it('names the language in its tooltip, not a raw key', () => {
    render(<AutoLogStatusPill language="Python" />);
    const pill = document.querySelector('[data-result-kind="autoLog-pill"]');
    expect(pill?.getAttribute('aria-label')).toContain('Python');
    expect(pill?.getAttribute('aria-label')).not.toMatch(/autoLog\.|workflowMode\./);
    expect(screen.getByText(i18next.t('autoLog.statusPill.shortLabel'))).toBeTruthy();
  });
});
