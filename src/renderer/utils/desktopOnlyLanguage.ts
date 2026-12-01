import { useUIStore } from '../stores/uiStore';
import type { Language } from '../types/language';
import { languageLabel } from './languageMeta';
import { openDownloadsPage } from './openPricingPage';

/** Explains that the language needs the desktop app and offers the download. */
export function pushDesktopOnlyNotice(language: Language, uiLanguage: string): void {
  useUIStore.getState().pushStatusNotice({
    tone: 'info',
    priority: 'high',
    messageKey: 'desktopOnly.notice',
    values: { language: languageLabel(language) },
    actions: [{ labelKey: 'desktopOnly.downloadAction', onClick: () => void openDownloadsPage(uiLanguage) }],
  });
}
