import { z } from 'zod';
import { AgentBoardStore } from '../agentMesh/board/agentBoardStore';
import { postToAgentBoard, type AgentBoardPostHooks } from '../agentMesh/board/agentBoardPost';
import { renderThreadList, renderThreadPage } from '../agentMesh/board/agentBoardRead';
import { agentBoardLookupMessage, lookupAgentBoardThread } from '../agentMesh/board/agentBoardPost';
import { wrapUntrusted } from './untrustedText';
import type { RegisteredTool, ToolHandlerContext } from './ToolRegistry';
import { DEFAULT_TOOL_OUTPUT_LIMITS } from './toolOutputLimits';
import type { ForgeConfig } from '../config/types';
import { logDetachedRejection } from '../util/detachedPromise';
import { getLogger } from '../util/logger';

const postSchema = z
  .object({
    thread: z.string().optional(),
    title: z.string().optional(),
    body: z.string(),
    to: z.string().optional(),
  })
  .strict();
const readSchema = z
  .object({ thread: z.string().optional(), since_seq: z.number().int().nonnegative().optional() })
  .strict();
export interface AgentBoardToolOptions {
  getStore: () => Promise<AgentBoardStore>;
  getConfig?: () => ForgeConfig;
  wake?: (target: string, text: string, context: ToolHandlerContext | undefined) => Promise<string>;
  wakeCli?: (
    store: AgentBoardStore,
    senderConversationId: string,
  ) => NonNullable<AgentBoardPostHooks['wakeCli']>;
  notifyOwner?: (text: string) => Promise<{ kind: 'queued' } | { kind: 'refused'; error: string }>;
  getChatTitle?: (conversationId: string) => string | undefined;
}
export interface BoardNoticeSidebar {
  deliverChatMessage(
    text: string,
    conversationId: string,
  ): Promise<{ kind: 'refused'; error: string } | { kind: string }>;
}

/** Deliver a detached board-wake notice back to the posting Forge chat, logging any refusal. */
export function deliverBoardCliNotice(
  getSidebar: () => BoardNoticeSidebar | undefined,
  senderConversationId: string,
  notice: string,
): void {
  const sidebar = getSidebar();
  if (!sidebar) {
    getLogger().warn(
      `[board] could not deliver board notice to ${senderConversationId}: sidebar unavailable`,
    );
    return;
  }
  logDetachedRejection(
    sidebar.deliverChatMessage(notice, senderConversationId).then((delivery) => {
      if (delivery.kind === 'refused' && 'error' in delivery) {
        getLogger().warn(
          `[board] board notice delivery to ${senderConversationId} refused: ${delivery.error}`,
        );
      }
    }),
    `board: deliver notice to ${senderConversationId}`,
  );
}

const enabled = (options: AgentBoardToolOptions): boolean =>
  options.getConfig?.().agent_bus?.enabled === true;
export function makeAgentBoardTools(options: AgentBoardToolOptions): RegisteredTool[] {
  const boardPost: RegisteredTool = {
    definition: {
      type: 'function',
      function: {
        name: 'board_post',
        description:
          'Post to an agent board thread or start one. Use to for a participant id, Forge chat id, or owner.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['body'],
          properties: {
            thread: { type: 'string', description: 'Existing thread id; omit to start a thread.' },
            title: {
              type: 'string',
              description: 'Single-line title required when starting a thread.',
            },
            body: { type: 'string', description: 'Text to post, up to 16000 characters.' },
            to: {
              type: 'string',
              description: 'Optional participant id, Forge chat id, or owner to notify.',
            },
          },
        },
      },
    },
    permission: 'delegate',
    autoApprove: true,
    reachesOut: 'cross_chat',
    advertise: () => enabled(options),
    handler: async (args, context) => {
      const store = await options.getStore();
      const { thread, title, body, to } = postSchema.parse(args);
      const senderId = context?.conversationId;
      if (!senderId) return 'board_post needs a running chat; no chat id was passed';
      const from = {
        kind: 'forge_chat' as const,
        id: senderId,
        name: options.getChatTitle?.(senderId) || senderId,
      };
      const wake = options.wake;
      const result = await postToAgentBoard(
        store,
        {
          ...(thread ? { thread } : {}),
          ...(title !== undefined ? { title } : {}),
          body,
          ...(to ? { to } : {}),
          from,
        },
        {
          ...(wake ? { wake: (target: string, text: string) => wake(target, text, context) } : {}),
          ...(options.wakeCli ? { wakeCli: options.wakeCli(store, senderId) } : {}),
          ...(options.notifyOwner ? { notifyOwner: options.notifyOwner } : {}),
        },
      );
      if (!result.ok) return result.error;
      return `posted seq ${result.event.seq} in "${wrapUntrusted(result.title, 'Agent board thread title')}" (${result.threadId})${result.wake}`;
    },
  };
  const boardRead: RegisteredTool = {
    definition: {
      type: 'function',
      function: {
        name: 'board_read',
        description: 'List agent board threads or read a thread. Use since_seq to page forward.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            thread: {
              type: 'string',
              description: 'Thread id to read; omit to list board threads.',
            },
            since_seq: {
              type: 'integer',
              minimum: 0,
              description: 'Return posts after this sequence, oldest first.',
            },
          },
        },
      },
    },
    permission: 'delegate',
    autoApprove: true,
    advertise: () => enabled(options),
    handler: async (args, context) => {
      const store = await options.getStore();
      const { thread, since_seq: since } = readSchema.parse(args);
      const budget =
        context?.outputLimits?.resultPageChars ?? DEFAULT_TOOL_OUTPUT_LIMITS.resultPageChars;
      if (!thread) return renderThreadList(store.readThreads(), budget);
      const lookup = lookupAgentBoardThread(store, thread);
      if (lookup.kind !== 'found') return agentBoardLookupMessage(lookup, thread) ?? '';
      return renderThreadPage(lookup.thread, since, budget);
    },
  };
  return [boardPost, boardRead];
}
