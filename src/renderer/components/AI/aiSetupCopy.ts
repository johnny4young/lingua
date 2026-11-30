import type { AiMode, AiProfile } from '../../stores/aiConfigStore';
import { isLocalAiEndpoint } from '../../utils/loopbackHost';

/** The copy key naming what a profile still needs before it can send. */
export function missingSetupKey(mode: AiMode, profile: AiProfile): string {
  if (mode === 'remote') return 'ai.panel.mode.remoteUnset';
  const otherHost = profile.endpoint.trim() !== '' && !isLocalAiEndpoint(profile.endpoint);
  return otherHost ? 'ai.panel.mode.localOtherHost' : 'ai.panel.mode.localUnset';
}
