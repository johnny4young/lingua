import type { AiMode, AiProfile } from '../../stores/aiConfigStore';
import { isLocalAiEndpoint, isLoopbackCloudModel } from '../../utils/loopbackHost';

/** The copy key naming what a profile still needs before it can send. */
export function missingSetupKey(mode: AiMode, profile: AiProfile): string {
  if (isLoopbackCloudModel(profile.endpoint, profile.model)) {
    return 'ai.panel.mode.localCloudModel';
  }
  if (mode === 'remote') return 'ai.panel.mode.remoteUnset';
  const otherHost = profile.endpoint.trim() !== '' && !isLocalAiEndpoint(profile.endpoint);
  return otherHost ? 'ai.panel.mode.localOtherHost' : 'ai.panel.mode.localUnset';
}

/** Pick the cloud-refusal copy when a loopback cloud model makes AI unconfigured. */
export function unconfiguredAiKey(endpoint: string, model: string, fallbackKey: string): string {
  return isLoopbackCloudModel(endpoint, model) ? 'ai.panel.mode.localCloudModel' : fallbackKey;
}
