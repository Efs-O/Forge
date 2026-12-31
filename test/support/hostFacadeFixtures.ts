import { vi } from 'vitest';
import type {
  ForgeConversationSummary,
  ForgeHostFacade,
  ForgeHostStatus,
} from '../../src/sidebar/ForgeHostFacade';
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

/**
 * A full host facade for remote controller tests. The spread of `overrides`
 * gives the literal the facade's optional members, so the single cast inside is
 * enough; a smaller literal without the spread gets TS2352 on the conversion.
 */
export function testForgeHostFacade(overrides: Partial<ForgeHostFacade> = {}): ForgeHostFacade {
  return {
    createConversation: vi.fn(async () => ({
      id: 'c1',
      title: 'Remote',
      activeModel: 'local',
      archived: false,
    })),
    restoreConversation: vi.fn(),
    send: vi.fn(async () => ({ kind: 'completed' as const, finalText: 'done' })),
    cancel: vi.fn(async () => undefined),
    queueIntent: vi.fn(),
    resolveApproval: vi.fn(),
    addApprovalSink: () => ({ dispose: () => undefined }),
    addQuestionSink: () => ({ dispose: () => undefined }),
    answerQuestion: () => false,
    status: () => ({
      activeConversationId: 'visible',
      conversations: [],
      requestChains: [],
      streamingConversationIds: [],
    }),
    clankerMode: vi.fn(() => false),
    setClankerMode: vi.fn(),
    contextBudget: vi.fn(() => ({ used: 1000, max: 4000 })),
    compact: vi.fn(async () => 'compacted' as const),
    ...overrides,
  } as ForgeHostFacade;
}
