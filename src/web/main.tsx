/**
 * Web entry point — imports the browser adapter BEFORE React renders
 * so that window.lingua is available when App and its stores initialise.
 *
 * With `./connectAdapters`, which it imports first, it is the composition root
 * of `src/web`: the only place allowed to import renderer code. Lint rejects
 * those imports everywhere else in `src/web`.
 */

// Keep this bare import first: it installs window.lingua and connects the
// adapters to the app before any module below evaluates.
import './connectAdapters';

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { parseUtilityPopoutSearch } from '../shared/utilityPopout';
import { App } from '../renderer/App';
import {
  getBrowserSystemLanguages,
  initI18n,
  resolveSystemLanguage,
} from '../renderer/i18n';
import { useSettingsStore } from '../renderer/stores/settingsStore';
import {
  manageServiceWorker,
  shouldRegisterServiceWorkerForMode,
} from './serviceWorker';
import { installE2eHooks } from '../renderer/testing/e2eHooks';
import {
  applyRecoveryStateAttr,
  quarantineSessionSnapshot,
  resolveRecoveryState,
  scheduleRecoveryMarksClear,
} from '../renderer/utils/safeBoot';
import { installGlobalErrorListeners } from '../renderer/utils/globalErrorListeners';
import '../renderer/index.css';
import { markBootPhase } from '../renderer/utils/bootTimings';

// Mirror the boot recovery state on `<html data-recovery-state>`, quarantine
// the prior session snapshot if starting in safe mode, and install filtered
// global error listeners synchronously before createRoot.
const bootRecoveryState = resolveRecoveryState();
applyRecoveryStateAttr(bootRecoveryState);
if (bootRecoveryState !== 'normal') {
  quarantineSessionSnapshot();
}
installGlobalErrorListeners();

// Service Worker — built web bundles only. In dev (`dev:web` /
// `dev:web:pro` on the shared :5174 scope) a cache-first SW pins the
// first session's modules and shadows the dev server's fresh ones,
// stranding a freshly minted dev license token on a stale public key.
// Key off Vite MODE, not import.meta.env.PROD: build commands can inherit
// NODE_ENV=development from the shell, which makes PROD false even though
// Vite is producing a production-mode bundle.
// `manageServiceWorker` registers in built bundles and tears any SW down
// in dev; `public/sw.js` self-destructs on the dev origins to heal older
// tabs.
const serviceWorkerDeps = {
  baseUrl: import.meta.env.BASE_URL,
  container: 'serviceWorker' in navigator ? navigator.serviceWorker : undefined,
  cacheStorage: typeof caches !== 'undefined' ? caches : undefined,
  warn: (message: string, error: unknown) => console.warn(message, error),
};
if (shouldRegisterServiceWorkerForMode(import.meta.env.MODE)) {
  window.addEventListener('load', () => {
    void manageServiceWorker({ ...serviceWorkerDeps, isProduction: true });
  });
} else {
  void manageServiceWorker({ ...serviceWorkerDeps, isProduction: false });
}

