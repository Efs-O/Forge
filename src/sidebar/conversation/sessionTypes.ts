/**
 * Sidebar multi-conversation session: public facade re-exporting schemas,
 * types, naming helpers, slim persistence conversions, and session persistence.
 */

export {
  ACTIVE_ID_KEY,
  HISTORY_KEY_LEGACY,
  MAX_CONVERSATIONS,
  SESSION_KEY_V1,
  chatCapMessage,
  conversationPersistedBaseSchema,
  conversationPersistedSchema,
  findConversation,
  sidebarSessionPersistedSchema,
  type ConversationDisplayDiff,
  type ConversationDisplayNotice,
  type ConversationDisplayQuestionRecord,
  type ConversationPersisted,
  type ConversationPlan,
  type ConversationRuntime,
  type PlanItem,
  type SidebarRuntime,
} from './sessionSchema';

export {
  createDefaultSession,
  loadSidebarSession,
  runtimeToPersisted,
  saveActiveConversationId,
  saveSidebarSession,
  upsertHistoryConversation,
} from './sessionPersistence';

// Naming lives in its own module; re-exported here because sessionTypes is
// the import site every caller already reaches for.
export {
  UNTITLED_TITLE,
  deriveTitle,
  displayTitle,
  isUntitled,
  stripHeadingMarker,
  type TitleSource,
} from '../../chat/conversationTitle';

// The slim persisted message form lives in its own module; re-exported here for the same reason.
export { type SlimPersistMessage, slimPersistMessages, chatMessagesFromSlim } from './slimPersist';

export type { DisplayPersistMessage } from './sessionDisplayTypes';
