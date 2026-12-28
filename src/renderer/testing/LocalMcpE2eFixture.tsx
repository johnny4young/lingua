/** Playwright-only wrapper that mounts the real Settings MCP surface and approval host. */

import { LocalMcpRuntimeHost } from '../components/LocalMcp/LocalMcpRuntimeHost';
import { SettingsModal } from '../components/Settings/SettingsModal';

export function LocalMcpE2eFixture() {
  return (
    <main className="fixed inset-0 bg-background">
      <SettingsModal
        onClose={() => undefined}
        onOpenWhatsNew={() => undefined}
        onStartGuidedTour={() => undefined}
      />
      <LocalMcpRuntimeHost />
    </main>
  );
}