async function bootstrapWeb(): Promise<void> {
  const { language } = useSettingsStore.getState();
  const resolved =
    language === 'system'
      ? resolveSystemLanguage(getBrowserSystemLanguages())
      : language;
  markBootPhase('system-language');
  await initI18n(resolved);
  markBootPhase('i18n');
  installE2eHooks();

  const root = document.getElementById('root');
  if (!root) throw new Error('Root element not found');

  const searchParams = new URLSearchParams(window.location.search);
  const isRichConsoleE2eFixture =
    __LINGUA_E2E_HOOKS__ &&
    searchParams.get('e2e') === 'rich-console-gallery';
  const isProjectTestsE2eFixture =
    __LINGUA_E2E_HOOKS__ && searchParams.get('e2e') === 'project-tests';
  const isProjectTestsEditorE2eFixture =
    __LINGUA_E2E_HOOKS__ && searchParams.get('e2e') === 'project-tests-editor';
  const isProjectTerminalE2eFixture =
    __LINGUA_E2E_HOOKS__ && searchParams.get('e2e') === 'project-terminal';
  const isLocalMcpE2eFixture =
    __LINGUA_E2E_HOOKS__ && searchParams.get('e2e') === 'local-mcp';

// Dev-only acceptance artifact. `?lingua-showcase` mounts the
// recipe gallery instead of the app. The dynamic import code-splits the
// showcase into its own lazy chunk, so it stays out of the INITIAL
// bundle and only loads when the param is present. (The chunk still
// ships in the build — Rollup cannot prove the runtime param is never
// set — which is intentional: validation runs against the prod
// `preview:web` build.) This mirrors the renderer-entry guard in
// `src/renderer/main.tsx`; the web entry needs its own copy because the
// two entry points render independently. The showcase URL used for
// validation is `http://localhost:4173/?lingua-showcase`.
  if (searchParams.has('lingua-showcase')) {
    const { RecipeShowcase } = await import(
      '../renderer/devShowcase/RecipeShowcase'
    );
    createRoot(root).render(
      <StrictMode>
        <RecipeShowcase />
      </StrictMode>
    );
    scheduleRecoveryMarksClear();
    return;
  }

  if (isRichConsoleE2eFixture) {
    const { RichConsoleE2eFixture } = await import(
      '../renderer/testing/RichConsoleE2eFixture'
    );
    createRoot(root).render(
      <StrictMode>
        <RichConsoleE2eFixture />
      </StrictMode>
    );
    markBootPhase('react-mount');
    scheduleRecoveryMarksClear();
    return;
  }

  if (isProjectTestsE2eFixture) {
    await initI18n(searchParams.get('locale') === 'es' ? 'es' : 'en');
    const { prepareProjectTestsE2eFixture } = await import(
      '../renderer/testing/projectTestsE2eFixtureSetup'
    );
    const { ProjectTestsE2eFixture } = await import(
      '../renderer/testing/ProjectTestsE2eFixture'
    );
    prepareProjectTestsE2eFixture();
    createRoot(root).render(
      <StrictMode>
        <ProjectTestsE2eFixture />
      </StrictMode>
    );
    markBootPhase('react-mount');
    scheduleRecoveryMarksClear();
    return;
  }

  if (isProjectTestsEditorE2eFixture) {
    await initI18n(searchParams.get('locale') === 'es' ? 'es' : 'en');
    const { prepareProjectTestsEditorE2eFixture } = await import(
      '../renderer/testing/projectTestsEditorE2eFixtureSetup'
    );
    prepareProjectTestsEditorE2eFixture();
    createRoot(root).render(
      <StrictMode>
        <App />
      </StrictMode>
    );
    markBootPhase('react-mount');
    scheduleRecoveryMarksClear();
    return;
  }

  if (isProjectTerminalE2eFixture) {
    await initI18n(searchParams.get('locale') === 'es' ? 'es' : 'en');
    const { prepareProjectTerminalE2eFixture } = await import(
      '../renderer/testing/projectTerminalE2eFixtureSetup'
    );
    const { ProjectTerminalE2eFixture } = await import(
      '../renderer/testing/ProjectTerminalE2eFixture'
    );
    prepareProjectTerminalE2eFixture();
    createRoot(root).render(
      <StrictMode>
        <ProjectTerminalE2eFixture />
      </StrictMode>
    );
    markBootPhase('react-mount');
    scheduleRecoveryMarksClear();
    return;
  }

  if (isLocalMcpE2eFixture) {
    await initI18n(searchParams.get('locale') === 'es' ? 'es' : 'en');
    const { prepareLocalMcpE2eFixture } = await import(
      '../renderer/testing/localMcpE2eFixtureSetup'
    );
    const { LocalMcpE2eFixture } = await import(
      '../renderer/testing/LocalMcpE2eFixture'
    );
    prepareLocalMcpE2eFixture();
    createRoot(root).render(
      <StrictMode>
        <LocalMcpE2eFixture />
      </StrictMode>
    );
    markBootPhase('react-mount');
    scheduleRecoveryMarksClear();
    return;
  }

  const popoutUtilityId = parseUtilityPopoutSearch(window.location.search);
  if (popoutUtilityId) {
    const { UtilityPopoutApp } = await import(
      '../renderer/components/DeveloperUtilities/UtilityPopoutApp'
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

void bootstrapWeb();
