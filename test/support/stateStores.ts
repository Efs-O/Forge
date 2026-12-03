import { ExfilTaintStore } from '../../src/tools/exfilTaint';
import { LazyToolGroupState, resetLazyGroupMemberships } from '../../src/tools/lazyToolGroups';
export {
  hasAvailableLazyGroup,
  isLazyGroupAvailable,
  lazyGroupForServer,
  lazyGroupForTool,
  lazyGroupMembers,
  lazyGroupNames,
  recordLazyGroupTool,
  recordNativeLazyTool,
  resetLazyGroupMemberships,
} from '../../src/tools/lazyToolGroups';

export const exfilTaintTestStore = new ExfilTaintStore();
export const lazyToolGroupTestState = new LazyToolGroupState();

export const markConversationReadSecret = (
  ...args: Parameters<ExfilTaintStore['markConversationReadSecret']>
) => exfilTaintTestStore.markConversationReadSecret(...args);
export const conversationSecretReadReason = (
  ...args: Parameters<ExfilTaintStore['conversationSecretReadReason']>
) => exfilTaintTestStore.conversationSecretReadReason(...args);
export const secretReadCardReason = (
  ...args: Parameters<ExfilTaintStore['secretReadCardReason']>
) => exfilTaintTestStore.secretReadCardReason(...args);
export const hasConversationReadSecret = (
  ...args: Parameters<ExfilTaintStore['hasConversationReadSecret']>
) => exfilTaintTestStore.hasConversationReadSecret(...args);
export const markConversationReadUntrusted = (
  ...args: Parameters<ExfilTaintStore['markConversationReadUntrusted']>
) => exfilTaintTestStore.markConversationReadUntrusted(...args);
export const hasConversationReadUntrusted = (
  ...args: Parameters<ExfilTaintStore['hasConversationReadUntrusted']>
) => exfilTaintTestStore.hasConversationReadUntrusted(...args);
export const conversationIsFlagged = (
  ...args: Parameters<ExfilTaintStore['conversationIsFlagged']>
) => exfilTaintTestStore.conversationIsFlagged(...args);
export const clearConversationSecretState = (conversationId?: string) => {
  if (conversationId === undefined) exfilTaintTestStore.resetForTests();
  else exfilTaintTestStore.evictConversation(conversationId);
};
export const clearConversationUntrustedState = clearConversationSecretState;
export const conversationsWithSecretRead = () => exfilTaintTestStore.conversationsWithSecretRead();
export const conversationsWithUntrustedContent = () =>
  exfilTaintTestStore.conversationsWithUntrustedContent();
export const clearConversationExfilState = (conversationId?: string) => {
  clearConversationSecretState(conversationId);
};
export const deriveUntrustedSinceMs = (
  ...args: Parameters<ExfilTaintStore['deriveUntrustedSinceMs']>
) => exfilTaintTestStore.deriveUntrustedSinceMs(...args);
export const syncConversationUntrustedFlag = (
  ...args: Parameters<ExfilTaintStore['syncConversationUntrustedFlag']>
) => exfilTaintTestStore.syncConversationUntrustedFlag(...args);
export const carriesUntrustedContent = (
  ...args: Parameters<ExfilTaintStore['carriesUntrustedContent']>
) => exfilTaintTestStore.carriesUntrustedContent(...args);

export const activateLazyGroup = (...args: Parameters<LazyToolGroupState['activateLazyGroup']>) =>
  lazyToolGroupTestState.activateLazyGroup(...args);
export const isLazyGroupActive = (...args: Parameters<LazyToolGroupState['isLazyGroupActive']>) =>
  lazyToolGroupTestState.isLazyGroupActive(...args);
export const isListedLazyGroup = (...args: Parameters<LazyToolGroupState['isListedLazyGroup']>) =>
  lazyToolGroupTestState.isListedLazyGroup(...args);
export const deactivateLazyGroups = (
  ...args: Parameters<LazyToolGroupState['deactivateConversation']>
) => lazyToolGroupTestState.deactivateConversation(...args);
export const setSchemasInResult = (...args: Parameters<LazyToolGroupState['setSchemasInResult']>) =>
  lazyToolGroupTestState.setSchemasInResult(...args);
export const isSchemasInResult = (...args: Parameters<LazyToolGroupState['isSchemasInResult']>) =>
  lazyToolGroupTestState.isSchemasInResult(...args);
export const promoteResultSchemaGroups = (
  ...args: Parameters<LazyToolGroupState['promoteResultSchemaGroups']>
) => lazyToolGroupTestState.promoteResultSchemaGroups(...args);
export const forgetResultSchemaGroups = (
  ...args: Parameters<LazyToolGroupState['forgetResultSchemaGroups']>
) => lazyToolGroupTestState.forgetResultSchemaGroups(...args);
export const resultSchemaToolNames = (
  ...args: Parameters<LazyToolGroupState['resultSchemaToolNames']>
) => lazyToolGroupTestState.resultSchemaToolNames(...args);
export const setTextCallCatalog = (...args: Parameters<LazyToolGroupState['setTextCallCatalog']>) =>
  lazyToolGroupTestState.setTextCallCatalog(...args);
export const textCallCatalog = (...args: Parameters<LazyToolGroupState['textCallCatalog']>) =>
  lazyToolGroupTestState.textCallCatalog(...args);
export const hiddenLazyToolNames = (
  ...args: Parameters<LazyToolGroupState['hiddenLazyToolNames']>
) => lazyToolGroupTestState.hiddenLazyToolNames(...args);
export const resetLazyToolGroups = () => {
  lazyToolGroupTestState.resetForTests();
  resetLazyGroupMemberships();
};
