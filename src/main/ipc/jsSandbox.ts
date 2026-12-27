import type { JsSandboxManager } from '../jsSandbox';
import { typedHandle } from './typedHandle';

export function registerJsSandboxHandlers(manager: JsSandboxManager): void {
  typedHandle('js-sandbox:ensure-ready', (event, rawToken: unknown) => {
    if (typeof rawToken !== 'string' || rawToken.length === 0 || rawToken.length > 128) {
      return { ok: false, error: 'Invalid handshake token' };
    }
    return manager.ensureReady(event.sender, rawToken);
  });

  typedHandle('js-sandbox:restart', (event) => {
    manager.restart(event.sender.id);
  });
}
