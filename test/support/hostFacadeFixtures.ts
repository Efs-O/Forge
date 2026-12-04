import type { ForgeConversationSummary, ForgeHostStatus } from '../../src/sidebar/ForgeHostFacade';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';
import type { MessageChatActionSidebar } from '../../src/tools/messageChatActions';

export type MessageChatHostFacade = ReturnType<MessageChatActionSidebar['getHostFacade']>;

export function testConversationSummary(
  overrides: Partial<ForgeConversationSummary> = {},
): ForgeConversationSummary {
  return {
    id: 'conv-1',
    title: 'Untitled chat',
    activeModel: null,
    archived: false,
    updatedAt: 0,
    requestCount: 0,
    toolCallCount: 0,
    compactCount: 0,
    activeMs: 0,
    clanker: false,
    ...overrides,
  };
}

export function testHostStatus(overrides: Partial<ForgeHostStatus> = {}): ForgeHostStatus {
  return {
    activeConversationId: 'conv-1',
    conversations: [],
    requestChains: [],
    streamingConversationIds: [],
    modelDemandConversationIds: [],
    ...overrides,
  };
}

export function testConversationRuntime(
  overrides: Partial<ConversationRuntime> = {},
): ConversationRuntime {
  return {
    id: 'conv-1',
    title: 'Untitled chat',
    createdAt: 0,
    updatedAt: 0,
    messages: [],
    ...overrides,
  };
}

export function testMessageChatHostFacade(
  overrides: Partial<MessageChatHostFacade> = {},
): MessageChatHostFacade {
  return {
    status: () => testHostStatus(),
    clankerMode: () => false,
    createConversation: async () => testConversationSummary({ id: 'new-chat' }),
    chatCapBlockers: () => [],
    showConversationNotice: () => {},
    getConversation: () => undefined,
    setConversationModel: async () => {},
    recentExchanges: () => [],
    applyAutoTitle: () => false,
    ...overrides,
  };
}
