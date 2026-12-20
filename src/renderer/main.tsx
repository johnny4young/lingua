// Keep the timing import first as the non-HTML/test fallback. Production HTML
// owns the earlier document-level mark that also covers module evaluation.
import { markBootPhase } from './utils/bootTimings';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { parseUtilityPopoutSearch } from '../shared/utilityPopout';
import { App } from './App';
import { initI18n, resolveSystemLanguage } from './i18n';
import { useSettingsStore } from './stores/settingsStore';
import {
  applyRecoveryStateAttr,
  quarantineSessionSnapshot,
  resolveRecoveryState,
  scheduleRecoveryMarksClear,
} from './utils/safeBoot';
import { installGlobalErrorListeners } from './utils/globalErrorListeners';
import { installLocalMcpWorkbenchResponder } from './utils/localMcpWorkbenchResponder';
import './index.css';

async function bootstrap() {
  const recoveryState = resolveRecoveryState();
  applyRecoveryStateAttr(recoveryState);
  if (recoveryState !== 'normal') {
    quarantineSessionSnapshot();
  }

  installGlobalErrorListeners();
  installLocalMcpWorkbenchResponder();

  const { language } = useSettingsStore.getState();

  let resolved = language as string;
  if (language === 'system') {
    try {
      const systemLangs = await window.lingua.getSystemLanguages();
      resolved = resolveSystemLanguage(systemLangs);
    } catch {
      resolved = 'en';
    }
  }
  markBootPhase('system-language');

  await initI18n(resolved);
  markBootPhase('i18n');

  const root = document.getElementById('root');
  if (!root) throw new Error('Root element not found');

  // Dev-only acceptance artifact. When the URL carries
  // `?lingua-showcase`, mount the recipe gallery instead of the app.
  // The dynamic import code-splits the showcase into its own lazy
  // chunk, so it stays out of the INITIAL bundle and only loads when
  // the param is present. (The chunk still ships in the build — Rollup
  // cannot prove the runtime param is never set — which is intentional:
  // it is validated against the prod `preview:web` build at
  // `http://localhost:4173/?lingua-showcase`.)
  if (
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).has('lingua-showcase')
  ) {
    const { RecipeShowcase } = await import('./devShowcase/RecipeShowcase');
    createRoot(root).render(
      <StrictMode>
        <RecipeShowcase />
      </StrictMode>
    );
    scheduleRecoveryMarksClear();
    return;
  }

  const popoutUtilityId =
    typeof window !== 'undefined'
      ? parseUtilityPopoutSearch(window.location.search)
      : null;

  if (popoutUtilityId) {
    const { UtilityPopoutApp } = await import(
      './components/DeveloperUtilities/UtilityPopoutApp'
    );
    createRoot(root).render(
      <StrictMode>
        <UtilityPopoutApp utilityId={popoutUtilityId} />
      </StrictMode>
    );
    markBootPhase('react-mount');
    scheduleRecoveryMarksClear();
    return;
  }

  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>
  );
  markBootPhase('react-mount');
  scheduleRecoveryMarksClear();
}

void bootstrap();
