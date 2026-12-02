import type { ModelConfig } from '../../config/types';
import type { UserPromptOptions } from '../transcriptMutations';
import { unattendedConversations } from '../../chat/unattendedConversations';

/** Trusted transient provenance, decided before a provider commits the prompt. */
export function nextSuggestionEligible(
  enabled: boolean,
  model: ModelConfig,
  conversationId: string,
  options?: UserPromptOptions,
): boolean {
  return (
    enabled &&
    model.provider !== 'cli' &&
    options?.ownerAuthored === true &&
    !options.internal &&
    !options.origin &&
    !options.sender &&
    !options.remoteOrigin &&
    !unattendedConversations.has(conversationId)
  );
}
